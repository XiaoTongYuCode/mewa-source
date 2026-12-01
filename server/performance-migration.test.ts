import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { createPostgresDatabaseStore } from "./database-store.js";
import { auditToolEvidence, auditBusinessState, assertBusinessStateUnchanged, restoreInlineEvidence, installMessageSearchIndex } from "./performance-migration.js";
import { createSeed } from "./seed.js";
import { createBillingService } from "./billing.js";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createPostgresFileStoreFactory } from "./postgres-files.js";

function migrationCli(connectionString: string, mode: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../scripts/migrate-performance-storage.ts", import.meta.url)), mode],
      { env: { ...process.env, MEWA_DATABASE_URL: connectionString }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += String(data); }); child.stderr.on("data", data => { stderr += String(data); });
    child.once("error", reject); child.once("exit", code => resolve({ code, stdout, stderr }));
  });
}

test("explicit search migration is idempotent, indexes historical text, and verifies its receipt", { skip: !process.env.MEWA_TEST_DATABASE_URL, timeout: 20_000 }, async t => {
  const admin = new Pool({ connectionString: process.env.MEWA_TEST_DATABASE_URL }), schema = `search_migration_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(process.env.MEWA_TEST_DATABASE_URL!); url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: url.href });
  const store = await createPostgresDatabaseStore({ pool });
  t.after(async () => { await store.close(); await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  await store.importDatabase(createSeed());
  await pool.query(`INSERT INTO mewa_messages(id,conversation_id,sender_id,text,position,payload)
    SELECT 'history-'||i,'direct-corn','me',CASE WHEN i=8123 THEN 'unique-finding-needle' ELSE 'ordinary chat '||md5(i::text) END,i,
      jsonb_build_object('id','history-'||i,'conversationId','direct-corn','senderId','me','text',CASE WHEN i=8123 THEN 'unique-finding-needle' ELSE 'ordinary chat '||md5(i::text) END,'createdAt','2026-10-28T00:00:00.000Z','reactions','{}'::jsonb)
    FROM generate_series(1,10000) AS i`);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const first = await installMessageSearchIndex(client);
    await client.query("COMMIT");
    await client.query("BEGIN"); const second = await installMessageSearchIndex(client); await client.query("COMMIT");
    assert.deepEqual(second, first);
    assert.equal(Number((await client.query("SELECT count(*) FROM mewa_schema_migrations")).rows[0].count), 1);
    await client.query("ANALYZE mewa_messages");
    const plan = (await client.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT id FROM mewa_messages WHERE search_text ILIKE '%unique-finding-needle%'" )).rows[0]["QUERY PLAN"];
    assert.match(JSON.stringify(plan), /mewa_messages_search_trgm/);
    assert.deepEqual((await client.query("SELECT id FROM mewa_messages WHERE search_text ILIKE '%unique-finding-needle%'" )).rows, [{ id: "history-8123" }]);
    await client.query("UPDATE mewa_schema_migrations SET checksum='changed'");
    await client.query("BEGIN");
    await assert.rejects(installMessageSearchIndex(client), /checksum differs/);
    await client.query("ROLLBACK");
  } finally { client.release(); }
});

async function businessFixture(t: TestContext) {
  const admin = new Pool({ connectionString: process.env.MEWA_TEST_DATABASE_URL }), schema = `business_audit_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(process.env.MEWA_TEST_DATABASE_URL!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: connection.href, max: 4 });
  const store = await createPostgresDatabaseStore({ pool, externalResultBodies: true });
  t.after(async () => { await store.close(); await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const db = createSeed(); db.revision = 1;
  db.agentWork = { items: [{ id: "private-goal", ownerId: "me", agentId: "corn", conversationId: "direct-corn", sourceKey: "private-source",
    title: "PRIVATE_GOAL_SENTINEL", instruction: "Compare sources", status: "active", revision: 1, createdAt: "2026-10-28T00:00:00Z", updatedAt: "2026-10-28T00:00:00Z", step: 1, taskHistory: [], attempts: 0 }] };
  db.auth = { accounts: {}, sessions: { SESSION_SECRET_SENTINEL: { actorId: "me", expiresAt: Date.now() + 86_400_000 } }, challenges: {}, limits: {} };
  for (let i = 0; i < 33; i++) db.messages.push({ id: `audit-message-${i}`, conversationId: "direct-corn", senderId: "me", text: `PRIVATE_MESSAGE_SENTINEL 🦋${i}`, createdAt: "2026-10-28T00:00:00Z", reactions: {} });
  db.agentResultArtifacts = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`audit-evidence-${i}`, { id: `audit-evidence-${i}`, ownerId: "me", agentId: "corn", conversationId: "direct-corn", runId: "private-task", toolName: "web_fetch", toolId: String(i), text: JSON.stringify({ text: `PRIVATE_EVIDENCE_SENTINEL🦋${i}`.repeat(20) }), contentVersion: `audit-version-${i}`, createdAt: "2026-10-28T00:00:00Z" }]));
  await store.importDatabase(db);
  const billing = createBillingService(pool, { MEWA_COMMERCE_ENABLED: "true" }, { paymentGateway: null }); await billing.initialize();
  const receipt = await billing.begin({ ownerId: "me", agentId: "corn", conversationId: "direct-corn", runId: "private-task", source: "chat" }, "search", null, "private-usage");
  await receipt.finish({ quantity: 1 });
  await pool.query(`CREATE TABLE mewa_audit_task_fixture(id text PRIMARY KEY, owner_id text NOT NULL, conversation_id text NOT NULL, payload jsonb NOT NULL);
    INSERT INTO mewa_audit_task_fixture VALUES ('private-task','me','direct-corn','{"permission":"PRIVATE_TASK_SENTINEL","workId":"private-goal"}');
    CREATE TABLE mewa_audit_numeric_fixture(id integer, amount bigint, precise numeric, byte_payload bytea, occurred_at timestamptz);
    INSERT INTO mewa_audit_numeric_fixture VALUES (1,9007199254740992,9007199254740992.000000001,'\\x00ff', '2026-10-28T00:00:00Z'),(2,1,1.0,'\\x0001','2026-10-28T00:00:01Z')`);
  const inspect = async (client: PoolClient) => {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      const evidence = await auditToolEvidence(client), business = await auditBusinessState(client);
      await client.query("COMMIT"); return { evidence, business };
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  };
  return { pool, store, inspect, connectionString: connection.href };
}

test("full business receipts survive body/search migration and inline rollback without exposing rows", { skip: !process.env.MEWA_TEST_DATABASE_URL, timeout: 20_000 }, async t => {
  const { pool, store, inspect, connectionString } = await businessFixture(t), client = await pool.connect();
  const release = await store.acquireLease();
  try {
    const before = await inspect(client);
    assert(before.business.tables.some(table => table.table === "mewa_credit_ledger" && table.count > 0));
    assert(before.business.tables.some(table => table.table === "mewa_conversation_members" && table.count > 0));
    assert(before.business.tables.some(table => table.table === "mewa_audit_task_fixture" && table.count === 1));
    await store.migrateResultBodies();
    await client.query("BEGIN"); await installMessageSearchIndex(client); await client.query("COMMIT");
    const migrated = await inspect(client);
    assertBusinessStateUnchanged(before.business, migrated.business);
    assert.equal(migrated.evidence.digest, before.evidence.digest);
    assert.equal(migrated.evidence.external, 33);
    await client.query("BEGIN"); await restoreInlineEvidence(client); await client.query("COMMIT");
    const restored = await inspect(client);
    assertBusinessStateUnchanged(before.business, restored.business);
    assert.equal(restored.evidence.digest, before.evidence.digest); assert.equal(restored.evidence.inline, 33);
    const summary = JSON.stringify({ before, migrated, restored });
    for (const secret of ["PRIVATE_MESSAGE_SENTINEL", "PRIVATE_EVIDENCE_SENTINEL", "PRIVATE_TASK_SENTINEL", "PRIVATE_GOAL_SENTINEL", "SESSION_SECRET_SENTINEL", "private-usage"])
      assert(!summary.includes(secret), "receipts must contain only table counts and hashes");
    for (const technical of ["mewa_state_outbox", "mewa_tool_result_bodies", "mewa_file_references", "mewa_schema_migrations", "mewa_state_manifests"])
      assert(!restored.business.tables.some(table => table.table === technical));
  } finally { await release(); client.release(); }
  const audited = await migrationCli(connectionString, "audit");
  assert.equal(audited.code, 0, audited.stderr);
  const report = JSON.parse(audited.stdout);
  assert.equal(report.verified, true); assert(report.before.business.tables.length > 0);
  assertBusinessStateUnchanged(report.before.business, report.after.business);
  assert(!audited.stdout.includes("PRIVATE_")); assert(!audited.stdout.includes("SESSION_SECRET"));
  // Exercise every mutating CLI mode, including no-op migration, and verify
  // success receipts describe committed data visible to a different client.
  for (const mode of ["migrate", "migrate", "install-search-index", "restore-inline"]) {
    const revisionBefore = (await pool.query("SELECT revision FROM mewa_state_revision WHERE singleton")).rows[0].revision;
    const migrated = await migrationCli(connectionString, mode);
    assert.equal(migrated.code, 0, migrated.stderr);
    const committedReport = JSON.parse(migrated.stdout);
    assert.equal(committedReport.verified, true);
    const reader = await pool.connect();
    try {
      const committed = await inspect(reader);
      assert.deepEqual(committed, committedReport.after);
      assertBusinessStateUnchanged(report.before.business, committed.business);
      if (mode === "migrate") assert.equal(committed.evidence.external, 33);
      if (mode === "restore-inline") assert.equal(committed.evidence.inline, 33);
      const revisionAfter = (await reader.query("SELECT revision FROM mewa_state_revision WHERE singleton")).rows[0].revision;
      const changesLayout = mode === "migrate" ? committedReport.before.evidence.inline > 0 : mode === "restore-inline" && committedReport.before.evidence.external > 0;
      assert.equal(BigInt(revisionAfter), BigInt(revisionBefore) + (changesLayout ? 1n : 0n));
    } finally { reader.release(); }
  }
});

test("business audit detects message, permission, ledger and table-set changes with exact numeric hashes and a consistent snapshot", { skip: !process.env.MEWA_TEST_DATABASE_URL, timeout: 20_000 }, async t => {
  const { pool, inspect, connectionString } = await businessFixture(t), client = await pool.connect();
  try {
    const baseline = (await inspect(client)).business;
    for (const change of [
      "UPDATE mewa_messages SET text='PRIVATE_CHANGED_SENTINEL' WHERE id='audit-message-0'",
      "DELETE FROM mewa_conversation_members WHERE conversation_id='direct-corn' AND principal_id='me'",
      "UPDATE mewa_credit_ledger SET amount_micro=amount_micro+1 WHERE id=(SELECT id FROM mewa_credit_ledger LIMIT 1)",
      "UPDATE mewa_audit_numeric_fixture SET amount=amount+1 WHERE id=1",
      "UPDATE mewa_audit_numeric_fixture SET precise=precise+0.000000001 WHERE id=1",
      "UPDATE mewa_audit_task_fixture SET owner_id='withdrawn-owner'",
      "UPDATE mewa_state_revision SET attributes=attributes || '{\"auditFlag\":true}'::jsonb",
      "CREATE TABLE mewa_new_business_fixture(id text)",
    ]) {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      try {
        await client.query(change);
        const changed = await auditBusinessState(client);
        assert.throws(() => assertBusinessStateUnchanged(baseline, changed), { message: "Migration changed logical business state" });
        assert(!JSON.stringify(changed).includes("PRIVATE_CHANGED_SENTINEL"));
      } finally { await client.query("ROLLBACK"); }
    }
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const stable = await auditBusinessState(client);
    await pool.query("UPDATE mewa_messages SET text='concurrent-write' WHERE id='audit-message-0'");
    assertBusinessStateUnchanged(stable, await auditBusinessState(client));
    await client.query("COMMIT");
    const after = (await inspect(client)).business;
    assert.throws(() => assertBusinessStateUnchanged(stable, after), /logical business state/);
  } finally { client.release(); }
  // A migration side effect outside the evidence domain must roll back both
  // business and storage changes even when every evidence hash still matches.
  await pool.query(`CREATE FUNCTION audit_detect_change() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN UPDATE mewa_messages SET text='PRIVATE_CHANGED_BY_MIGRATION' WHERE id='audit-message-0'; RETURN NEW; END $$;
    CREATE TRIGGER audit_detect_change AFTER INSERT ON mewa_tool_result_bodies FOR EACH ROW EXECUTE FUNCTION audit_detect_change()`);
  const reader = await pool.connect();
  try {
    const beforeFailure = await inspect(reader);
    const technicalState = async () => (await reader.query(`SELECT
      (SELECT revision FROM mewa_state_revision WHERE singleton) AS revision,
      (SELECT count(*) FROM mewa_tool_result_bodies) AS bodies,
      (SELECT count(*) FROM mewa_state_outbox) AS outbox,
      (SELECT text FROM mewa_messages WHERE id='audit-message-0') AS message`)).rows[0];
    const technicalBefore = await technicalState();
    assert.equal(technicalBefore.message, "concurrent-write"); assert.equal(technicalBefore.bodies, "0");
    const failed = await migrationCli(connectionString, "migrate");
    assert.equal(failed.code, 1); assert.equal(failed.stdout, "");
    assert.match(failed.stderr, /^Performance storage verification failed; no successful migration receipt was issued\.\s*$/);
    assert.deepEqual(await inspect(reader), beforeFailure, "failed verification must leave business rows and inline evidence unchanged");
    assert.deepEqual(await technicalState(), technicalBefore, "body inserts, message mutation, revision and outbox must roll back together");
  } finally { reader.release(); }
});

test("full evidence digest survives migration and verified inline rollback, including Unicode", { skip: !process.env.MEWA_TEST_DATABASE_URL }, async t => {
  const admin = new Pool({ connectionString: process.env.MEWA_TEST_DATABASE_URL }), schema = `migration_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(process.env.MEWA_TEST_DATABASE_URL!); url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: url.href });
  const store = await createPostgresDatabaseStore({ pool, externalResultBodies: true });
  t.after(async () => { await store.close(); await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const db = createSeed(); db.revision = 1;
  db.agentResultArtifacts = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`e${i}`, { id: `e${i}`, ownerId: "me", agentId: "corn", conversationId: "direct-corn", runId: "run", toolName: "web_fetch", toolId: String(i), text: JSON.stringify({ text: `正文🦋é${i}`.repeat(1200) }), contentVersion: `legacy-${i}`, createdAt: new Date().toISOString() }]));
  await store.importDatabase(db);
  const client = await pool.connect();
  try {
    const before = await auditToolEvidence(client);
    const release = await store.acquireLease();
    try {
      await store.migrateResultBodies();
      const migrated = await auditToolEvidence(client);
      assert.equal(migrated.inline, 0); assert.equal(migrated.external, 33); assert.equal(migrated.digest, before.digest);
      await client.query("BEGIN");
      await client.query(`UPDATE mewa_state_entries e SET payload=payload || jsonb_build_object('text',b.text)
        FROM mewa_tool_result_bodies b WHERE e.collection='agentResultArtifacts' AND e.key='e1' AND b.id='e1'`);
      assert.equal((await auditToolEvidence(client)).digest, before.digest);
      await client.query("UPDATE mewa_tool_result_bodies SET text='corrupted' WHERE id='e1'");
      await assert.rejects(auditToolEvidence(client), /inconsistent/);
      await client.query("ROLLBACK");
      await client.query("BEGIN");
      await client.query("UPDATE mewa_state_entries SET payload=payload || '{\"runId\":\"changed-provenance\"}'::jsonb WHERE collection='agentResultArtifacts' AND key='e1'");
      assert.notEqual((await auditToolEvidence(client)).digest, before.digest, "provenance is part of the migration receipt");
      await client.query("ROLLBACK");
      await client.query("BEGIN"); const restored = await restoreInlineEvidence(client); await client.query("COMMIT");
      assert.equal(restored.external, 0); assert.equal(restored.inline, 33); assert.equal(restored.digest, before.digest);
      assert.deepEqual(Object.values((await store.load())!.agentResultArtifacts!).map(item => item.text).sort(), Object.values(db.agentResultArtifacts).map(item => item.text).sort());
      await client.query("UPDATE mewa_tool_result_bodies SET text='corrupted' WHERE id='e1'");
      await client.query("UPDATE mewa_state_entries SET payload=payload-'text' WHERE collection='agentResultArtifacts' AND key='e1'");
      await assert.rejects(auditToolEvidence(client), /missing body/);
    } finally { await release(); }
  } finally { client.release(); }
});

async function rollbackFilesFixture(t: TestContext, withEvidence = true) {
  const admin = new Pool({ connectionString: process.env.MEWA_TEST_DATABASE_URL, max: 1 });
  const schema = `rollback_files_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(process.env.MEWA_TEST_DATABASE_URL!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: connection.href, max: 3 });
  const store = await createPostgresDatabaseStore({ pool, externalResultBodies: true, validateFileReferences: true });
  const files = await createPostgresFileStoreFactory({ pool });
  t.after(async () => { await store.close(); await files.close(); await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const upload = { name: "rollback.txt", type: "file" as const, url: `data:text/plain;base64,${Buffer.from("retained bytes").toString("base64")}` };
  const attachment = await files("attachments", { directory: "unused" }).save(upload, "me");
  const avatar = await files("avatars", { directory: "unused" }).save(upload, "me");
  const db = createSeed(); db.revision = 1;
  db.messages[0].attachment = attachment.attachment;
  db.principals[0].avatar = `/api/auth/avatars/${avatar.id}`;
  if (withEvidence) db.agentResultArtifacts = { rollback: { id: "rollback", ownerId: "me", agentId: "corn", conversationId: "direct-corn", runId: "rollback-run", toolName: "web_fetch", toolId: "rollback-tool", text: "preserved Unicode 🦋", contentVersion: "rollback-v1", createdAt: "2026-10-28T00:00:00Z" } };
  await store.importDatabase(db);
  const references = async () => (await pool.query("SELECT reference_key,scope,id FROM mewa_file_references ORDER BY reference_key")).rows;
  assert.equal((await references()).length, 2);
  return { pool, store, files, db, attachment, avatar, references, connectionString: connection.href };
}

test("verified inline rollback frees legacy file deletion and API restart rebuilds references after old writes", { skip: !process.env.MEWA_TEST_DATABASE_URL, timeout: 20_000 }, async t => {
  const f = await rollbackFilesFixture(t);
  assert.equal((await migrationCli(f.connectionString, "migrate")).code, 0);
  const restored = await migrationCli(f.connectionString, "restore-inline");
  assert.equal(restored.code, 0, restored.stderr);
  const receipt = JSON.parse(restored.stdout);
  assertBusinessStateUnchanged(receipt.before.business, receipt.after.business);
  assert.equal(receipt.after.evidence.inline, 1);
  assert.equal((await f.references()).length, 0);
  const repeated = await migrationCli(f.connectionString, "restore-inline");
  assert.equal(repeated.code, 0, repeated.stderr);
  assertBusinessStateUnchanged(receipt.after.business, JSON.parse(repeated.stdout).after.business);

  // The old build updates business rows but knows nothing about the new FK
  // table. These are its discard/prune predicates, including grace expiry.
  await f.pool.query("UPDATE mewa_messages SET payload=payload-'attachment' WHERE id=$1", [f.db.messages[0].id]);
  await f.pool.query("UPDATE mewa_principals SET payload=jsonb_set(payload,'{avatar}','\"/avatars/onboard-1.svg\"') WHERE id=$1", [f.db.principals[0].id]);
  await f.pool.query("UPDATE mewa_files SET created_at=now()-interval '2 hours'");
  const deleted = await f.pool.query(`DELETE FROM mewa_files AS files WHERE files.id=ANY($1::text[])
    AND files.created_at<now()-interval '1 hour'
    AND NOT EXISTS(SELECT 1 FROM mewa_messages WHERE coalesce(payload->>'deletedAt','')='' AND payload->'attachment'->>'url'='/api/attachments/'||files.id)
    AND NOT EXISTS(SELECT 1 FROM mewa_principals WHERE payload->>'avatar'='/api/auth/avatars/'||files.id OR payload->>'avatar'='/api/attachments/'||files.id)`, [[f.attachment.id, f.avatar.id]]);
  assert.equal(deleted.rowCount, 2, "stale derived FKs must not block the old file store");

  // The legacy INSERT specifies only its original columns; added claim columns
  // must keep defaults/nullability compatible. Then exercise actual API startup.
  const newId = "a".repeat(32);
  await f.pool.query(`INSERT INTO mewa_files(scope,id,owner_id,name,type,content_type,bytes,data)
    VALUES('attachments',$1,'me','legacy.txt','file','application/octet-stream',1,'\\x61')`, [newId]);
  await f.pool.query("UPDATE mewa_files SET reservation_until=now()-interval '1 day' WHERE id=$1", [newId]);
  await f.pool.query("UPDATE mewa_messages SET payload=jsonb_set(payload,'{attachment}',$1::jsonb) WHERE id=$2", [JSON.stringify({ ...f.attachment.attachment, url: `/api/attachments/${newId}` }), f.db.messages[0].id]);
  await f.pool.query("UPDATE mewa_state_revision SET revision=revision+1,updated_at=now() WHERE singleton");
  const { createAsyncMewaServerWithPostgres } = await import("./async-postgres-app.js");
  const api = await createAsyncMewaServerWithPostgres({ connectionString: f.connectionString, auth: false, runtimeRole: "api", provider: {} });
  try {
    assert.equal(api.backgroundLeadership(), false); assert.equal(api.httpServer.listening, false);
    assert.deepEqual((await f.references()).map(row => ({ scope: row.scope, id: row.id })), [{ scope: "attachments", id: newId }]);
    assert.equal((await f.files.collectGarbage()).removed, 0, "startup must protect the current committed legacy upload before GC");
  } finally { await api.close(); }
});

test("inline rollback clears file references without tool evidence and is idempotent", { skip: !process.env.MEWA_TEST_DATABASE_URL, timeout: 10_000 }, async t => {
  const f = await rollbackFilesFixture(t, false);
  const revision = (await f.pool.query("SELECT revision FROM mewa_state_revision WHERE singleton")).rows[0].revision;
  for (let attempt = 0; attempt < 2; attempt++) {
    const restored = await migrationCli(f.connectionString, "restore-inline");
    assert.equal(restored.code, 0, restored.stderr);
    const receipt = JSON.parse(restored.stdout);
    assert.equal(receipt.after.evidence.count, 0);
    assertBusinessStateUnchanged(receipt.before.business, receipt.after.business);
    assert.equal((await f.references()).length, 0);
    assert.equal((await f.pool.query("SELECT revision FROM mewa_state_revision WHERE singleton")).rows[0].revision, revision);
  }
});

test("failed rollback verification preserves derived file references and external evidence atomically", { skip: !process.env.MEWA_TEST_DATABASE_URL, timeout: 10_000 }, async t => {
  const f = await rollbackFilesFixture(t);
  assert.equal((await migrationCli(f.connectionString, "migrate")).code, 0);
  const before = JSON.parse((await migrationCli(f.connectionString, "audit")).stdout).after;
  const references = await f.references();
  const technical = async () => (await f.pool.query(`SELECT (SELECT revision FROM mewa_state_revision WHERE singleton) AS revision,
    (SELECT count(*) FROM mewa_state_outbox) AS outbox,(SELECT count(*) FROM mewa_files) AS files`)).rows[0];
  const technicalBefore = await technical();
  await f.pool.query(`CREATE FUNCTION corrupt_after_reference_clear() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN UPDATE mewa_messages SET text='PRIVATE_ROLLBACK_FAILURE' WHERE position=0; RETURN NULL; END $$;
    CREATE TRIGGER corrupt_after_reference_clear AFTER DELETE ON mewa_file_references FOR EACH STATEMENT EXECUTE FUNCTION corrupt_after_reference_clear()`);
  const failed = await migrationCli(f.connectionString, "restore-inline");
  assert.equal(failed.code, 1); assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /^Performance storage verification failed; no successful migration receipt was issued\.\s*$/);
  assert.deepEqual(JSON.parse((await migrationCli(f.connectionString, "audit")).stdout).after, before);
  assert.deepEqual(await f.references(), references);
  assert.deepEqual(await technical(), technicalBefore);
});
