import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createPostgresDatabaseStore, DatabaseConflictError, type DatabaseStore } from "./database-store.js";
import { captureDatabaseProjection, diffDatabaseProjection } from "./database-projection.js";
import { createDefaultAgentIdentity } from "./agent-identity.js";
import { createSeed, type Database } from "./seed.js";

const url = process.env.MEWA_TEST_DATABASE_URL;

async function fixture(t: TestContext) {
  const admin = new Pool({ connectionString: url! });
  const schema = `state_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const stores = new Set<DatabaseStore>();
  const store = async () => {
    const value = await createPostgresDatabaseStore({ connectionString: connection.href });
    stores.add(value);
    return value;
  };
  t.after(async () => {
    await Promise.all([...stores].map(value => value.close()));
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  return { store, admin, schema, async close(value: DatabaseStore) { stores.delete(value); await value.close(); } };
}

function populatedDatabase(): Database {
  const db = createSeed();
  db.revision = 1;
  db.invitations = { ["e".repeat(64)]: { inviterId: "me", createdAt: "2026-10-12T08:00:00.000Z", expiresAt: "2026-10-19T08:00:00.000Z" } };
  const at = "2026-10-12T08:00:00.000Z";
  db.auth = {
    accounts: { "owner@example.test": { id: "me", email: "owner@example.test", onboarded: true, createdAt: 1, googleSub: "verified-subject" } },
    sessions: { ["a".repeat(64)]: { actorId: "me", expiresAt: 2_000_000_000_000 } },
    challenges: { ["b".repeat(64)]: { email: "pending@example.test", codeHash: "c".repeat(64), expiresAt: 2_000_000_000_000, attempts: 1, delivered: true } },
    limits: { global: [1, 2], "email-scope": [2] },
  };
  db.agentWorkspaces = {
    corn: {
      agentId: "corn",
      identity: { ...createDefaultAgentIdentity(db.principals.find(person => person.id === "corn")!, Date.parse(at)), memory: "只属于主人甲的持久记忆", revision: 3 },
      activities: [], approvals: [],
      schedules: [{ id: "schedule-1", agentId: "corn", title: "检查进展", prompt: "检查已有工作", schedule: { kind: "interval", minutes: 30, timezone: "Asia/Shanghai" }, status: "active", nextRunAt: null, lastRunAt: at, lastRunStatus: null, createdAt: at, updatedAt: at, revision: 2, running: true }],
      claims: { "schedule-1": { runId: "wake-1", dueAt: at } },
      toolResults: { "original:create_schedule": { scheduleId: "schedule-1", created: true } },
      files: [{ id: "file-1", name: "notes.md", content: "# 持久工作资料\n不是临时文件", revision: 2, createdAt: at, updatedAt: at }],
      plan: { title: "继续调研", steps: [{ title: "核实来源", status: "in_progress" }], revision: 2, updatedAt: at },
    },
  };
  db.agentWakes = {
    events: [{ id: "wake-1", eventId: "wake-1", kind: "schedule", ownerId: "me", agentId: "corn", conversationId: "direct-corn", scheduleId: "schedule-1", summary: "检查已有工作", occurredAt: at, status: "ready", availableAt: 1, result: { text: "已生成的结果应在重启后继续投递" } }],
    policies: { corn: { enabled: true, timezone: "Asia/Shanghai", quietStart: 23, quietEnd: 8, nextReviewAt: 30_000, notifiedCount: 2 } },
  };
  db.agentWork = { items: [{ id: "work-1", ownerId: "me", agentId: "corn", conversationId: "direct-corn", sourceKey: "message:c1", sourceMessageId: "c1", title: "持久工作", instruction: "核实真实来源", status: "waiting", revision: 3, createdAt: at, updatedAt: at, step: 1, attempts: 0, pendingStepKey: "work-1:1", taskHistory: [] }] };
  db.agentIdeas = { items: [{ id: 'idea-1', ownerId: 'me', agentId: 'corn', conversationId: 'direct-corn', topicKey: 'research', title: '核对资料', summary: '核对资料的新方法', reason: '对应主人问题', nextStep: '对比公开来源', evidence: '私聊请求', category: 'work', sourceMessageIds: ['c2'], assessment: { relevance: 3, value: 2, novelty: 2, confidence: 3, timing: 1 }, status: 'suggested', revision: 1, createdAt: at, updatedAt: at, expiresAt: '2026-11-01T00:00:00Z', delivery: 'ideas', runId: 'discovery-1' }] };
  db.messages.find(message => message.id === 'c3')!.replyOptions = { recipientId: 'me', options: ['先看来源', '先看结论'] };
  db.agentWakes.policies.corn.discoveryReview = { nextReviewAt: 60_000, fingerprint: 'review-1' };
  db.agentWakes.events[0].result!.replyOptions = ['继续研究', '先暂停'];
  db.agentContext = { version: 1, scopes: {} };
  db.agentResultArtifacts = { "result-1": { id: "result-1", ownerId: "me", agentId: "corn", conversationId: "direct-corn", runId: "wake-1", toolName: "calculate", toolId: "tool-1", text: '{"result":84}', contentVersion: "version-1", createdAt: at, sources: [] } };
  db.connectorEvents = { watches: [], pendingEvents: [] };
  db.connectorWebhooks = { subscriptions: [{ id: "hook-1", ownerId: "me", agentId: "corn", conversationId: "direct-corn", label: "主人创建的事件", secret: "test-only-signing-material", status: "active", createdAt: at, receipts: { "event-1": { fingerprint: "fixture-fingerprint", receivedAt: at } } }] };
  db.socialActions = { "wake-1:reaction": { reacted: true, messageId: "c1", emoji: "✨" } };
  db.conversationPreferencesByActor = { me: { "direct-corn": { pinned: true, muted: false } } };
  db.pendingAgentReplies = { "reply-c1-corn": { messageId: "c1", agentId: "corn" } };
  db.requests = { "me:request-1": { messageId: "c1", signature: `sha256:${"d".repeat(64)}` } };
  db.messages[0].deletedAt = at;
  db.conversations.push({ id: 'side-goal', kind: 'direct', name: '手搓小 GPT', ownerId: 'me', memberIds: ['me', 'corn'], createdAt: at,
    thread: { parentId: 'direct-corn', purpose: 'goal', category: '职业', workId: 'work-1', sourceMessageId: 'c2', requestId: 'thread-request', requestSignature: 'sha256:thread' } });
  return db;
}

test("PostgreSQL persists phone identities alongside legacy email accounts and challenges", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const store = await f.store();
  const db = populatedDatabase();
  db.auth!.accounts["+8613800138000"] = { id: "phone-person", phone: "+8613800138000", onboarded: false, createdAt: 1 };
  db.principals.push({ id: "phone-person", kind: "human", name: "Phone", avatar: "/avatars/onboard-1.svg", bio: "", online: false });
  db.auth!.challenges["d".repeat(64)] = { account: "+8613900139000", channel: "phone", codeHash: "e".repeat(64), expiresAt: 2_000_000_000_000, attempts: 1, delivered: true };
  await store.save(db, null);
  await f.close(store);
  const loaded = await (await f.store()).load();
  assert.deepEqual(loaded!.auth, db.auth);
  const rows = await f.admin.query(`SELECT email,payload FROM ${f.schema}.mewa_accounts WHERE id='phone-person'`);
  assert.equal(rows.rows[0].email, "+8613800138000", "legacy column stores the canonical login key");
  assert.equal(rows.rows[0].payload.email, undefined);
  assert.equal(rows.rows[0].payload.phone, "+8613800138000");
});

test("PostgreSQL state preserves accounts, private workspaces and unfinished coordination after restart", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const initial = await f.store();
  assert.equal(await initial.load(), null);
  const db = populatedDatabase();
  await initial.save(db, null);
  assert.deepEqual(await (await f.store()).load(), db);
  await f.close(initial);
  const restarted = await f.store();
  const loaded = await restarted.load();
  assert.deepEqual(loaded, db);
  loaded!.messages.splice(0, 1);
  delete loaded!.auth!.sessions["a".repeat(64)];
  loaded!.agentWorkspaces!.corn.identity.memory = "主人主动更正后的记忆";
  loaded!.revision = 2;
  await restarted.save(loaded!, 1);
  assert.deepEqual(await (await f.store()).load(), loaded, "deleted messages and revoked sessions must not return on another process");
});

test("independent PostgreSQL instances cannot overwrite a newer message or session with a stale snapshot", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const writer = await f.store();
  await writer.save(populatedDatabase(), null);
  const left = await f.store(), right = await f.store();
  const first = (await left.load())!, second = (await right.load())!;
  first.messages.push({ id: "first-send", conversationId: "direct-corn", senderId: "me", text: "第一台实例提交的消息", createdAt: "2026-10-12T08:01:00.000Z", reactions: {} });
  second.messages.push({ id: "second-send", conversationId: "direct-corn", senderId: "me", text: "第二台实例提交的消息", createdAt: "2026-10-12T08:01:01.000Z", reactions: {} });
  first.auth!.sessions = {};
  first.revision = second.revision = 2;
  const results = await Promise.allSettled([left.save(first, 1), right.save(second, 1)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.filter(result => result.status === "rejected").length, 1);
  const rejected = results.find(result => result.status === "rejected")!;
  assert(rejected.status === "rejected" && rejected.reason instanceof DatabaseConflictError);
  const winning = (await writer.load())!;
  assert.equal(winning.revision, 2);
  assert.equal(winning.messages.filter(message => message.id === "first-send" || message.id === "second-send").length, 1);
  const loser = results[0].status === "rejected" ? left : right;
  const retried = (await loser.load())!;
  retried.messages.push({ id: "retry-send", conversationId: "direct-corn", senderId: "me", text: "读取最新状态后重试", createdAt: "2026-10-12T08:01:02.000Z", reactions: {} });
  retried.revision = 3;
  await loser.save(retried, 2);
  const final = (await writer.load())!;
  assert.equal(final.messages.filter(message => message.id === "first-send" || message.id === "second-send" || message.id === "retry-send").length, 2);
  assert.deepEqual(final.auth!.sessions, winning.auth!.sessions, "retry preserves the winning session decision");
});

test("invalid entity replacement is atomic and explicit legacy import cannot replace populated PostgreSQL", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const store = await f.store();
  const original = populatedDatabase();
  await store.importDatabase(original);
  const malformed = structuredClone(original);
  malformed.revision = 2;
  malformed.auth!.accounts = {};
  malformed.messages.push(structuredClone(malformed.messages[0]));
  await assert.rejects(store.save(malformed, 1));
  assert.deepEqual(await store.load(), original, "failed save preserves all tables, including authentication");
  const replacement = createSeed();
  replacement.revision = 50;
  await assert.rejects(store.importDatabase(replacement));
  assert.deepEqual(await store.load(), original, "migration requires an empty destination");
});

test("a database failure partway through multi-table replacement rolls back revision, messages and identity", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const store = await f.store();
  const original = populatedDatabase();
  await store.save(original, null);
  await f.admin.query(`CREATE FUNCTION ${f.schema}.reject_messages() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture rejects message writes'; END $$`);
  await f.admin.query(`CREATE TRIGGER reject_messages BEFORE INSERT OR UPDATE ON ${f.schema}.mewa_messages FOR EACH ROW EXECUTE FUNCTION ${f.schema}.reject_messages()`);
  const changed = structuredClone(original);
  changed.revision = 2;
  changed.principals[0].name = "这项更改必须随失败一起回滚";
  changed.messages.splice(0, 1);
  changed.messages[0].text = "触发真实数据库写入失败";
  changed.auth!.sessions = {};
  await assert.rejects(store.save(changed, 1));
  assert.deepEqual(await (await f.store()).load(), original, "a failed SQL transaction exposes no partial application state");
});

test("a coordinator lease blocks an independent instance until the current state is committed and released", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const first = await f.store(), second = await f.store();
  const db = populatedDatabase();
  await first.save(db, null);
  const release = await first.acquireLease();
  let entered = false;
  const next = second.acquireLease().then(unlock => { entered = true; return unlock; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(entered, false, "independent runtimes cannot enter the same application mutation window");
  db.revision = 2;
  db.auth!.sessions = {};
  await first.save(db, 1);
  await release();
  const unlock = await next;
  assert.equal(entered, true);
  assert.deepEqual(await second.load(), db, "the next coordinator sees revocation and the complete committed snapshot");
  await unlock();
});

test('revision checks skip entity reads but load changes and deletion from another writer', { skip: !url }, async t => {
  const f = await fixture(t), store = await f.store();
  assert.equal(await store.loadIfChanged(null), null);
  const db = populatedDatabase();
  await store.importDatabase(db);
  const release = await store.acquireLease();
  try {
    // Missing entity tables make any accidental full reload fail, even though
    // this already-loaded revision can safely be reused under the lease.
    await f.admin.query(`ALTER TABLE ${f.schema}.mewa_messages RENAME TO held_messages`);
    try { assert.equal(await store.loadIfChanged(db.revision!), undefined); }
    finally { await f.admin.query(`ALTER TABLE ${f.schema}.held_messages RENAME TO mewa_messages`); }
  } finally { await release(); }
  const writer = await f.store(), next = structuredClone(db);
  next.revision = db.revision! + 1;
  next.auth!.sessions = {};
  const writeLease = await writer.acquireLease();
  try { await writer.save(next, db.revision!); } finally { await writeLease(); }
  const readLease = await store.acquireLease();
  try { assert.deepEqual(await store.loadIfChanged(db.revision!), next, 'session revocation must be visible'); }
  finally { await readLease(); }
  await f.admin.query(`DELETE FROM ${f.schema}.mewa_state_revision`);
  assert.equal(await store.loadIfChanged(next.revision!), null, 'missing state is never treated as unchanged');
});


test("warm saves only submit changed rows and never resubmit historical tool evidence", { skip: !url }, async t => {
  const f = await fixture(t), store = await f.store(), db = populatedDatabase();
  db.agentResultArtifacts!["result-1"].text = "tool evidence ".repeat(1_000_000);
  await store.save(db, null);
  await f.admin.query(`CREATE FUNCTION ${f.schema}.reject_evidence() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.collection='agentResultArtifacts' THEN RAISE EXCEPTION 'unchanged evidence was submitted again'; END IF; RETURN NEW; END $$`);
  await f.admin.query(`CREATE TRIGGER reject_evidence BEFORE INSERT OR UPDATE ON ${f.schema}.mewa_state_entries FOR EACH ROW EXECUTE FUNCTION ${f.schema}.reject_evidence()`);
  db.revision = 2;
  db.agentWakes!.policies.corn.nextReviewAt = 60_000;
  await store.save(db, 1);
  const captured = captureDatabaseProjection(db);
  db.messages[0].text = "A small durable message change";
  db.revision = 3;
  const delta = diffDatabaseProjection(captured, captureDatabaseProjection(db));
  assert.equal(delta.tables.entries.upserts.length, 0);
  await store.saveDelta(delta);
  assert.deepEqual(await (await f.store()).load(), db);
});

test("a different accepted base revision cannot reuse a stale projection cache", { skip: !url }, async t => {
  const f = await fixture(t), first = await f.store(), second = await f.store();
  const original = populatedDatabase();
  await first.save(original, null);
  const newer = (await second.load())!;
  newer.messages[0].text = "another writer changed this";
  newer.revision = 2;
  await second.save(newer, 1);
  // The caller explicitly restores the original value from a current snapshot.
  // Comparing against first's revision-1 cache would incorrectly omit this row.
  const desired = (await second.load())!;
  desired.messages[0].text = original.messages[0].text;
  desired.revision = 3;
  await first.save(desired, 2);
  assert.deepEqual(await second.load(), desired);
});

test("failed incremental writes do not advance the cached projection", { skip: !url }, async t => {
  const f = await fixture(t), store = await f.store(), original = populatedDatabase();
  await store.save(original, null);
  await f.admin.query(`CREATE FUNCTION ${f.schema}.reject_message() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture rollback'; END $$`);
  await f.admin.query(`CREATE TRIGGER reject_message BEFORE INSERT OR UPDATE ON ${f.schema}.mewa_messages FOR EACH ROW EXECUTE FUNCTION ${f.schema}.reject_message()`);
  const changed = structuredClone(original);
  changed.principals[0].name = "must roll back";
  changed.messages[0].text = "retry the same mutation";
  changed.revision = 2;
  await assert.rejects(store.save(changed, 1));
  await f.admin.query(`DROP TRIGGER reject_message ON ${f.schema}.mewa_messages`);
  await store.save(changed, 1);
  assert.deepEqual(await (await f.store()).load(), changed);
});

test("delta conflicts and failures preserve atomic revision, revoked sessions and all evidence", { skip: !url }, async t => {
  const f = await fixture(t), left = await f.store(), right = await f.store();
  const original = populatedDatabase();
  await left.save(original, null);
  const before = captureDatabaseProjection(original);
  const first = structuredClone(original), second = structuredClone(original);
  first.revision = second.revision = 2;
  first.auth!.sessions = {};
  first.messages[0].text = "first";
  second.messages[0].text = "second";
  const results = await Promise.allSettled([left.saveDelta(diffDatabaseProjection(before, captureDatabaseProjection(first))), right.saveDelta(diffDatabaseProjection(before, captureDatabaseProjection(second)))]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const failed = results.find(result => result.status === "rejected")!;
  assert.ok(failed.status === "rejected" && failed.reason instanceof DatabaseConflictError);
  assert.deepEqual(await right.load(), results[0].status === "fulfilled" ? first : second);
  const current = (await left.load())!, after = structuredClone(current);
  after.revision = 3;
  after.auth!.sessions = {};
  after.messages[0].text = "reject this delta";
  await f.admin.query(`CREATE FUNCTION ${f.schema}.reject_delta() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'delta rollback'; END $$`);
  await f.admin.query(`CREATE TRIGGER reject_delta BEFORE INSERT OR UPDATE ON ${f.schema}.mewa_messages FOR EACH ROW EXECUTE FUNCTION ${f.schema}.reject_delta()`);
  await assert.rejects(left.saveDelta(diffDatabaseProjection(captureDatabaseProjection(current), captureDatabaseProjection(after))));
  assert.deepEqual(await right.load(), current);
});

test("load retains legacy keys and an explicit full save normalizes them before bridge deltas", { skip: !url }, async t => {
  const f = await fixture(t), store = await f.store(), db = populatedDatabase();
  await store.save(db, null);
  await f.admin.query(`UPDATE ${f.schema}.mewa_state_entries SET key=position::text WHERE collection IN ('agentWork.items','agentIdeas.items','agentWakes.events','connectorWebhooks.subscriptions')`);
  const restart = await f.store(), loaded = (await restart.load())!;
  assert.deepEqual(loaded, db);
  const raw = await f.admin.query(`SELECT key FROM ${f.schema}.mewa_state_entries WHERE collection='agentWork.items'`);
  assert.equal(raw.rows[0].key, "0", "reads never migrate or write storage");
  loaded.revision = 2;
  await restart.save(loaded, 1);
  const normalized = await f.admin.query(`SELECT key FROM ${f.schema}.mewa_state_entries WHERE collection='agentWork.items'`);
  assert.equal(normalized.rows[0].key, "id:work-1");
  const previous = captureDatabaseProjection(loaded);
  loaded.agentWork!.items[0].title = "updated after explicit normalization";
  loaded.revision = 3;
  await restart.saveDelta(diffDatabaseProjection(previous, captureDatabaseProjection(loaded)));
  assert.deepEqual(await (await f.store()).load(), loaded);
});

test("incremental account login-key replacement deletes before reusing unique identities", { skip: !url }, async t => {
  const f = await fixture(t), store = await f.store(), db = populatedDatabase();
  await store.save(db, null);
  db.auth!.accounts["new@example.test"] = { ...db.auth!.accounts["owner@example.test"], email: "new@example.test" };
  delete db.auth!.accounts["owner@example.test"];
  db.revision = 2;
  await store.save(db, 1);
  assert.deepEqual(await (await f.store()).load(), db);
});
