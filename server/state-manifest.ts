import type { PoolClient } from "pg";
import { databaseTableNames, databaseTables, type DatabaseDelta, type DatabaseRowDelta, type DatabaseTable } from "./database-projection.js";
import type { CommittedStateDelta } from "./committed-state.js";

export const STATE_MANIFEST_RETENTION = 256;
const MAX_KEYS = 4096, MAX_BYTES = 128 * 1024;
type Key = Readonly<Record<string, string>>;
type ChangedKeys = Partial<Record<DatabaseTable, Key[]>>;
function validChangedKeys(value: unknown): value is ChangedKeys {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  for (const [name, keys] of Object.entries(value)) {
    if (!databaseTableNames.includes(name as DatabaseTable) || !Array.isArray(keys)) return false;
    const fields = databaseTables[name as DatabaseTable].keys;
    for (const key of keys) {
      if (key === null || typeof key !== "object" || Array.isArray(key) || Object.keys(key).length !== fields.length
        || !fields.every(field => Object.hasOwn(key, field) && typeof key[field] === "string")) return false;
    }
  }
  return true;
}
export const STATE_MANIFEST_SCHEMA = `CREATE TABLE IF NOT EXISTS mewa_state_manifests (
  revision bigint PRIMARY KEY CHECK(revision >= 0),
  format_version smallint NOT NULL CHECK(format_version = 1),
  normalized boolean NOT NULL,
  full_reload boolean NOT NULL,
  changed_keys jsonb NOT NULL
)`;
const keyId = (name: DatabaseTable, key: Key) => JSON.stringify(databaseTables[name].keys.map(field => key[field]));

export async function hasNormalizedStateManifest(client: PoolClient, revision: number): Promise<boolean> {
  const result = await client.query("SELECT normalized FROM mewa_state_manifests WHERE revision=$1 AND format_version=1", [revision]);
  return result.rows[0]?.normalized === true;
}

/** Called in the same transaction as business rows and revision/outbox. */
export async function appendStateManifest(client: PoolClient, revision: number, delta?: DatabaseDelta, normalized = true): Promise<void> {
  let keys: ChangedKeys = {}, full = !delta, count = 0, encodedBytes = 0;
  if (delta) {
    build: for (const name of databaseTableNames) {
      const values = new Map<string, Key>();
      const incoming = function* () {
        yield* delta.tables[name].deletes;
        for (const encoded of delta.tables[name].upserts) {
          const row = JSON.parse(encoded) as Record<string, unknown>;
          yield Object.fromEntries(databaseTables[name].keys.map(field => [field, row[field] as string]));
        }
      };
      for (const key of incoming()) {
        const id = keyId(name, key);
        if (values.has(id)) continue;
        count++; encodedBytes += Buffer.byteLength(JSON.stringify(key));
        if (count > MAX_KEYS || encodedBytes > MAX_BYTES) { full = true; keys = {}; break build; }
        values.set(id, key);
      }
      if (values.size) keys[name] = [...values.values()];
    }
    if (count > MAX_KEYS || Buffer.byteLength(JSON.stringify(keys)) > MAX_BYTES) { keys = {}; full = true; }
  }
  // A bounded revision window avoids unbounded metadata growth. Missing history
  // is intentionally a full-snapshot fallback, never an incomplete delta.
  await client.query(`WITH inserted AS (
    INSERT INTO mewa_state_manifests(revision,format_version,normalized,full_reload,changed_keys)
    VALUES($1,1,$2,$3,$4::jsonb)
  ) DELETE FROM mewa_state_manifests WHERE revision <= $1::bigint-$5::bigint`,
  [revision, normalized, full, JSON.stringify(keys), STATE_MANIFEST_RETENTION]);
}

/** Caller has already read metadata in this same READ ONLY REPEATABLE READ tx. */
export async function readStateManifestDelta(client: PoolClient, fromRevision: number, revision: number,
  attributes: unknown, externalResultBodies: boolean): Promise<CommittedStateDelta | undefined> {
  if (revision - fromRevision > STATE_MANIFEST_RETENTION) return undefined;
  const manifests = await client.query(`SELECT revision,format_version,normalized,full_reload,changed_keys
    FROM mewa_state_manifests WHERE revision>$1 AND revision<=$2 ORDER BY revision LIMIT $3`,
  [fromRevision, revision, STATE_MANIFEST_RETENTION]);
  if (manifests.rows.length !== revision - fromRevision) return undefined;
  const keys = Object.fromEntries(databaseTableNames.map(name => [name, new Map<string, Key>()])) as Record<DatabaseTable, Map<string, Key>>;
  let expected = fromRevision + 1, count = 0, encodedBytes = 0;
  for (const manifest of manifests.rows) {
    if (Number(manifest.revision) !== expected++ || manifest.format_version !== 1 || !manifest.normalized || manifest.full_reload) return undefined;
    const changes: unknown = manifest.changed_keys;
    if (!validChangedKeys(changes)) return undefined;
    for (const name of databaseTableNames) {
      for (const key of changes[name] ?? []) {
        const id = keyId(name, key);
        if (keys[name].has(id)) continue;
        count++; encodedBytes += Buffer.byteLength(JSON.stringify(key));
        if (count > MAX_KEYS || encodedBytes > MAX_BYTES) return undefined;
        keys[name].set(id, key);
      }
    }
  }
  const union = Object.fromEntries(databaseTableNames.map(name => [name, [...keys[name].values()]]));
  if (databaseTableNames.reduce((count, name) => count + keys[name].size, 0) > MAX_KEYS || Buffer.byteLength(JSON.stringify(union)) > MAX_BYTES) return undefined;
  const tables = {} as Record<DatabaseTable, DatabaseRowDelta>;
  for (const name of databaseTableNames) {
    const wanted = keys[name];
    if (!wanted.size) { tables[name] = { upserts: [], deletes: [] }; continue; }
    const table = databaseTables[name];
    const fields = table.fields.map(field => {
      const value = name === "entries" && field === "payload" && !externalResultBodies
        ? "CASE WHEN current.collection='agentResultArtifacts' AND current.payload->'body'->>'storage'='postgres' THEN current.payload || jsonb_build_object('text',b.text) ELSE current.payload END"
        : `current.${field}`;
      return `'${field}',${value}`;
    }).join(",");
    const bodies = name === "entries" && !externalResultBodies
      ? "LEFT JOIN mewa_tool_result_bodies b ON current.collection='agentResultArtifacts' AND b.id=current.payload->>'id' AND b.content_version=current.payload->>'contentVersion'" : "";
    const rows = await client.query(`SELECT jsonb_build_object(${fields}) AS row FROM ${table.name} current
      JOIN jsonb_to_recordset($1::jsonb) AS wanted(${table.keys.map(field => `${field} text`).join(",")})
      ON ${table.keys.map(field => `current.${field}=wanted.${field}`).join(" AND ")} ${bodies}`, [JSON.stringify([...wanted.values()])]);
    const present = new Set(rows.rows.map(item => keyId(name, item.row)));
    tables[name] = { upserts: rows.rows.map(item => JSON.stringify(item.row)), deletes: [...wanted].filter(([id]) => !present.has(id)).map(([, key]) => key) };
  }
  return { kind: "delta", fromRevision, revision, delta: { expectedRevision: fromRevision, revision, attributes: JSON.stringify(attributes), tables } };
}
