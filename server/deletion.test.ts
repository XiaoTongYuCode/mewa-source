import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createMewaServer } from "./app.js";
import { buildCompletionMessages, type ProviderConfig } from "./provider.js";

const wait = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
async function eventually(check: () => boolean) {
  const deadline = Date.now() + 6_000;
  while (!check()) { assert(Date.now() < deadline, "deletion condition timed out"); await wait(20); }
}
async function fixture(t: TestContext, provider: ProviderConfig = {}) {
  const folder = mkdtempSync(join(tmpdir(), "mewa-deletion-"));
  const dataFile = join(folder, "db.json");
  let server = createMewaServer({ auth: false, dataFile, provider });
  let base = "";
  const listen = async () => {
    await new Promise<void>(done => server.httpServer.listen(0, "127.0.0.1", done));
    const address = server.httpServer.address();
    assert(address && typeof address !== "string");
    base = `http://127.0.0.1:${address.port}`;
  };
  await listen();
  t.after(async () => { await server.close(); rmSync(folder, { recursive: true, force: true }); });
  const api = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`${base}/api${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() };
  };
  return { api, dataFile, snapshot: () => server.snapshot("me"), restart: async (beforeStart?: () => void) => { await server.close(); beforeStart?.(); server = createMewaServer({ auth: false, dataFile, provider }); await listen(); } };
}

test("only authors delete; tombstones remove payload, preserve quotes, and replay idempotently across restart", async t => {
  const { api, dataFile, snapshot, restart } = await fixture(t);
  const body = { conversationId: "direct-xia", text: "DELETE_PRIVATE_SOURCE_TEXT", attachment: { name: "delete-private.txt", type: "file", url: `data:text/plain;base64,${Buffer.from("DELETE_PRIVATE_ATTACHMENT").toString("base64")}` }, requestId: "delete-source" };
  const source = (await api("/messages", body)).data;
  const quotedBody = { actorId: "xia", conversationId: "direct-xia", text: "已有引用仍然可读", replyToId: source.id, requestId: "old-quote" };
  const quoted = (await api("/messages", quotedBody)).data;
  await api("/reactions", { actorId: "xia", messageId: source.id, emoji: "💛" });
  assert.equal((await api(`/messages/${source.id}`, { actorId: "xia" }, "DELETE")).data.code, "AUTHOR_ONLY");
  assert.equal((await api(`/messages/${source.id}`, { actorId: "chen" }, "DELETE")).data.code, "NOT_A_MEMBER");
  assert.equal((await api("/messages/c1", { actorId: "me" }, "DELETE")).status, 403, "Agent owner cannot delete Agent messages");
  const deleted = await api(`/messages/${source.id}`, { actorId: "me" }, "DELETE");
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.text, "");
  assert.equal(deleted.data.attachment, undefined);
  assert.deepEqual(deleted.data.reactions, {});
  assert.equal(deleted.data.id, source.id);
  assert.equal(deleted.data.createdAt, source.createdAt);
  assert(!Number.isNaN(Date.parse(deleted.data.deletedAt)));
  const revision = snapshot().revision;
  assert.deepEqual((await api(`/messages/${source.id}`, { actorId: "me" }, "DELETE")).data, deleted.data);
  assert.equal(snapshot().revision, revision);
  assert.deepEqual((await api("/messages", body)).data, { ...deleted.data, clientRequestId: body.requestId });
  assert.equal((await api("/messages", { ...body, text: "changed" })).status, 409);
  assert.equal((await api("/messages", { ...quotedBody, requestId: "new-quote" })).data.code, "MESSAGE_DELETED");
  assert.equal((await api("/reactions", { actorId: "xia", messageId: source.id, emoji: "💛" })).data.code, "MESSAGE_DELETED");
  assert.equal((await api("/messages", quotedBody)).data.id, quoted.id, "old successful quote replay must stay idempotent");
  assert.equal(snapshot().messages.find(item => item.id === quoted.id)?.replyToId, source.id);
  const stored = readFileSync(dataFile, "utf8");
  assert(!stored.includes("DELETE_PRIVATE_SOURCE_TEXT"));
  assert(!stored.includes("delete-private.txt"));
  assert(!stored.includes(Buffer.from("DELETE_PRIVATE_ATTACHMENT").toString("base64")));
  await restart();
  assert.deepEqual((await api("/messages", body)).data, { ...deleted.data, clientRequestId: body.requestId });
  assert.equal(snapshot().messages.filter(item => item.id === source.id).length, 1);
  assert.equal((await api(`/messages/${source.id}`, { actorId: "me" }, "DELETE")).status, 200);
});

test("deletion cancels both queued and inflight Agent replies permanently and excludes tombstones from future context", async t => {
  let calls = 0;
  let held: ServerResponse | undefined;
  const gateway = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    calls++; held = res;
  });
  await new Promise<void>(done => gateway.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => { gateway.closeAllConnections(); gateway.close(() => done()); }));
  const address = gateway.address();
  assert(address && typeof address !== "string");
  const { api, snapshot, restart, dataFile } = await fixture(t, { baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "delete-test", model: "delete-test", timeoutMs: 10000 });
  const queuedBody = { conversationId: "weekend", text: "@Corn QUEUED_DELETE", requestId: "queued-delete" };
  const queued = (await api("/messages", queuedBody)).data;
  await api(`/messages/${queued.id}`, { actorId: "me" }, "DELETE");
  const inflightBody = { conversationId: "direct-corn", text: "INFLIGHT_DELETE", requestId: "inflight-delete" };
  const inflight = (await api("/messages", inflightBody)).data;
  await eventually(() => calls === 1);
  assert.equal((await api(`/messages/${inflight.id}`, { actorId: "me" }, "DELETE")).status, 200);
  held!.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "不得在删除后发表" } }] }));
  await wait(100);
  assert.deepEqual(snapshot().replying, []);
  assert(!snapshot().messages.some(item => item.replyToId === queued.id || item.replyToId === inflight.id));
  assert.deepEqual(JSON.parse(readFileSync(dataFile, "utf8")).pendingAgentReplies, {});
  await restart(() => {
    // Simulate a redelivered/stale durable queue entry after the source vanished.
    const db = JSON.parse(readFileSync(dataFile, "utf8"));
    db.pendingAgentReplies[`reply-${queued.id}-corn`] = { messageId: queued.id, agentId: "corn" };
    db.pendingAgentReplies[`reply-${inflight.id}-corn`] = { messageId: inflight.id, agentId: "corn" };
    writeFileSync(dataFile, JSON.stringify(db));
  });
  assert.equal((await api("/messages", queuedBody)).data.deletedAt, snapshot().messages.find(item => item.id === queued.id)?.deletedAt);
  assert.equal((await api("/messages", inflightBody)).data.deletedAt, snapshot().messages.find(item => item.id === inflight.id)?.deletedAt);
  await wait(1650);
  assert.equal(calls, 1);
  assert.deepEqual(JSON.parse(readFileSync(dataFile, "utf8")).pendingAgentReplies, {});
  assert(!snapshot().messages.some(item => item.replyToId === queued.id || item.replyToId === inflight.id));
  const state = snapshot();
  const source = { ...inflight, id: "new-context", text: "新消息" };
  const context = buildCompletionMessages({ agent: state.principals.find(item => item.id === "corn")!, conversation: state.conversations.find(item => item.id === "direct-corn")!, source, principals: state.principals, messages: [...state.messages, source] });
  assert(!JSON.stringify(context).includes("INFLIGHT_DELETE"));
  assert(!context.slice(1).some(item => item.content === "[肖彤宇] "));
});

test("failed deletion rolls back content and queued work; legacy idempotency signatures migrate without breaking replay", async t => {
  t.mock.method(console, "error", () => {});
  const { api, snapshot, restart, dataFile } = await fixture(t);
  const body = { conversationId: "direct-corn", text: "测试失败删除恢复", requestId: "delete-rollback" };
  const message = (await api("/messages", body)).data;
  const obstruction = `${dataFile}.${process.pid}.tmp`;
  mkdirSync(obstruction);
  assert.equal((await api(`/messages/${message.id}`, { actorId: "me" }, "DELETE")).status, 500);
  rmSync(obstruction, { recursive: true });
  assert.equal(snapshot().messages.find(item => item.id === message.id)?.text, body.text);
  assert.equal(snapshot().messages.find(item => item.id === message.id)?.deletedAt, undefined);
  await eventually(() => snapshot().messages.some(item => item.replyToId === message.id));
  assert.equal(snapshot().messages.filter(item => item.replyToId === message.id).length, 1);
  const legacy = JSON.stringify({ conversationId: body.conversationId, text: body.text });
  await restart(() => {
    const db = JSON.parse(readFileSync(dataFile, "utf8"));
    db.requests["me:delete-rollback"].signature = legacy;
    writeFileSync(dataFile, JSON.stringify(db));
  });
  assert.equal((await api("/messages", body)).data.id, message.id);
  assert.equal(JSON.parse(readFileSync(dataFile, "utf8")).requests["me:delete-rollback"].signature, `sha256:${createHash("sha256").update(legacy).digest("hex")}`);
  assert.equal((await api(`/messages/${message.id}`, { actorId: "me" }, "DELETE")).status, 200);
});

test('deleting an owned side chat revokes access, cancels its pending reply and persists without touching siblings', async t => {
  let held: ServerResponse | undefined;
  const gateway = createServer(async (req, res) => { for await (const _chunk of req) { /* drain */ } held = res; });
  await new Promise<void>(done => gateway.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>(done => { gateway.closeAllConnections(); gateway.close(() => done()); }));
  const address = gateway.address(); assert(address && typeof address !== 'string');
  const f = await fixture(t, { baseUrl: `http://127.0.0.1:${address.port}`, apiKey: 'fixture', model: 'fixture' });
  const create = (requestId: string) => f.api('/conversations', { kind: 'direct', memberIds: ['corn'], name: requestId,
    thread: { parentId: 'direct-corn', purpose: 'task', requestId } });
  const target = (await create('delete-this')).data, sibling = (await create('keep-this')).data;
  const source = (await f.api('/messages', { conversationId: target.id, text: 'PRIVATE_SIDE_CHAT_MESSAGE', requestId: 'side-delete-message' })).data;
  const work = await f.api('/agents/corn/work', { actorId: 'me', conversationId: target.id, title: '旁聊工作', instruction: '整理材料', requestId: 'side-work' });
  assert.equal(work.status, 201);
  await eventually(() => !!held);
  assert.equal((await f.api(`/conversations/${target.id}`, { actorId: 'xia' }, 'DELETE')).status, 403);
  assert.equal((await f.api('/conversations/direct-corn', { actorId: 'me' }, 'DELETE')).status, 403);
  assert.equal((await f.api('/conversations/weekend', { actorId: 'me' }, 'DELETE')).status, 403);
  assert.equal((await f.api(`/conversations/${target.id}`, { actorId: 'me' }, 'DELETE')).status, 200);
  held!.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'must not publish' } }] }));
  await wait(100);
  assert(!f.snapshot().conversations.some(chat => chat.id === target.id));
  assert(!f.snapshot().messages.some(message => message.conversationId === target.id));
  assert(f.snapshot().conversations.some(chat => chat.id === sibling.id));
  assert(f.snapshot().conversations.some(chat => chat.id === 'direct-corn'));
  assert.equal((await f.api('/messages', { conversationId: target.id, text: 'late retry', requestId: 'late' })).status, 404);
  const stored = JSON.parse(readFileSync(f.dataFile, 'utf8'));
  assert.equal(stored.messages.find((message: any) => message.id === source.id).text, '');
  assert.deepEqual(stored.pendingAgentReplies, {});
  assert.equal(stored.agentWork.items.find((item: any) => item.id === work.data.work.id).status, 'paused');
  await f.restart();
  assert(!f.snapshot().conversations.some(chat => chat.id === target.id));
  assert(!f.snapshot().messages.some(message => message.conversationId === target.id));
  assert.equal((await f.api(`/conversations/${target.id}/read`, { throughMessageId: source.id })).status, 404);
});
