import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import test, { type TestContext } from "node:test";
import { Pool } from "pg";
import WebSocket from "ws";
import { createAsyncMewaServerWithPostgres } from "./async-postgres-app.js";
import type { RuntimeRole } from "./runtime-role.js";
import type { Bootstrap } from "../src/types.js";
import { createRedisRuntime } from "./redis.js";

const url = process.env.MEWA_TEST_DATABASE_URL;
type Node = Awaited<ReturnType<typeof createAsyncMewaServerWithPostgres>>;
async function until(check: () => boolean | Promise<boolean>, milliseconds = 5_000) {
  const deadline = Date.now() + milliseconds;
  while (!await check()) {
    assert.ok(Date.now() < deadline, "condition was not observed before the deadline");
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}
async function fixture(t: TestContext, respond?: (response: ServerResponse) => Promise<void>) {
  const admin = new Pool({ connectionString: url });
  const schema = `runtime_role_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const nodes = new Set<Node>(), sockets = new Set<WebSocket>();
  let calls = 0;
  const gateway = createServer(async (req, res) => {
    for await (const _chunk of req) { /* Consume the bounded local fixture request. */ }
    calls++;
    if (respond) return respond(res);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "独立 worker 已完成这次请求。" } }] }));
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address(); assert(address && typeof address !== "string");
  const providerBase = `http://127.0.0.1:${address.port}/v1`;
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    for (const node of nodes) { node.httpServer.closeAllConnections(); await node.close(); }
    gateway.closeAllConnections(); await new Promise<void>(resolve => gateway.close(() => resolve()));
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  });
  async function start(role: RuntimeRole) {
    const node = await createAsyncMewaServerWithPostgres({ runtimeRole: role, connectionString: connection.href, auth: false,
      provider: { baseUrl: providerBase, apiKey: "local-fixture", model: "runtime-role-fixture" } });
    nodes.add(node);
    await new Promise<void>(resolve => node.httpServer.listen(0, "127.0.0.1", resolve));
    const listener = node.httpServer.address(); assert(listener && typeof listener !== "string");
    const base = `http://127.0.0.1:${listener.port}`;
    return { node, base, async api(path: string, body?: unknown) {
      const response = await fetch(base + "/api" + path, { method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(5_000),
        headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() };
    }, async stop() { await node.close(); nodes.delete(node); } };
  }
  return { start, calls: () => calls, sockets };
}

test("API queues durably without execution; one separate worker completes and API WebSocket observes the commit", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t), api = await f.start("api");
  const events: Array<{ data?: { messages?: Array<{ replyToId?: string; text: string }> } }> = [];
  const socket = new WebSocket(api.base.replace("http:", "ws:") + "/ws?actorId=me"); f.sockets.add(socket);
  socket.on("message", raw => events.push(JSON.parse(String(raw))));
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const sent = await api.api("/messages", { actorId: "me", conversationId: "direct-corn", text: "请确认独立 worker 收到请求", requestId: randomUUID() });
  assert.equal(sent.status, 201);
  await assert.rejects(api.node.runBackground(Infinity), /disabled for the API/);
  assert.throws(() => api.node.attachBackgroundRunner({ waitUntil() {}, async run() {} }), /disabled for the API/);
  await new Promise(resolve => setTimeout(resolve, 1_100));
  assert.equal(f.calls(), 0, "the API's resident timers must not execute pending replies");
  assert.equal(api.node.backgroundLeadership(), false);
  const left = await f.start("worker"), right = await f.start("worker");
  const health = await left.api("/health"); assert.equal(health.status, 200); assert.equal(health.body.role, "worker");
  assert.equal((await left.api("/bootstrap?actorId=me")).status, 404);
  assert.equal((await left.api("/messages", { text: "worker must not serve commands" })).status, 404);
  await Promise.all([left.node.runBackground(Date.now() + 8_000), right.node.runBackground(Date.now() + 8_000)]);
  assert.equal(Number(left.node.backgroundLeadership()) + Number(right.node.backgroundLeadership()), 1);
  await until(() => events.some(event => event.data?.messages?.some(message => message.replyToId === sent.body.id && message.text.includes("独立 worker"))));
  const durable = await api.api("/bootstrap?actorId=me");
  assert.equal(durable.body.messages.filter((message: { replyToId?: string }) => message.replyToId === sent.body.id).length, 1);
  const leader = left.node.backgroundLeadership() ? left : right;
  const standby = left.node.backgroundLeadership() ? right : left;
  await leader.stop();
  await standby.node.runBackground(Date.now() + 5_000);
  assert.equal(standby.node.backgroundLeadership(), true, "completed worker shutdown must release leadership");
  assert.equal((await api.api("/health")).status, 200, "API remains available during worker replacement");
  assert.equal(f.calls() > 0, true);
});

test("worker streaming drafts and avatar phases reach only authorized API sockets through Redis", { skip: !url || !process.env.MEWA_TEST_REDIS_URL, timeout: 20_000 }, async t => {
  const previous = { url: process.env.MEWA_REDIS_URL, namespace: process.env.MEWA_REDIS_NAMESPACE };
  const namespace = `mewa:stream-test:${randomUUID()}`;
  process.env.MEWA_REDIS_URL = process.env.MEWA_TEST_REDIS_URL;
  process.env.MEWA_REDIS_NAMESPACE = namespace;
  let finish!: () => void;
  const completion = new Promise<void>(resolve => { finish = resolve; });
  t.after(async () => {
    finish();
    const redis = createRedisRuntime({ namespace, url: process.env.MEWA_TEST_REDIS_URL });
    await redis.run(client => client.del([`${namespace}:{transient}:watermark`, `${namespace}:{transient}:latest`, `${namespace}:state:revision`]));
    await redis.close();
    if (previous.url === undefined) delete process.env.MEWA_REDIS_URL; else process.env.MEWA_REDIS_URL = previous.url;
    if (previous.namespace === undefined) delete process.env.MEWA_REDIS_NAMESPACE; else process.env.MEWA_REDIS_NAMESPACE = previous.namespace;
  });
  const chunk = (content: string, stop = false) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: stop ? "stop" : null }] })}\n\n`;
  const f = await fixture(t, async res => {
    res.setHeader("Content-Type", "text/event-stream");
    res.write(chunk("[Corn] 第一段实时进度。\n\n第二段"));
    await completion;
    res.end(chunk("已经完成。", true) + "data: [DONE]\n\n");
  });
  const api = await f.start("api"), worker = await f.start("worker");
  const owned: Bootstrap[] = [], foreign: Bootstrap[] = [];
  for (const [actor, received] of [["me", owned], ["xia", foreign]] as const) {
    const socket = new WebSocket(api.base.replace("http:", "ws:") + `/ws?actorId=${actor}`); f.sockets.add(socket);
    socket.on("message", raw => received.push(JSON.parse(String(raw)).data));
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  }
  const sent = await api.api("/messages", { actorId: "me", conversationId: "direct-corn", text: "请分两段告诉我进度", requestId: randomUUID() });
  assert.equal(sent.status, 201);
  const running = worker.node.runBackground(Date.now() + 10_000);
  void running.catch(() => {});
  await until(() => owned.some(snapshot => snapshot.messages.some(message => message.replyToId === sent.body.id && message.generating && message.text.includes("第一段实时进度"))));
  assert.ok(owned.some(snapshot => snapshot.avatarActivities?.some(activity => activity.principalId === "corn" && activity.phase === "responding")));
  assert.equal(foreign.some(snapshot => snapshot.messages.some(message => message.replyToId === sent.body.id)), false);
  assert.equal(api.node.snapshot("me").messages.some(message => message.replyToId === sent.body.id && !message.generating), false, "a draft must not look committed");
  finish(); await running;
  await until(() => owned.some(snapshot => snapshot.messages.some(message => message.replyToId === sent.body.id && !message.generating && message.text.includes("第二段已经完成"))));
  assert.ok(worker.node.outboxMetrics()!.published > 0);
  assert.ok(api.node.fanoutMetrics().received > 0);
  const close = worker.node.close(); assert.equal(worker.node.close(), close); await close;
});
