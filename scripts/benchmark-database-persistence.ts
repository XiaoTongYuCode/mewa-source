/**
 * Disposable-schema benchmark; never defaults to the application's database URL.
 * MEWA_TEST_DATABASE_URL=... npx tsx scripts/benchmark-database-persistence.ts
 * Optional MEWA_PERF_EVIDENCE_MIB=140 / MEWA_PERF_ITERATIONS=5.
 * Sequential samples measure storage cost, not application throughput or an SLO.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Pool, type PoolClient } from "pg";
import { createPostgresDatabaseStore, type DatabaseStore } from "../server/database-store.js";
import { captureDatabaseProjection, diffDatabaseProjection, databaseTables, databaseTableNames, projectDatabase } from "../server/database-projection.js";
import { freezeResultArtifact } from "../server/database-snapshot.js";
import { createSeed, type Database } from "../server/seed.js";

const url = process.env.MEWA_TEST_DATABASE_URL;
if (!url) throw new Error("Set MEWA_TEST_DATABASE_URL to an isolated PostgreSQL instance");
const evidenceMiB = Number(process.env.MEWA_PERF_EVIDENCE_MIB ?? 14);
const iterations = Number(process.env.MEWA_PERF_ITERATIONS ?? 5);
if (!Number.isFinite(evidenceMiB) || evidenceMiB <= 0 || !Number.isSafeInteger(iterations) || iterations < 2) throw new Error("Invalid benchmark dimensions");
const admin = new Pool({ connectionString: url });
const schema = `perf_state_${randomUUID().replaceAll("-", "")}`;
const stores: DatabaseStore[] = [];
let pool: Pool | undefined;

function summary(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p: number) => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(3));
  return { samples: samples.length, p50_ms: percentile(0.5), p95_ms: percentile(0.95), max_ms: percentile(1), raw_ms: samples.map(value => Number(value.toFixed(3))) };
}

function fixture(): Database {
  const db = createSeed();
  db.revision = 1;
  db.agentResultArtifacts = {};
  const artifactCount = 762;
  const bodyBytes = Math.ceil(evidenceMiB * 1024 * 1024 / artifactCount);
  for (let i = 0; i < artifactCount; i++) {
    let text = "";
    for (let part = 0; text.length < bodyBytes; part++) text += createHash("sha256").update(`${i}:${part}`).digest("base64");
    const id = `evidence-${i}`;
    db.agentResultArtifacts[id] = { id, ownerId: "me", agentId: "corn", conversationId: "direct-corn", runId: `run-${i}`, toolName: "research", toolId: `tool-${i}`, text: text.slice(0, bodyBytes), contentVersion: "v1", createdAt: "2026-10-28T00:00:00.000Z", sources: [] };
  }
  for (let i = 0; i < 404; i++) db.requests[`request-${i}`] = { messageId: "c1", signature: `sha256:${i}` };
  db.agentWakes = { events: [], policies: { corn: { enabled: true, timezone: "Asia/Shanghai", quietStart: 23, quietEnd: 8, nextReviewAt: 30_000, notifiedCount: 2 } } };
  return db;
}

async function legacySave(client: PoolClient, database: Database, expectedRevision: number) {
  // Reproduce the old full clone plus body-carrying, null-safe anti join. This is
  // benchmark-only code, deliberately retaining the problematic SQL algorithm.
  const projection = projectDatabase(JSON.parse(JSON.stringify(database)));
  await client.query("BEGIN");
  try {
    const accepted = await client.query("UPDATE mewa_state_revision SET revision=$1,attributes=$2::jsonb WHERE singleton AND revision=$3 RETURNING revision", [database.revision, JSON.stringify(projection.attributes), expectedRevision]);
    assert.equal(accepted.rowCount, 1);
    for (const name of databaseTableNames) {
      const table = databaseTables[name], fields = [...table.fields];
      const changed = fields.filter(field => !(table.keys as readonly string[]).includes(field));
      const sameKey = table.keys.map(key => `current.${key} IS NOT DISTINCT FROM incoming.${key}`).join(" AND ");
      const insert = `INSERT INTO ${table.name} AS current (${fields.join(",")}) SELECT ${fields.join(",")} FROM incoming ON CONFLICT (${table.keys.join(",")}) DO UPDATE SET ${changed.map(field => `${field}=excluded.${field}`).join(",")} WHERE (${changed.map(field => `current.${field}`).join(",")}) IS DISTINCT FROM (${changed.map(field => `excluded.${field}`).join(",")})`;
      const encoded = JSON.stringify(projection[name]);
      if (name === "accounts") {
        await client.query(`DELETE FROM ${table.name} current WHERE NOT EXISTS (SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS incoming(${table.columns}) WHERE ${sameKey})`, [encoded]);
        if (projection[name].length) await client.query(`WITH incoming AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS records(${table.columns})) ${insert}`, [encoded]);
      } else await client.query(`WITH incoming AS MATERIALIZED (SELECT * FROM jsonb_to_recordset($1::jsonb) AS records(${table.columns})), removed AS (DELETE FROM ${table.name} current WHERE NOT EXISTS (SELECT 1 FROM incoming WHERE ${sameKey})) ${insert}`, [encoded]);
    }
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

try {
  await admin.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(url);
  scoped.searchParams.set("options", `-c search_path=${schema} -c work_mem=4MB`);
  pool = new Pool({ connectionString: scoped.href, max: 2 });
  const store = await createPostgresDatabaseStore({ pool });
  stores.push(store);
  const db = fixture();
  await store.importDatabase(db);
  const legacy: number[] = [], reconcile: number[] = [], incremental: number[] = [], immutable: number[] = [], capture: number[] = [], deltaCommit: number[] = [], deltaComplete: number[] = [];
  const client = await pool.connect();
  try {
    for (let i = 0; i < iterations; i++) {
      const expected = db.revision!++;
      db.agentWakes!.policies.corn.nextReviewAt!++;
      const start = performance.now();
      await legacySave(client, db, expected);
      legacy.push(performance.now() - start);
    }
  } finally { client.release(); }
  for (let i = 0; i < iterations; i++) {
    // Loading intentionally invalidates the cache, forcing the complete fallback.
    await store.load();
    const expected = db.revision!++;
    db.agentWakes!.policies.corn.nextReviewAt!++;
    const start = performance.now();
    await store.save(db, expected);
    reconcile.push(performance.now() - start);
  }
  for (let i = 0; i < iterations; i++) {
    const expected = db.revision!++;
    db.agentWakes!.policies.corn.nextReviewAt!++;
    const start = performance.now();
    await store.save(db, expected);
    incremental.push(performance.now() - start);
  }
  for (const artifact of Object.values(db.agentResultArtifacts!)) freezeResultArtifact(artifact);
  // Prime the same frozen-evidence baseline established by the runtime's first
  // committed snapshot. Mutable callers remain in the separate sample above.
  const expected = db.revision!++;
  await store.save(db, expected);
  for (let i = 0; i < iterations; i++) {
    const expected = db.revision!++;
    db.agentWakes!.policies.corn.nextReviewAt!++;
    const start = performance.now();
    await store.save(db, expected);
    immutable.push(performance.now() - start);
  }
  let previous = captureDatabaseProjection(db), deltaBytes = 0, changedRows = 0;
  for (let i = 0; i < iterations; i++) {
    db.revision!++;
    db.agentWakes!.policies.corn.nextReviewAt!++;
    const start = performance.now();
    const next = captureDatabaseProjection(db);
    const delta = diffDatabaseProjection(previous, next);
    const projected = performance.now();
    deltaBytes = Buffer.byteLength(JSON.stringify(delta));
    changedRows = databaseTableNames.reduce((sum, key) => sum + delta.tables[key].upserts.length + delta.tables[key].deletes.length, 0);
    await store.saveDelta(delta);
    const committed = performance.now();
    capture.push(projected - start);
    deltaCommit.push(committed - projected);
    deltaComplete.push(committed - start);
    previous = next;
  }
  assert.deepEqual(await store.load(), db);
  const version = await admin.query("SELECT version()");
  console.log(JSON.stringify({
    benchmark: "complete PostgreSQL persistence transactions with one wake-policy row changed",
    scope: "isolated synthetic schema; sequential storage benchmark; excludes HTTP, network and model latency",
    node: process.version, postgres: version.rows[0].version,
    work_mem: "4MB", evidence_mib: evidenceMiB, state_entries: previous.tables.entries.size,
    snapshot_bytes: Buffer.byteLength(JSON.stringify(db)), delta_bytes: deltaBytes, changed_rows: changedRows,
    legacy_full_clone_and_body_anti_join: summary(legacy),
    key_only_full_reconciliation: summary(reconcile),
    warm_mutable_incremental_save_including_projection: summary(incremental),
    warm_immutable_incremental_save_including_projection: summary(immutable),
    delta_capture_and_comparison: summary(capture), delta_transaction: summary(deltaCommit), delta_complete: summary(deltaComplete),
    roundtrip_equal: true,
  }, null, 2));
} finally {
  await Promise.allSettled(stores.map(store => store.close()));
  await pool?.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
}
