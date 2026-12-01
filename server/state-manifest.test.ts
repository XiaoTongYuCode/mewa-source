import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createPostgresDatabaseStore, type DatabaseStore } from "./database-store.js";
import { captureDatabaseProjection, diffDatabaseProjection, projectDatabase } from "./database-projection.js";
import { applyCommittedDelta, isCommittedStateDelta, isCommittedFullState, type StateReadResult } from "./committed-state.js";
import { createSeed, type Database } from "./seed.js";
import { appendStateManifest, STATE_MANIFEST_RETENTION } from "./state-manifest.js";

const url = process.env.MEWA_TEST_DATABASE_URL;
const unwrapFull = (value: StateReadResult) => isCommittedFullState(value) ? value.database : value;
type Trace = { sql: string; rows: number; bytes: number };
async function fixture(t: TestContext) {
  const admin = new Pool({ connectionString: url!, max: 2 });
  const schema = `manifest_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const stores: DatabaseStore[] = [], pools: Pool[] = [];
  const trace: Trace[] = [];
  let afterMetadata: (() => Promise<void>) | undefined;
  const create = async (traced = false) => {
    const pool = new Pool({ connectionString: connection.href, max: 2 }); pools.push(pool);
    if (traced) pool.on("connect", client => {
      const query = client.query.bind(client);
      client.query = (async (...args: any[]) => {
        const sql = typeof args[0] === "string" ? args[0] : args[0].text;
        const result = await (query as any)(...args);
        trace.push({ sql, rows: result.rows?.length ?? 0, bytes: Buffer.byteLength(JSON.stringify(result.rows ?? [])) });
        if (sql === "SELECT revision,attributes FROM mewa_state_revision WHERE singleton") await afterMetadata?.();
        return result;
      }) as typeof client.query;
    });
    const store = await createPostgresDatabaseStore({ pool }); stores.push(store); return store;
  };
  t.after(async () => { await Promise.all(stores.map(store => store.close())); await Promise.all(pools.map(pool => pool.end())); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  return { admin, schema, create, trace, pauseMetadata: (callback?: () => Promise<void>) => { afterMetadata = callback; } };
}
function initial(): Database {
  const db = createSeed(); db.revision = 1;
  db.messages = Array.from({ length: 1000 }, (_, i) => ({ id: `message-${i}`, conversationId: "direct-corn", senderId: "me", text: `${i}:` + "a".repeat(300), createdAt: "2026-10-28T00:00:00Z", reactions: {} }));
  db.auth = { accounts: {}, sessions: { session: { actorId: "me", expiresAt: 2_000_000_000_000 } }, challenges: {}, limits: {} };
  return db;
}
async function write(writer: DatabaseStore, before: Database, after: Database) {
  await writer.saveDelta(diffDatabaseProjection(captureDatabaseProjection(before), captureDatabaseProjection(after)));
}

test("sparse committed refresh transfers changed rows only and immediately applies session/member revocation", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t), writer = await f.create(), reader = await f.create(true);
  const base = initial(); await writer.save(base, null);
  const next = structuredClone(base); next.revision = 2; next.messages[500].text = "changed";
  next.auth!.sessions = {}; next.conversations[0].memberIds = next.conversations[0].memberIds.filter(id => id !== "me");
  await write(writer, base, next); f.trace.length = 0;
  const fresh = await reader.readChanges(1);
  assert(isCommittedStateDelta(fresh));
  assert.equal(fresh.delta.tables.messages.upserts.length, 1);
  assert.deepEqual(applyCommittedDelta(base, fresh), next);
  assert(!f.trace.some(query => query.sql.includes("jsonb_agg")), "incremental SQL must never aggregate all rows");
  const payloadQueries = f.trace.filter(query => query.sql.includes("AS row FROM"));
  assert.equal(payloadQueries.find(query => query.sql.includes("mewa_messages"))!.rows, 1);
  const bytes = f.trace.reduce((total, query) => total + query.bytes, 0), fullBytes = Buffer.byteLength(JSON.stringify(next));
  assert(bytes < fullBytes / 20, `sparse wire bytes ${bytes} must be below full snapshot ${fullBytes}`);
  t.diagnostic(`Sparse refresh: ${bytes} SQL response bytes vs ${fullBytes} full snapshot bytes; one message row returned.`);
  f.trace.length = 0;
  assert.equal(await reader.readChanges(2), undefined);
  assert.deepEqual(f.trace.map(query => query.sql), ["SELECT revision FROM mewa_state_revision WHERE singleton"], "unchanged refresh uses one fresh revision query");
});

test("metadata, manifests and rows share one MVCC snapshot while another writer commits", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t), writer = await f.create(), reader = await f.create(true);
  const base = initial(); await writer.save(base, null);
  const second = structuredClone(base); second.revision = 2; second.messages[0].text = "snapshot-two"; await write(writer, base, second);
  const third = structuredClone(second); third.revision = 3; third.messages[0].text = "snapshot-three"; third.auth!.sessions = {};
  let reached!: () => void, release!: () => void;
  const metadataRead = new Promise<void>(resolve => { reached = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.pauseMetadata(async () => { reached(); await gate; });
  const reading = reader.readChanges(1);
  try { await metadataRead; await write(writer, second, third); } finally { f.pauseMetadata(); release(); }
  const fresh = await reading; assert(isCommittedStateDelta(fresh)); assert.equal(fresh.revision, 2);
  assert.deepEqual(applyCommittedDelta(base, fresh), second);
  const latest = await reader.readChanges(2); assert(isCommittedStateDelta(latest));
  assert.deepEqual(applyCommittedDelta(second, latest), third);
  const multi = await reader.readChanges(1); assert(isCommittedStateDelta(multi));
  assert.deepEqual(applyCommittedDelta(base, multi), third);
});

test("manifest gaps, explicit full saves and unknown legacy commits fall back to a complete snapshot", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t), writer = await f.create(), reader = await f.create();
  const base = initial(); await writer.save(base, null);
  const second = structuredClone(base); second.revision = 2; second.messages[0].text = "two"; await write(writer, base, second);
  await f.admin.query(`DELETE FROM ${f.schema}.mewa_state_manifests WHERE revision=2`);
  assert.deepEqual(await reader.readChanges(1), second);
  const third = structuredClone(second); third.revision = 3;
  const normalizer = await f.create(); await normalizer.save(third, 2);
  const normalized = await reader.readChanges(2);
  assert(isCommittedFullState(normalized), "full reconciliation carries its normalization proof");
  assert.deepEqual(normalized.database, third);
  await f.admin.query(`UPDATE ${f.schema}.mewa_state_revision SET revision=4`);
  assert.deepEqual(await reader.readChanges(3), { ...third, revision: 4 });
  await assert.rejects(reader.readChanges(5), /regressed/);
  assert.equal(await reader.readChanges(4), undefined, "failed read rolls back and releases its connection");
});

test("entry map key order from a sparse read matches full PostgreSQL reconstruction", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t), writer = await f.create(), reader = await f.create();
  let base = initial();
  base.auth!.sessions = Object.fromEntries(["opaque:a", "opaque:b", "__proto__"].map(actorId => [actorId, { actorId, expiresAt: 10 }]));
  await writer.save(base, null);
  for (const keys of [["opaque:b", "__proto__", "opaque:a"], ["__proto__", "opaque:a"]]) {
    const next = structuredClone(base); next.revision!++;
    next.auth!.sessions = Object.fromEntries(keys.map(key => [key, base.auth!.sessions[key]]));
    await write(writer, base, next);
    const delta = await reader.readChanges(base.revision!); assert(isCommittedStateDelta(delta));
    const fresh = applyCommittedDelta(base, delta), full = (await reader.load())!;
    assert.deepEqual(Object.keys(fresh.auth!.sessions), Object.keys(full.auth!.sessions));
    assert.deepEqual(projectDatabase(fresh), projectDatabase(full));
    base = next;
  }
});

test("manifest failure rolls back rows, revision and outbox; missing normalization refuses delta writes", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t), writer = await f.create();
  const base = initial(); await writer.save(base, null);
  const next = structuredClone(base); next.revision = 2; next.messages[0].text = "must roll back";
  await f.admin.query(`CREATE FUNCTION ${f.schema}.reject_manifest() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected manifest failure'; END $$;
    CREATE TRIGGER reject_manifest BEFORE INSERT ON ${f.schema}.mewa_state_manifests FOR EACH ROW EXECUTE FUNCTION ${f.schema}.reject_manifest()`);
  const outboxBefore = await f.admin.query(`SELECT count(*)::int AS count FROM ${f.schema}.mewa_state_outbox`);
  await assert.rejects(write(writer, base, next), /injected manifest failure/);
  assert.deepEqual(await writer.load(), base);
  assert.deepEqual((await f.admin.query(`SELECT count(*)::int AS count FROM ${f.schema}.mewa_state_outbox`)).rows, outboxBefore.rows);
  await f.admin.query(`DROP TRIGGER reject_manifest ON ${f.schema}.mewa_state_manifests; DELETE FROM ${f.schema}.mewa_state_manifests`);
  await assert.rejects(write(writer, base, next), /full normalization/);
  assert.deepEqual(await writer.load(), base);
  await writer.save(next, 1);
  assert.deepEqual(await writer.load(), next);
});

test("malformed or unknown changed-key receipts fall back instead of failing or dropping changes", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t), writer = await f.create(), reader = await f.create();
  const base = initial(); await writer.save(base, null);
  const next = structuredClone(base); next.revision = 2; next.auth!.sessions = {}; next.messages[0].text = "latest";
  await write(writer, base, next);
  for (const malformed of [null, [], { futureTable: [] }, { messages: null }, { messages: {} }, { messages: [null] }, { messages: [{ id: 1 }] }, { messages: [{ id: "message-0", extra: "unexpected" }] }, { messages: [{}] }]) {
    await f.admin.query(`UPDATE ${f.schema}.mewa_state_manifests SET changed_keys=$1::jsonb WHERE revision=2`, [JSON.stringify(malformed)]);
    assert.deepEqual(unwrapFull(await reader.readChanges(1)), next);
  }
});

test("manifest retention has a hard revision bound and oversize manifests force full reload", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t); await f.create();
  const client = await f.admin.connect();
  try {
    await client.query("BEGIN"); await client.query(`SET LOCAL search_path=${f.schema}`);
    await client.query("INSERT INTO mewa_state_manifests SELECT revision,1,true,false,'{}'::jsonb FROM generate_series(1,300) revision");
    await appendStateManifest(client, 301);
    assert.equal((await client.query("SELECT count(*)::int AS count FROM mewa_state_manifests")).rows[0].count, STATE_MANIFEST_RETENTION);
    const base = initial(), next = structuredClone(base); next.revision = 2;
    next.requests = Object.fromEntries(Array.from({ length: 4100 }, (_, i) => [`request-${i}`, { messageId: "message-0", signature: "s" }]));
    const delta = diffDatabaseProjection(captureDatabaseProjection(base), captureDatabaseProjection(next));
    await appendStateManifest(client, 302, { ...delta, expectedRevision: 301, revision: 302 });
    assert.deepEqual((await client.query("SELECT full_reload,changed_keys FROM mewa_state_manifests WHERE revision=302")).rows[0], { full_reload: true, changed_keys: {} });
    await client.query("ROLLBACK");
  } finally { client.release(); }
});
