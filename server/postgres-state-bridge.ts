import { workspaceMetadata } from './workspace-file-content.js';
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { resolve } from "node:path";
import type { Database } from "./seed.js";
import { captureDatabaseProjection, diffDatabaseProjection, prepareDatabaseProjectionDelta, databaseTableNames, databaseTables, type EncodedRow, type StateProjectionChanges, type DatabaseDelta, type DatabaseProjectionSnapshot } from "./database-projection.js";
import type { DatabasePoolMetrics } from "./database-store.js";
import type { ToolResultBodyWrite } from "./tool-result-bodies.js";
import { isCommittedStateDelta, isCommittedFullState, type StateReadResult } from "./committed-state.js";

type Reply<T> = ({ ok: true; value: T } | { ok: false; code?: string; message: string }) & { poolMetrics: DatabasePoolMetrics };
/** Preserve synchronous commit/rollback semantics while PostgreSQL I/O runs on its own event loop. */
export async function createPostgresStateBridge(connectionString: string, options: { externalResultBodies?: boolean; validateFileReferences?: boolean } = {}) {
  // Production packages a compiled worker, so deployment tracing need not find
  // a dynamically selected TypeScript loader. Development always uses source.
  const compiled = process.env.VERCEL === "1" || process.env.NODE_ENV === "production";
  const worker = new Worker(resolve(process.cwd(), `server/postgres-state-worker.${compiled ? "mjs" : "ts"}`), {
    workerData: { connectionString, ...options }, execArgv: compiled ? [] : ["--import", "tsx"],
  });
  let failed = false;
  let poolMetrics: DatabasePoolMetrics | undefined;
  let baseline: DatabaseProjectionSnapshot | undefined;
  const pending = new Set<() => void>();
  const unavailable = () => {
    failed = true;
    for (const reject of pending) reject();
    pending.clear();
  };
  worker.on("error", unavailable);
  worker.on("exit", unavailable);
  const unwrap = <T>(reply: Reply<T>): T => {
    poolMetrics = reply.poolMetrics;
    if (!reply.ok) throw Object.assign(new Error(reply.message), { code: reply.code });
    return reply.value;
  };
  const call = <T>(method: string, fields: Record<string, unknown> = {}): Promise<T> => {
    if (failed) return Promise.reject(new Error("PostgreSQL state worker is unavailable"));
    const { port1, port2 } = new MessageChannel();
    return new Promise((resolve, reject) => {
      const stopped = () => { clearTimeout(timeout); port1.close(); reject(new Error("PostgreSQL state worker is unavailable")); };
      const timeout = setTimeout(() => { pending.delete(stopped); port1.close(); unavailable(); void worker.terminate(); reject(new Error("PostgreSQL state operation timed out")); }, 240_000);
      pending.add(stopped);
      port1.once("message", (reply: Reply<T>) => { pending.delete(stopped); clearTimeout(timeout); port1.close(); try { resolve(unwrap(reply)); } catch (error) { reject(error); } });
      try { worker.postMessage({ method, ...fields, port: port2 }, [port2]); }
      catch (error) { pending.delete(stopped); clearTimeout(timeout); port1.close(); port2.close(); reject(error); }
    });
  };
  const callSync = <T>(method: string, fields: Record<string, unknown> = {}): T => {
    if (failed) throw new Error("PostgreSQL state worker is unavailable");
    const signal = new SharedArrayBuffer(4);
    const { port1, port2 } = new MessageChannel();
    worker.postMessage({ method, ...fields, signal, port: port2 }, [port2]);
    const result = Atomics.wait(new Int32Array(signal), 0, 0, 30_000);
    if (result === "timed-out") { port1.close(); failed = true; void worker.terminate(); throw new Error("PostgreSQL state commit timed out"); }
    const reply = receiveMessageOnPort(port1)?.message as Reply<T> | undefined;
    port1.close();
    if (!reply) { failed = true; throw new Error("PostgreSQL state worker returned no acknowledgement"); }
    return unwrap(reply);
  };
  try { await call("ready"); }
  catch (error) { await worker.terminate(); throw error; }
  const prepareSave = (database: Database, revision: number | null, changes?: StateProjectionChanges) => {
    if (baseline?.revision === revision && changes && (changes.base.revision ?? 0) === revision) {
      const prepared = prepareDatabaseProjectionDelta(baseline, database, changes);
      return { accept: prepared.accept, method: "saveDelta", fields: { delta: prepared.delta } };
    }
    const projection = captureDatabaseProjection(database);
    // Loading cannot establish this baseline: older writers used ordinal array
    // keys. An explicit full save first reconciles the physical storage layout.
    if (baseline?.revision === revision) return { accept: () => projection, method: "saveDelta", fields: { delta: diffDatabaseProjection(baseline, projection) } };
    return { accept: () => projection, method: "save", fields: { database, revision } };
  };
  const observeCommitted = (fresh: StateReadResult) => {
    if (fresh === undefined || fresh && baseline && (fresh.revision ?? 0) <= baseline.revision) return;
    if (isCommittedFullState(fresh)) {
      if (fresh.revision !== fresh.database.revision) throw new Error("Committed full state revision mismatch");
      // The durable manifest proves an explicit earlier write normalized keys.
      // This read never performs an implicit storage migration.
      baseline = captureDatabaseProjection(fresh.database);
    } else if (isCommittedStateDelta(fresh) && baseline?.revision === fresh.fromRevision) {
      for (const name of databaseTableNames) {
        const rows = baseline.tables[name] as Map<string, EncodedRow>;
        for (const key of fresh.delta.tables[name].deletes) rows.delete(JSON.stringify(databaseTables[name].keys.map(field => key[field])));
        for (const json of fresh.delta.tables[name].upserts) {
          const row = JSON.parse(json), key = Object.fromEntries(databaseTables[name].keys.map(field => [field, row[field] as string]));
          rows.set(JSON.stringify(Object.values(key)), { key, json: name === 'workspaces' ? JSON.stringify({ ...row, payload: workspaceMetadata(row.payload) }) : json });
        }
      }
      baseline = { revision: fresh.revision, attributes: fresh.delta.attributes, tables: baseline.tables };
    } else baseline = undefined;
  };
  return {
    observeCommitted,
    isUnavailable: () => failed,
    poolMetrics: () => !failed && poolMetrics ? { ...poolMetrics } : undefined,
    load() { baseline = undefined; return callSync<Database | null>("load"); },
    async loadAsync() { baseline = undefined; return call<Database | null>("load"); },
    async loadIfChanged(revision: number | null) {
      const database = await call<Database | null | undefined>("loadIfChanged", { revision });
      if (database !== undefined) baseline = undefined;
      return database;
    },
    async readChanges(revision: number | null) {
      const database = await call<StateReadResult>("readChanges", { revision });
      observeCommitted(database);
      return database;
    },
    save(database: Database, revision: number | null) {
      const prepared = prepareSave(database, revision);
      const result = callSync<boolean>(prepared.method, prepared.fields);
      baseline = prepared.accept();
      return result;
    },
    async saveAsync(database: Database, revision: number | null, resultBodies: readonly ToolResultBodyWrite[] = [], changes?: StateProjectionChanges) {
      const previousBaseline = baseline;
      const prepared = prepareSave(database, revision, changes);
      const result = await call<boolean>(prepared.method, { ...prepared.fields, resultBodies });
      if (baseline === previousBaseline) baseline = prepared.accept();
      return result;
    },
    saveDelta(delta: DatabaseDelta) {
      const result = callSync<boolean>("saveDelta", { delta });
      baseline = undefined;
      return result;
    },
    async saveDeltaAsync(delta: DatabaseDelta, resultBodies: readonly ToolResultBodyWrite[] = []) {
      const result = await call<boolean>("saveDelta", { delta, resultBodies });
      baseline = undefined;
      return result;
    },
    acquire: () => call<boolean>("acquire"),
    async migrateResultBodies() { const result = await call<{ count: number; bytes: number }>("migrateResultBodies"); baseline = undefined; return result; },
    initializeFileReferences: () => call<void>("initializeFileReferences"),
    release: () => call<boolean>("release"),
    async close() { try { await call("close"); } finally { await worker.terminate(); } },
  };
}
