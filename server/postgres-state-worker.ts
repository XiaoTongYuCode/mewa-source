import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import { createPostgresDatabaseStore } from "./database-store.js";
import type { Database } from "./seed.js";
import type { DatabaseDelta } from "./database-projection.js";
import type { ToolResultBodyWrite } from "./tool-result-bodies.js";

const store = await createPostgresDatabaseStore({ connectionString: workerData.connectionString, externalResultBodies: workerData.externalResultBodies, validateFileReferences: workerData.validateFileReferences });
let release: (() => Promise<void>) | undefined;
type Call = { method: string; database?: Database; delta?: DatabaseDelta; resultBodies?: ToolResultBodyWrite[]; revision?: number | null; port: MessagePort; signal?: SharedArrayBuffer };
const handle = async (call: Call) => {
  try {
    let value: unknown;
    if (call.method === "ready") value = true;
    else if (call.method === "load") value = await store.load();
    else if (call.method === "loadIfChanged") {
      if (!release) throw new Error("PostgreSQL mutations require an active coordinator lease");
      value = await store.loadIfChanged(call.revision ?? null);
    }
    else if (call.method === "readChanges") {
      if (!release) throw new Error("PostgreSQL mutations require an active coordinator lease");
      value = await store.readChanges(call.revision ?? null);
    }
    else if (call.method === "saveDelta") {
      if (!release) throw new Error("PostgreSQL mutations require an active coordinator lease");
      await store.saveDelta(call.delta!, call.resultBodies);
      value = true;
    }
    else if (call.method === "save") {
      if (!release) throw new Error("PostgreSQL mutations require an active coordinator lease");
      await store.save(call.database!, call.revision ?? null, call.resultBodies);
      value = true;
    } else if (call.method === "migrateResultBodies") {
      if (!release) throw new Error("PostgreSQL mutations require an active coordinator lease");
      value = await store.migrateResultBodies();
    } else if (call.method === "initializeFileReferences") {
      if (!release) throw new Error("PostgreSQL mutations require an active coordinator lease");
      await store.initializeFileReferences(); value = true;
    } else if (call.method === "acquire") {
      if (release) throw new Error("Coordinator lease is already held");
      release = await store.acquireLease(); value = true;
    } else if (call.method === "release") {
      const held = release; release = undefined; await held?.(); value = true;
    } else if (call.method === "close") {
      const held = release; release = undefined; await held?.(); await store.close(); value = true;
    } else throw new Error("Unknown PostgreSQL state operation");
    call.port.postMessage({ ok: true, value, poolMetrics: store.poolMetrics() });
  } catch (error) {
    const code = (error as { code?: string }).code;
    const message = error instanceof Error ? error.message : "";
    const allowed = code === "DATABASE_REVISION_CONFLICT" || [
      "PostgreSQL mutations require an active coordinator lease", "Coordinator lease is already held",
      "Mewa application database store is closed", "Unknown PostgreSQL state operation",
    ].includes(message);
    call.port.postMessage({ ok: false, code, message: allowed ? message : "PostgreSQL state operation failed", poolMetrics: store.poolMetrics() });
  } finally {
    call.port.close();
    if (call.signal) { const state = new Int32Array(call.signal); Atomics.store(state, 0, 1); Atomics.notify(state, 0); }
  }
};
// Async callers can enqueue without blocking their event loop. Serialize worker
// operations so close/release cannot overtake an in-flight durable transaction.
let serial = Promise.resolve();
parentPort!.on("message", (call: Call) => { serial = serial.then(() => handle(call)); });
