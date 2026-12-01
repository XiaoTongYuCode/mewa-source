import { Pool, type PoolClient } from "pg";
import { createPostgresDatabaseStore } from "../server/database-store.js";
import { auditToolEvidence, auditBusinessState, assertBusinessStateUnchanged, restoreInlineEvidence, installMessageSearchIndex } from "../server/performance-migration.js";
import { migrateToolResultBodies } from "../server/tool-result-body-repository.js";
import { appendStateOutbox } from "../server/state-outbox.js";

const mode = process.argv[2] ?? "audit";
if (!["audit", "migrate", "restore-inline", "install-search-index"].includes(mode)) throw new Error("Usage: migrate-performance-storage.ts audit|migrate|restore-inline|install-search-index");
const connectionString = process.env.MEWA_DATABASE_URL;
if (!connectionString?.trim()) throw new Error("MEWA_DATABASE_URL is required");
const pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 5_000, statement_timeout: 60_000, application_name: "mewa-performance-migration" });
pool.on("error", () => {});
let store: Awaited<ReturnType<typeof createPostgresDatabaseStore>> | undefined;
let release: (() => Promise<void>) | undefined;
let receipt: string | undefined;
async function inspect(client: PoolClient) {
  const evidence = await auditToolEvidence(client), business = await auditBusinessState(client);
  return { evidence, business };
}
try {
  // Mutating modes share the runtime's lock. Audit does not initialize schema.
  if (mode !== "audit") { store = await createPostgresDatabaseStore({ pool, externalResultBodies: true }); release = await store.acquireLease(); }
  const client = await pool.connect();
  try {
    await client.query(`BEGIN ISOLATION LEVEL REPEATABLE READ${mode === "audit" ? " READ ONLY" : ""}`);
    const current = mode === "audit" ? undefined : await client.query("SELECT revision FROM mewa_state_revision WHERE singleton FOR UPDATE");
    const before = await inspect(client);
    let searchIndex: Awaited<ReturnType<typeof installMessageSearchIndex>> | undefined;
    if (mode === "migrate") {
      const migrated = await migrateToolResultBodies(client);
      if (migrated.count) {
        const revision = Number(current?.rows[0]?.revision) + 1;
        if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("Evidence migration revision is invalid");
        await client.query("UPDATE mewa_state_revision SET revision=$1,updated_at=now() WHERE singleton", [revision]);
        await appendStateOutbox(client, revision, ["state"]);
      }
    }
    if (mode === "install-search-index") searchIndex = await installMessageSearchIndex(client);
    if (mode === "restore-inline") await restoreInlineEvidence(client);
    const after = mode === "audit" ? before : await inspect(client);
    if (before.evidence.digest !== after.evidence.digest || before.evidence.count !== after.evidence.count || before.evidence.bytes !== after.evidence.bytes) throw new Error("Migration changed logical evidence");
    assertBusinessStateUnchanged(before.business, after.business);
    if ((mode === "migrate" && after.evidence.inline) || (mode === "restore-inline" && after.evidence.external)) throw new Error("Migration did not reach the requested storage layout");
    // Verification precedes the only commit: a mismatch rolls back body rows,
    // metadata, revision/outbox and transactional index DDL together.
    const verified = JSON.stringify({ mode, verified: true, before, after, ...(searchIndex ? { searchIndex } : {}) }, null, 2);
    await client.query("COMMIT");
    receipt = verified;
  } catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
  finally { client.release(); }
} catch {
  console.error("Performance storage verification failed; no successful migration receipt was issued.");
  process.exitCode = 1;
} finally {
  const released = await Promise.allSettled([release?.()]);
  const closed = await Promise.allSettled([store?.close(), pool.end()]);
  if ([...released, ...closed].some(result => result.status === "rejected")) {
    console.error("Migration connection cleanup failed."); process.exitCode = 1;
  }
}
if (!process.exitCode && receipt) console.log(receipt);
