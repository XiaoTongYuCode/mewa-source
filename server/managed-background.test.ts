import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createMewaServer, type MewaServerOptions } from "./app.js";
import { createSeed, type Database } from "./seed.js";
import type { AgentPlatform } from "./agent-platform.js";

async function fixture(t: TestContext, options: Partial<MewaServerOptions> = {}) {
  let persisted: Database;
  const server = createMewaServer({ database: createSeed(), auth: false, provider: {}, managedBackground: true,
    persistDatabase: value => { persisted = structuredClone(value); }, ...options });
  await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address(); assert(address && typeof address !== "string");
  t.after(async () => { server.httpServer.closeAllConnections(); await server.close(); });
  return { server, stored: () => structuredClone(persisted!), async post(path: string, body: unknown) {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  } };
}

test("managed HTTP sends persist reply intent without starting work before the coordinator lease", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const sent = await f.post("/api/messages", { actorId: "me", conversationId: "direct-corn", text: "测试受控回复", requestId: "managed-send" });
  assert.equal(sent.status, 201);
  const replyId = `reply-${sent.data.id}-corn`;
  assert(f.stored().pendingAgentReplies![replyId]);
  assert.equal(f.server.isBusy(), false);
  await new Promise(resolve => setTimeout(resolve, 1_600));
  assert(!f.server.snapshot("me").messages.some(message => message.id === replyId), "an HTTP response alone must not schedule an unleased timer");
  f.server.refreshDatabase(f.stored());
  f.server.recover();
  const deadline = Date.now() + 5_000;
  await f.server.maintenance(deadline);
  await f.server.waitForIdle(deadline);
  assert.equal(f.server.isBusy(), false);
  assert.equal(f.stored().messages.filter(message => message.id === replyId).length, 1);
  assert(!f.stored().pendingAgentReplies![replyId]);
});

test("managed construction leaves interrupted wake claims unchanged until explicit lease-owned recovery", async t => {
  const db = createSeed();
  db.agentWakes = { events: [{ id: "interrupted", eventId: "interrupted", kind: "task_completed", ownerId: "me", agentId: "corn", conversationId: "direct-corn", summary: "already executing", occurredAt: "2026-10-12T00:00:00Z", status: "running", availableAt: 1 }], policies: {} };
  const f = await fixture(t, { database: db });
  assert.equal(f.stored().agentWakes!.events[0].status, "running");
  assert.equal(f.server.isBusy(), false);
  f.server.recover();
  assert.equal(f.stored().agentWakes!.events[0].status, "failed");
});

test("bounded cancellation settles the actual reply executor before refresh and prevents a late model publication", { timeout: 10_000 }, async t => {
  let started!: () => void, finish!: () => void;
  const startedPromise = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let hold = true, calls = 0;
  const gateway = createServer(async (req, res) => {
    req.resume(); calls++; started();
    if (hold) await gate;
    if (res.destroyed) return;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "真实模型结果" } }] }));
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address(); assert(address && typeof address !== "string");
  t.after(async () => { finish(); gateway.closeAllConnections(); await new Promise<void>(resolve => gateway.close(() => resolve())); });
  const f = await fixture(t, { provider: { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "test-only", model: "fixture" } });
  const sent = await f.post("/api/messages", { actorId: "me", conversationId: "direct-corn", text: "测试慢回复", requestId: "bounded-send" });
  const replyId = `reply-${sent.data.id}-corn`;
  await f.server.maintenance(Date.now() + 5_000);
  await startedPromise;
  assert.equal(f.server.isBusy(), true);
  await assert.rejects(f.server.waitForIdle(Date.now() + 20), { code: "COORDINATOR_DEADLINE" });
  assert.equal(f.server.isBusy(), false, "abort must be followed by the executor's finally completion");
  assert.equal(f.server.isPoisoned(), false);
  assert(f.stored().pendingAgentReplies![replyId], "interrupted replies retain their durable intent");
  hold = false; finish();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert(!f.stored().messages.some(message => message.id === replyId));
  f.server.refreshDatabase(f.stored()); f.server.recover();
  const deadline = Date.now() + 5_000;
  await f.server.maintenance(deadline); await f.server.waitForIdle(deadline);
  assert.equal(f.stored().messages.filter(message => message.id === replyId).length, 1);
  assert.equal(calls, 2);
});

test("serverless scheduling stays unavailable until a real scheduler is enabled", async t => {
  const beforeServerless = process.env.MEWA_SERVERLESS, beforeScheduler = process.env.MEWA_SCHEDULER_ENABLED;
  process.env.MEWA_SERVERLESS = "true"; delete process.env.MEWA_SCHEDULER_ENABLED;
  t.after(() => {
    if (beforeServerless === undefined) delete process.env.MEWA_SERVERLESS; else process.env.MEWA_SERVERLESS = beforeServerless;
    if (beforeScheduler === undefined) delete process.env.MEWA_SCHEDULER_ENABLED; else process.env.MEWA_SCHEDULER_ENABLED = beforeScheduler;
  });
  const f = await fixture(t);
  const result = await f.post("/api/agents/corn/schedules", { actorId: "me", title: "提醒", prompt: "以后提醒我", schedule: { kind: "interval", minutes: 30, timezone: "Asia/Shanghai" } });
  assert.equal(result.status, 503); assert.equal(result.data.code, "SCHEDULER_UNAVAILABLE");
  assert.equal(f.stored().agentWorkspaces?.corn?.schedules.length ?? 0, 0);
});

test("an uncooperative async dependency poisons the core before lease release and cannot publish late state", { timeout: 10_000 }, async t => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let taskReads = 0;
  const platform = { tasks: { get: async () => { taskReads++; await gate; return undefined; } }, close: async () => {} } as unknown as AgentPlatform;
  const db = createSeed();
  const at = "2026-10-12T00:00:00.000Z";
  db.agentWork = { items: [{ id: "paused-work", ownerId: "me", agentId: "corn", conversationId: "direct-corn", sourceKey: "message:c2", sourceMessageId: "c2", title: "暂停的后台工作", instruction: "不要继续执行", status: "paused", revision: 2, createdAt: at, updatedAt: at, step: 1, attempts: 0, activeTaskId: "00000000-0000-4000-8000-000000000001", taskHistory: [] }] };
  const f = await fixture(t, { database: db, platform });
  t.after(finish);
  await assert.rejects(f.server.maintenance(Date.now() + 20), { code: "COORDINATOR_UNAVAILABLE" });
  assert.equal(taskReads, 1); assert.equal(f.server.isPoisoned(), true);
  assert.throws(() => f.server.refreshDatabase(f.stored()), { code: "COORDINATOR_UNAVAILABLE" });
  const rejected = await f.post("/api/messages", { actorId: "me", conversationId: "direct-corn", text: "不得进入已失效实例", requestId: "poisoned-send" });
  assert.equal(rejected.status, 503);
  const before = f.stored();
  finish();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(f.stored(), before, "a dependency resolving after poisoning must not commit or acknowledge state");
});
