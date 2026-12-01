import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Pool } from "pg";
import { WebSocket } from "ws";
import { createMewaServer } from "./app.js";
import { createMewaServerWithPostgres } from "./postgres-app.js";
import { createSeed } from "./seed.js";
import type { Bootstrap, Message } from "../src/types.js";

const GROUP = "stream-group";
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, label: string, timeout = 7000) {
  const deadline = Date.now() + timeout;
  while (!await check()) { assert(Date.now() < deadline, label); await pause(15); }
}
type PublicMessage = Message & { generating?: boolean };
type ModelRequest = { stream?: boolean; messages: { role: string; content: unknown }[] };
type Stream = {
  request: ModelRequest;
  response: ServerResponse;
  delta(delta: Record<string, unknown>): void;
  finish(reason?: string): void;
};
async function gateway(t: TestContext) {
  const streams: Stream[] = [], failures: string[] = [];
  const server = createServer(async (req, response) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const request = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ModelRequest;
      assert.equal(request.stream, true, "interactive agent model requests must request SSE");
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      response.flushHeaders();
      const event = (value: unknown) => response.write(`data: ${JSON.stringify(value)}\n\n`);
      streams.push({ request, response,
        delta: delta => { event({ choices: [{ index: 0, delta, finish_reason: null }] }); },
        finish: (reason = "stop") => {
          if (response.destroyed || response.writableEnded) return;
          event({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
          response.end("data: [DONE]\n\n");
        },
      });
    } catch (error) {
      failures.push(String(error)); response.statusCode = 500; response.end("Controlled stream fixture failed");
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert(address && typeof address !== "string");
  t.after(async () => {
    for (const stream of streams) stream.finish();
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    assert.deepEqual(failures, [], "controlled model assertions");
  });
  return { streams, provider: { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "isolated-stream-fixture", model: "stream-fixture", timeoutMs: 15000 } };
}
async function socket(t: TestContext, base: string, actorId?: string, cookie?: string) {
  const snapshots: Bootstrap[] = [];
  const ws = new WebSocket(`${base.replace("http:", "ws:")}/ws${actorId ? `?actorId=${encodeURIComponent(actorId)}` : ""}`, cookie ? { headers: { Cookie: cookie } } : undefined);
  ws.on("message", raw => {
    const event = JSON.parse(raw.toString());
    if (event.type === "snapshot") snapshots.push(event.data);
  });
  await once(ws, "open");
  await until(() => snapshots.length > 0, "initial WebSocket snapshot missing");
  t.after(() => ws.terminate());
  return { ws, snapshots, latest: () => snapshots.at(-1)! };
}
const replies = (snapshot: Bootstrap, sourceId: string): PublicMessage[] => snapshot.messages.filter(message => message.replyToId === sourceId);
const phase = (snapshot: Bootstrap, sourceId: string, agentId = "corn") => snapshot.agentActivities?.find(activity => activity.id === `reply-${sourceId}-${agentId}`)?.phase;
async function jsonFixture(t: TestContext) {
  const model = await gateway(t);
  const directory = mkdtempSync(join(tmpdir(), "mewa-reply-stream-")), dataFile = join(directory, "db.json");
  const state = createSeed();
  state.conversations.unshift({ id: GROUP, kind: "group", name: "正文流群", ownerId: "xia", memberIds: ["me", "xia", "corn"], createdAt: new Date().toISOString() });
  writeFileSync(dataFile, JSON.stringify(state));
  const app = createMewaServer({ dataFile, auth: false, provider: model.provider });
  await new Promise<void>(resolve => app.httpServer.listen(0, "127.0.0.1", resolve));
  const address = app.httpServer.address(); assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => { for (const stream of model.streams) stream.finish(); await app.close(); rmSync(directory, { recursive: true, force: true }); });
  const api = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`${base}/api${path}`, { method, headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() };
  };
  const observer = await socket(t, base, "xia");
  const send = async () => {
    const response = await api("/messages", { conversationId: GROUP, text: "@Corn 请给出两段完整的正常正文", agentMentionIds: ["corn"] });
    assert.equal(response.status, 201); const source = response.data as Message;
    await until(() => model.streams.length > 0, "SSE request missing");
    return { source, stream: model.streams[0], replyId: `reply-${source.id}-corn` };
  };
  return { ...model, app, api, base, observer, send, stored: () => JSON.parse(readFileSync(dataFile, "utf8")) };
}

test("WebSocket exposes only complete normal paragraphs before stop, then replaces the same reply id with one complete final", { timeout: 20000 }, async t => {
  const f = await jsonFixture(t), outsider = await socket(t, f.base, "chen"), owner = await socket(t, f.base, "me");
  const { source, stream, replyId } = await f.send();
  await until(() => phase(f.observer.latest(), source.id) === "thinking", "thinking phase missing");
  stream.delta({ reasoning_content: "PRIVATE_REASONING_MUST_NEVER_BE_VISIBLE" });
  await pause(60);
  assert.equal(phase(f.observer.latest(), source.id), "thinking");
  assert.deepEqual(replies(f.observer.latest(), source.id), []);

  stream.delta({ content: "第一段完整正文，" });
  await until(() => phase(f.observer.latest(), source.id) === "responding", "real content must enter responding before any paragraph is complete");
  assert.deepEqual(replies(f.observer.latest(), source.id), [], "incomplete sentences must not create a body bubble");
  stream.delta({ content: "包含中文和🌿。\n\n第二段" });
  const first = "第一段完整正文，包含中文和🌿。";
  await until(() => replies(f.observer.latest(), source.id)[0]?.text === first, "complete first paragraph was not broadcast before model completion");
  const draftCreatedAt = replies(f.observer.latest(), source.id)[0]!.createdAt;
  assert.deepEqual(replies(f.observer.latest(), source.id).map(message => [message.id, message.generating]), [[replyId, true]]);
  assert.equal(f.stored().messages.some((message: Message) => message.id === replyId), false, "a presented paragraph is not a durable chat reply");
  assert.equal((await f.api("/reactions", { messageId: replyId, emoji: "👍" })).status, 404, "a provisional body cannot authorize a reaction or wake");
  assert.equal((await f.api(`/conversations/${GROUP}/read`, { throughMessageId: replyId })).status, 400, "a provisional body cannot become a durable read receipt");
  stream.delta({ content: "仍在生成，暂时没有终止。" });
  await pause(60);
  assert.equal(replies(f.observer.latest(), source.id)[0]?.text, first, "the incomplete trailing paragraph must stay held");
  assert.equal(stream.response.writableEnded, false, "the observation happens while the model stream is still running");
  assert.equal(f.app.isBusy(), true);

  // A disconnected client receives the same transient id on reconnect, without
  // turning that presentation state into a durable or duplicate message.
  await until(() => replies(owner.latest(), source.id)[0]?.generating === true, "owner's socket did not receive the paragraph");
  owner.ws.terminate(); await once(owner.ws, "close");
  const reconnect = await socket(t, f.base, "me");
  assert.deepEqual(replies(reconnect.latest(), source.id).map(message => [message.id, message.text, message.generating]), [[replyId, first, true]]);
  reconnect.ws.terminate();
  stream.finish();
  const final = `${first}\n\n第二段仍在生成，暂时没有终止。`;
  await until(() => replies(f.observer.latest(), source.id)[0]?.text === final && !replies(f.observer.latest(), source.id)[0]?.generating, "stop did not finalize the reply");
  assert.equal(replies(f.observer.latest(), source.id)[0]?.createdAt, draftCreatedAt, "finalization must preserve the frontend paragraph queue's identity");
  assert.deepEqual(replies(f.observer.latest(), source.id).map(message => message.id), [replyId]);
  assert.deepEqual(f.stored().messages.filter((message: Message) => message.replyToId === source.id).map((message: PublicMessage) => [message.id, message.text, message.generating]), [[replyId, final, undefined]]);
  for (const snapshot of f.observer.snapshots) {
    assert(replies(snapshot, source.id).length <= 1, "progress and final must not appear as separate bubbles");
    assert(!JSON.stringify(snapshot).includes("PRIVATE_REASONING"));
  }
  assert(outsider.snapshots.every(snapshot => replies(snapshot, source.id).length === 0), "a nonmember must not see another group's streaming body");
});

test("a provider disconnect retracts the draft and automatically retries before publishing one final reply", { timeout: 15000 }, async t => {
  const f = await jsonFixture(t), { source, stream } = await f.send();
  stream.delta({ content: "这段还没有最终校验。\n\n尚未写完" });
  await until(() => replies(f.observer.latest(), source.id)[0]?.generating === true, "stream paragraph missing");
  stream.response.destroy();
  await until(() => f.streams.length === 2, "broken stream was not retried");
  assert.deepEqual(replies(f.observer.latest(), source.id), [], "failed draft must be retracted before retry");
  f.streams[1].delta({ content: "连接恢复后的完整回复。" }); f.streams[1].finish();
  await until(() => replies(f.observer.latest(), source.id)[0]?.text === "连接恢复后的完整回复。", "retry did not finish");
  assert(!replies(f.observer.latest(), source.id)[0]?.generating);
  assert.deepEqual(f.stored().messages.filter((message: Message) => message.replyToId === source.id).map((message: Message) => message.text), ["连接恢复后的完整回复。"]);
});

test("late split internal serialization retracts prior paragraphs before a format repair and never reaches durable chat", { timeout: 15000 }, async t => {
  const f = await jsonFixture(t), { source, stream } = await f.send();
  stream.delta({ content: "这是看起来正常的第一段。\n\n下一段" });
  await until(() => replies(f.observer.latest(), source.id)[0]?.generating === true, "stream paragraph missing");
  stream.delta({ content: "<｜DS" }); stream.delta({ content: "ML｜function_calls><｜DSML｜invoke name=\"private_tool\">SECRET_INTERNAL_CALL" });
  await until(() => replies(f.observer.latest(), source.id).length === 0, "an invalid internal marker must retract earlier provisional text immediately");
  stream.finish();
  await until(() => f.streams.length > 1 || replies(f.observer.latest(), source.id).some(message => !message.generating), "invalid output did not settle or request its bounded repair");
  if (f.streams.length > 1) {
    f.streams[1].delta({ content: "<｜DSML｜function_calls>SECRET_INTERNAL_REPAIR" }); f.streams[1].finish();
  }
  await until(() => replies(f.observer.latest(), source.id)[0]?.text === "模型返回的结果格式异常，未能完成本次回复。已经完成的操作已保留。", "invalid output must end safely after its bounded repair");
  assert(!JSON.stringify(f.stored().messages).includes("SECRET_INTERNAL"));
  assert(f.observer.snapshots.every(snapshot => !JSON.stringify(snapshot).includes("SECRET_INTERNAL")));
});

test("source deletion, either member revocation and cancellation erase progress and prevent late stream publication", { timeout: 35000 }, async t => {
  for (const action of ["delete-source", "remove-agent", "remove-sender", "cancel-run"] as const) await t.test(action, async t => {
    const f = await jsonFixture(t), { source, stream } = await f.send();
    stream.delta({ content: "撤销前的暂时正文。\n\n下一段" });
    await until(() => replies(f.observer.latest(), source.id)[0]?.generating === true, "stream paragraph missing");
    if (action === "delete-source") assert.equal((await f.api(`/messages/${source.id}`, {}, "DELETE")).status, 200);
    else if (action === "cancel-run") await assert.rejects(f.app.waitForIdle(Date.now() + 40), error => (error as { code?: string }).code === "COORDINATOR_DEADLINE");
    else assert.equal((await f.api(`/conversations/${GROUP}/members`, { actorId: "xia", action: "remove", principalId: action === "remove-agent" ? "corn" : "me" })).status, 200);
    await until(() => replies(f.observer.latest(), source.id).length === 0, "revoked progress still visible on the remaining group member's socket");
    const after = f.observer.snapshots.length;
    stream.delta({ content: "LATE_AFTER_REVOCATION_SECRET。\n\n" }); stream.finish();
    await until(() => !f.app.isBusy(), "cancelled provider did not settle");
    await pause(50);
    assert(f.observer.snapshots.slice(after).every(snapshot => replies(snapshot, source.id).length === 0));
    assert.equal(f.stored().messages.some((message: Message) => message.replyToId === source.id), false, "a revoked stream must not leave a partial or late durable message");
    assert(!JSON.stringify(f.stored()).includes("LATE_AFTER_REVOCATION_SECRET"));
  });
});

const databaseUrl = process.env.MEWA_TEST_DATABASE_URL;
test("resident PostgreSQL sends a live WebSocket paragraph and serves bootstrap while SSE is held, persisting only stop's complete message", { skip: !databaseUrl, timeout: 25000 }, async t => {
  const model = await gateway(t), admin = new Pool({ connectionString: databaseUrl });
  const schema = `reply_stream_${randomUUID().replaceAll("-", "")}`;
  const scoped = new URL(databaseUrl!); scoped.searchParams.set("options", `-c search_path=${schema}`);
  let app: Awaited<ReturnType<typeof createMewaServerWithPostgres>> | undefined, code = "";
  t.after(async () => {
    for (const stream of model.streams) stream.finish();
    await app?.close(); try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  app = await createMewaServerWithPostgres({ connectionString: scoped.href, provider: model.provider,
    auth: { secret: "isolated-stream-postgres-auth-secret-long-enough", sendCode: async (_email, value) => { code = value; } } });
  await new Promise<void>(resolve => app!.httpServer.listen(0, "127.0.0.1", resolve));
  const address = app.httpServer.address(); assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`; let cookie = "";
  const api = async (path: string, body?: unknown, signal?: AbortSignal) => {
    const response = await fetch(`${base}/api${path}`, { method: body === undefined ? "GET" : "POST", signal,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const challenge = await api("/auth/code", { email: "stream-owner@example.test" });
  const verified = await api("/auth/verify", { challengeId: challenge.data.challengeId, code });
  assert.equal(verified.status, 200); cookie = verified.headers.get("set-cookie")!.split(";")[0];
  assert.equal((await api("/auth/onboard", { name: "Stream Owner", avatar: "/avatars/onboard-1.svg", agent: { name: "Stream Agent", avatar: "/avatars/corn.png" } })).status, 200);
  const initial = (await api("/bootstrap")).data as Bootstrap;
  const agent = initial.principals.find(person => person.kind === "agent")!, chat = initial.conversations.find(chat => chat.kind === "direct")!;
  assert(agent); assert(chat);
  const observer = await socket(t, base, undefined, cookie);
  const sent = await api("/messages", { conversationId: chat.id, text: "请给出完整两段正文", requestId: "postgres-stream" });
  assert.equal(sent.status, 201); const sourceId = sent.data.id as string, replyId = `reply-${sourceId}-${agent.id}`;
  await until(() => model.streams.length === 1, "PostgreSQL resident did not start the provider");
  const stream = model.streams[0];
  stream.delta({ reasoning_content: "PRIVATE_POSTGRES_REASONING" });
  stream.delta({ content: "真实数据库途中可见的完整第一段。\n\n最后一段" });
  await until(() => replies(observer.latest(), sourceId)[0]?.generating === true, "WebSocket progress was serialized behind held provider work");
  const midway = await api("/bootstrap", undefined, AbortSignal.timeout(1500));
  assert.equal(midway.status, 200, "same resident coordinator must remain interactive while its provider is pending");
  assert.deepEqual(replies(midway.data, sourceId).map(message => [message.id, message.text, message.generating]), [[replyId, "真实数据库途中可见的完整第一段。", true]]);
  assert.equal(stream.response.writableEnded, false);
  const persisted = await admin.query(`SELECT id,payload FROM ${schema}.mewa_messages WHERE id=$1 OR payload->>'generating'='true'`, [replyId]);
  assert.equal(persisted.rowCount, 0, "neither a paragraph nor its presentation flag may be stored before stop");
  stream.delta({ content: "在 stop 后才完整交付。" }); stream.finish();
  const final = "真实数据库途中可见的完整第一段。\n\n最后一段在 stop 后才完整交付。";
  await until(() => replies(observer.latest(), sourceId)[0]?.text === final && !replies(observer.latest(), sourceId)[0]?.generating, "PostgreSQL final snapshot missing");
  const stored = await admin.query(`SELECT id,text,payload FROM ${schema}.mewa_messages WHERE payload->>'replyToId'=$1`, [sourceId]);
  assert.equal(stored.rowCount, 1); assert.equal(stored.rows[0].id, replyId); assert.equal(stored.rows[0].text, final);
  assert.equal(stored.rows[0].payload.generating, undefined);
  assert(observer.snapshots.every(snapshot => !JSON.stringify(snapshot).includes("PRIVATE_POSTGRES_REASONING")));
});
