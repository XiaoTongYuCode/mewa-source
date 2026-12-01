import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { Worker } from "node:worker_threads";
import { createAsyncMewaServerWithPostgres } from "./async-postgres-app.js";
import { createPostgresDatabaseStore } from "./database-store.js";
import { createSeed } from "./seed.js";

const url = process.env.MEWA_TEST_DATABASE_URL;

test("invalid Redis configuration rejects before creating a PostgreSQL state worker", async t => {
  const previous = process.env.MEWA_REDIS_NAMESPACE;
  process.env.MEWA_REDIS_NAMESPACE = "invalid namespace";
  t.after(() => { if (previous === undefined) delete process.env.MEWA_REDIS_NAMESPACE; else process.env.MEWA_REDIS_NAMESPACE = previous; });
  const posted = t.mock.method(Worker.prototype, "postMessage");
  await assert.rejects(createAsyncMewaServerWithPostgres({ connectionString: "postgresql://fixture@127.0.0.1:1/unreachable" }), /Redis namespace/);
  assert.equal(posted.mock.callCount(), 0, "configuration errors must not leave a worker waiting for commands");
});

test("startup rejects and cleans up when COMMIT succeeds but releasing its lease fails before storage effects", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const originalPost = Worker.prototype.postMessage;
  let releases = 0, closed = false;
  t.mock.method(Worker.prototype, "postMessage", function (this: Worker, message: any, transfer?: Parameters<Worker["postMessage"]>[1]) {
    if (message.method === "release" && ++releases === 2) throw new Error("Injected startup lease release failure");
    if (message.method === "close") closed = true;
    return originalPost.call(this, message, transfer);
  });
  const failures: string[] = [];
  await assert.rejects(createAsyncMewaServerWithPostgres({ connectionString: f.connection, auth: false, provider: {}, onUnavailable: reason => failures.push(reason) }), /unavailable/);
  assert.equal(closed, true, "close must not wait for the suppressed storage initialization effect");
  assert.deepEqual(failures, ["state_worker_unavailable"]);
  assert.ok(Number((await f.sql.query("SELECT revision FROM mewa_state_revision")).rows[0].revision) > 0, "the acknowledged startup commit is preserved");
});

async function fixture(t: TestContext, authenticated = false) {
  const admin = new Pool({ connectionString: url });
  const schema = `async_app_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const sql = new Pool({ connectionString: connection.href });
  const nodes = new Set<Awaited<ReturnType<typeof createAsyncMewaServerWithPostgres>>>();
  const secret = "async-coordinator-fixture-secret-at-least-32-characters", token = randomBytes(32).toString("hex");
  const sessionKey = createHmac("sha256", secret).update(`session:${token}`).digest("hex");
  const cookie = `mewa_session=${token}`;
  if (authenticated) {
    const state = createSeed(); state.revision = 1;
    state.auth = { accounts: { "fixture@example.test": { id: "me", email: "fixture@example.test", onboarded: true, createdAt: Date.now() } }, sessions: { [sessionKey]: { actorId: "me", expiresAt: Date.now() + 86_400_000 } }, challenges: {}, limits: {} };
    const store = await createPostgresDatabaseStore({ connectionString: connection.href });
    await store.importDatabase(state); await store.close();
  }
  t.after(async () => {
    for (const node of nodes) await node.close();
    await sql.end(); await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end();
  });
  const start = async () => {
    const node = await createAsyncMewaServerWithPostgres({ connectionString: connection.href, provider: {},
      auth: authenticated ? { secret, sendCode: async () => { throw new Error("No OTP delivery in this fixture"); } } : false });
    nodes.add(node);
    await new Promise<void>(resolve => node.httpServer.listen(0, "127.0.0.1", resolve));
    const address = node.httpServer.address(); assert(address && typeof address !== "string");
    const api = async (path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api${path}`, { method: body === undefined ? "GET" : "POST", headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(authenticated ? { Cookie: cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, body: await response.json() as any, headers: response.headers };
    };
    return { node, api, async stop() { try { await node.close(); } finally { nodes.delete(node); } } };
  };
  return { start, sql, admin, schema, connection: connection.href, sessionKey };
}

test("async coordinator persists human messages before HTTP success and preserves data after restart", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t), first = await f.start();
  assert.equal((await first.api("/bootstrap?actorId=me")).status, 200);
  const sent = await first.api("/messages", { actorId: "me", conversationId: "direct-xia", requestId: "async-human-send", text: "async durable human message" });
  assert.equal(sent.status, 201);
  const durable = await f.sql.query("SELECT payload FROM mewa_messages WHERE id=$1", [sent.body.id]);
  assert.equal(durable.rows[0].payload.text, "async durable human message");
  assert.equal(sent.headers.get("x-mewa-revision"), String((await f.sql.query("SELECT revision FROM mewa_state_revision")).rows[0].revision));
  const metrics = first.node.performanceMetrics();
  for (const phase of ["coordinator_queue", "coordinator_lease", "state_refresh", "state_save", "http"]) assert.ok(metrics.timings[phase].count > 0, phase);
  assert.equal((metrics.details as { redis: { enabled: boolean } }).redis.enabled, Boolean(process.env.MEWA_REDIS_URL?.trim()));
  await first.stop();
  const restarted = await f.start();
  assert.ok((await restarted.api("/bootstrap?actorId=me")).body.messages.some((message: { id: string }) => message.id === sent.body.id));
});

test("HTTP liveness and the main event loop remain responsive while a durable message transaction is blocked", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t), running = await f.start();
  await f.sql.query(`CREATE FUNCTION delay_human_message() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.text='blocked durable message' THEN PERFORM pg_advisory_xact_lock(hashtext('${f.schema}'),712340); END IF; RETURN NEW; END $$;
    CREATE TRIGGER delay_human_message BEFORE INSERT ON mewa_messages FOR EACH ROW EXECUTE FUNCTION delay_human_message()`);
  const blocker = await f.sql.connect();
  await blocker.query("BEGIN"); await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1),712340)", [f.schema]);
  let acknowledged = false;
  const pending = running.api("/messages", { actorId: "me", conversationId: "direct-xia", requestId: "blocked-human-send", text: "blocked durable message" }).then(value => { acknowledged = true; return value; });
  try {
    const until = Date.now() + 3000;
    while (true) {
      const waiting = await f.sql.query("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=(hashtext($1)::bigint & 4294967295)::oid AND objid=712340 AND NOT granted) AS waiting", [f.schema]);
      if (waiting.rows[0].waiting) break;
      if (Date.now() > until) throw new Error("message never entered the blocked PostgreSQL write");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(acknowledged, false, "HTTP success waits for PostgreSQL acknowledgement");
    const health = await Promise.race([running.api("/health"), new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("liveness blocked behind database I/O")), 1000); timer.unref(); })]);
    assert.equal(health.status, 200);
    const read = await Promise.race([running.api("/bootstrap?actorId=me"), new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("committed read blocked behind database I/O")), 1000); timer.unref(); })]);
    assert.equal(read.status, 200);
    assert.equal(read.body.messages.some((message: { text: string }) => message.text === "blocked durable message"), false);
    assert.equal(acknowledged, false);
    assert.equal(Number((await f.sql.query("SELECT count(*) FROM mewa_messages WHERE text='blocked durable message'")).rows[0].count), 0);
  } finally { await blocker.query("ROLLBACK"); blocker.release(); }
  assert.equal((await pending).status, 201);
});

test("async HTTP failure discards the draft and a following command can commit independently", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t), running = await f.start();
  await f.sql.query(`CREATE FUNCTION reject_human_message() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.text='reject async message' THEN RAISE EXCEPTION 'private failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_human_message BEFORE INSERT ON mewa_messages FOR EACH ROW EXECUTE FUNCTION reject_human_message()`);
  const failed = await running.api("/messages", { actorId: "me", conversationId: "direct-xia", requestId: "failed-send", text: "reject async message" });
  assert.equal(failed.status, 500); assert.equal(failed.body.code, "INTERNAL_ERROR");
  const succeeded = await running.api("/messages", { actorId: "me", conversationId: "direct-xia", requestId: "next-send", text: "next command survives" });
  assert.equal(succeeded.status, 201);
  const snapshot = (await running.api("/bootstrap?actorId=me")).body;
  assert.equal(snapshot.messages.some((message: { text: string }) => message.text === "reject async message"), false);
  assert.equal(snapshot.messages.some((message: { id: string }) => message.id === succeeded.body.id), true);
  assert.equal(Number((await f.sql.query("SELECT count(*) FROM mewa_state_entries WHERE collection='requests' AND key='me:failed-send'")).rows[0].count), 0);
});

test("a second async coordinator observes session revocation before authorizing the next request", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t, true), first = await f.start(), second = await f.start();
  assert.equal((await first.api("/bootstrap")).status, 200);
  assert.equal((await second.api("/bootstrap")).status, 200);
  assert.equal((await first.api("/auth/logout", {})).status, 200);
  assert.equal((await second.api("/bootstrap")).status, 401);
  assert.equal(Number((await f.sql.query("SELECT count(*) FROM mewa_state_entries WHERE collection='auth.sessions' AND key=$1", [f.sessionKey])).rows[0].count), 0);
});

test("only one async coordinator owns background recovery while independent HTTP commits remain available", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t), left = await f.start(), right = await f.start();
  let leftRuns = 0, rightRuns = 0;
  left.node.attachBackgroundRunner({ waitUntil() {}, async run() { leftRuns++; } });
  right.node.attachBackgroundRunner({ waitUntil() {}, async run() { rightRuns++; } });
  await Promise.all([left.node.runBackground(Infinity), right.node.runBackground(Infinity)]);
  assert.equal(Number(left.node.backgroundLeadership()) + Number(right.node.backgroundLeadership()), 1);
  assert.equal(leftRuns + rightRuns, 1);
  const follower = left.node.backgroundLeadership() ? right : left;
  const leader = left.node.backgroundLeadership() ? left : right;
  assert.equal((await follower.api("/messages", { actorId: "me", conversationId: "direct-xia", requestId: "follower-message", text: "follower commits while leader is idle" })).status, 201);
  await leader.stop();
  await follower.node.runBackground(Infinity);
  assert.equal(follower.node.backgroundLeadership(), true);
  assert.equal(leftRuns + rightRuns, 2);
});

test("losing the dedicated leadership connection stops the old coordinator before another leader recovers", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t), left = await f.start(), right = await f.start();
  left.node.attachBackgroundRunner({ waitUntil() {}, async run() {} });
  right.node.attachBackgroundRunner({ waitUntil() {}, async run() {} });
  await left.node.runBackground(Infinity);
  assert.equal(left.node.backgroundLeadership(), true);
  const killed = await f.sql.query(`SELECT pg_terminate_backend(pid) AS killed FROM pg_locks
    WHERE locktype='advisory' AND granted AND classid=(hashtext($1)::bigint & 4294967295)::oid
      AND objid=(hashtext('mewa-background-leadership')::bigint & 4294967295)::oid`, [f.schema]);
  assert.equal(killed.rowCount, 1); assert.equal(killed.rows[0].killed, true);
  const until = Date.now() + 3000;
  while (left.node.backgroundLeadership()) {
    if (Date.now() > until) throw new Error("lost leadership was not observed");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await assert.rejects(left.node.runBackground(Infinity), /unavailable/);
  await right.node.runBackground(Infinity);
  assert.equal(right.node.backgroundLeadership(), true);
  assert.equal((await right.api("/messages", { actorId: "me", conversationId: "direct-xia", requestId: "after-leader-loss", text: "new leader preserves writes" })).status, 201);
});

test("async shutdown closes every pool and worker when an earlier resource rejects without exposing driver errors", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t), running = await f.start();
  const ended: string[] = [];
  const originalEnd = Pool.prototype.end;
  t.mock.method(Pool.prototype, "end", async function (this: Pool) {
    const label = (this as Pool & { options: { application_name?: string } }).options.application_name ?? "fixture";
    ended.push(label);
    await new Promise<void>(resolve => originalEnd.call(this, resolve));
    if (label === "mewa-background-leadership") throw new Error("postgresql://private-user:private-password@private-host/private-db");
  });
  const originalPost = Worker.prototype.postMessage;
  let stateWorkerClosed = false;
  t.mock.method(Worker.prototype, "postMessage", function (this: Worker, message: unknown, transfer?: Parameters<Worker["postMessage"]>[1]) {
    if (message && typeof message === "object" && "method" in message && message.method === "close") stateWorkerClosed = true;
    return originalPost.call(this, message, transfer);
  });
  await assert.rejects(running.stop(), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /leadership_pool/);
    assert.doesNotMatch(String(error), /private|postgresql:/);
    assert.deepEqual(error.errors, []);
    return true;
  });
  assert.equal(running.node.httpServer.listening, false);
  for (const label of ["mewa-background-leadership", "mewa-committed-reader", "mewa-files"]) assert.ok(ended.includes(label), label);
  assert.equal(stateWorkerClosed, true);
});

test("idle maintenance skips per-work leases and one fresh source change is reconciled transactionally", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const state = createSeed(), at = new Date().toISOString(); state.revision = 1;
  state.messages.push({ id: "maintenance-source", senderId: "me", conversationId: "direct-corn", text: "A scoped future goal", createdAt: at, reactions: {} });
  state.agentWork = { items: Array.from({ length: 320 }, (_, index) => ({ id: `idle-work-${index}`, ownerId: "me", agentId: "corn", conversationId: "direct-corn",
    sourceKey: `idle-source-${index}`, sourceMessageId: "maintenance-source", title: "Idle goal", instruction: "No external action", status: index === 0 ? "active" : "paused",
    nextReviewAt: new Date(Date.now() + 86_400_000).toISOString(), revision: 1, createdAt: at, updatedAt: at, step: 1, attempts: 0, taskHistory: [] })) };
  const remote = await createPostgresDatabaseStore({ connectionString: f.connection });
  t.after(() => remote.close());
  await remote.importDatabase(state);
  const running = await f.start(); await running.node.runBackground(Infinity);
  const before = running.node.performanceMetrics();
  for (let index = 0; index < 10; index++) await running.node.runBackground(Infinity);
  const after = running.node.performanceMetrics();
  assert.equal(after.timings.coordinator_lease.count - before.timings.coordinator_lease.count, 0, "320 unchanged items must not create 3,200 leases");
  assert.equal(after.timings.state_refresh.count - before.timings.state_refresh.count, 10, "each background invocation reads committed changes once");
  const external = (await remote.load())!;
  external.messages.find(message => message.id === "maintenance-source")!.deletedAt = at;
  const previous = external.revision!; external.revision = previous + 1;
  await remote.save(external, previous);
  await running.node.runBackground(Infinity);
  assert.equal(running.node.performanceMetrics().timings.coordinator_lease.count - after.timings.coordinator_lease.count, 1);
  const durable = (await remote.load())!.agentWork!.items;
  assert.equal(durable[0].status, "paused"); assert.equal(durable[0].sourcePaused, true);
  assert.equal(durable[1].sourcePaused, undefined, "explicit owner pauses are preserved");
});
