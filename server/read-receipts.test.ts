import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { WebSocket } from "ws";
import { createMewaServer } from "./app.js";
import { createSeed, type Database } from "./seed.js";
import { buildCompletionMessages } from "./provider.js";
import type { Message, SnapshotEvent } from "../src/types.js";

const pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
async function eventually(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) { assert(Date.now() < deadline, "receipt update timed out"); await pause(20); }
}
async function fixture(t: TestContext, seed?: Database) {
  const folder = mkdtempSync(join(tmpdir(), "mewa-receipts-"));
  const dataFile = join(folder, "db.json");
  if (seed) writeFileSync(dataFile, JSON.stringify(seed));
  let server = createMewaServer({ auth: false, dataFile, provider: {} });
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
  const connect = async (actorId: string) => {
    const events: SnapshotEvent[] = [];
    const socket = new WebSocket(`${base.replace("http:", "ws:")}/ws?actorId=${actorId}`);
    socket.on("message", raw => events.push(JSON.parse(raw.toString())));
    await new Promise<void>((done, reject) => { socket.once("open", done); socket.once("error", reject); });
    t.after(() => socket.close());
    return events;
  };
  return { api, connect, dataFile, snapshot: (actorId = "me") => server.snapshot(actorId), restart: async () => { await server.close(); server = createMewaServer({ auth: false, dataFile, provider: {} }); await listen(); } };
}

test("legacy receipts migrate once without inventing human reads, and equal message timestamps remain separate read boundaries", async t => {
  const seed = createSeed();
  const createdAt = "2026-10-09T00:00:00.000Z";
  seed.conversations.push({ id: "receipt-legacy", kind: "group", name: "旧回执", memberIds: ["me", "xia", "corn"], createdAt });
  for (const id of ["same-time-first", "same-time-second"])
    seed.messages.push({ id, conversationId: "receipt-legacy", senderId: "me", text: id, createdAt, reactions: {} });
  const { api, snapshot, restart, dataFile } = await fixture(t, seed);
  const first = snapshot().messages.find(item => item.id === "same-time-first")!;
  assert.deepEqual(first.recipientIds, ["xia", "corn"]);
  assert.deepEqual(Object.keys(first.readBy!), ["corn"]);
  assert(Number.isFinite(Date.parse(first.readBy!.corn)));
  for (const message of snapshot().messages) {
    assert(!message.recipientIds?.includes(message.senderId));
    const humans = snapshot().principals.filter(item => item.kind === "human").map(item => item.id);
    assert(!Object.keys(message.readBy!).some(id => humans.includes(id)));
  }
  const response = await api("/conversations/receipt-legacy/read", { actorId: "xia", throughMessageId: first.id, readAt: "1900-01-01T00:00:00Z" });
  assert.deepEqual(response, { status: 200, data: { conversationId: "receipt-legacy", throughMessageId: first.id, updatedCount: 1 } });
  assert(snapshot().messages.find(item => item.id === first.id)!.readBy!.xia);
  assert.notEqual(snapshot().messages.find(item => item.id === first.id)!.readBy!.xia, "1900-01-01T00:00:00Z");
  assert.equal(snapshot().messages.find(item => item.id === "same-time-second")!.readBy!.xia, undefined);
  await api("/conversations/receipt-legacy/members", { actorId: "me", principalId: "chen", action: "add" });
  const savedReceipts = snapshot().messages.filter(item => item.conversationId === "receipt-legacy").map(item => ({ id: item.id, recipientIds: item.recipientIds, readBy: item.readBy }));
  await restart();
  assert.deepEqual(snapshot().messages.filter(item => item.conversationId === "receipt-legacy").map(item => ({ id: item.id, recipientIds: item.recipientIds, readBy: item.readBy })), savedReceipts);
  assert(JSON.parse(readFileSync(dataFile, "utf8")).messages.every((item: Message) => Array.isArray(item.recipientIds) && item.readBy));
});

test("human and Agent messages snapshot recipients; every recipient Agent reads immediately without a mention", async t => {
  const { api, snapshot } = await fixture(t);
  const directHuman = (await api("/messages", { conversationId: "direct-xia", text: "真人消息尚未打开" })).data as Message;
  assert.deepEqual(directHuman.recipientIds, ["xia"]);
  assert.deepEqual(directHuman.readBy, {});
  const group = (await api("/messages", { conversationId: "weekend", text: "不提及也已经送达 Agent" })).data as Message;
  assert.deepEqual(group.recipientIds, ["xia", "corn", "milo"]);
  assert.deepEqual(group.readBy, { corn: group.createdAt, milo: group.createdAt });
  assert.equal(snapshot().replying?.find(item => item.conversationId === "weekend"), undefined);
  const directAgent = (await api("/messages", { conversationId: "direct-corn", text: "测试立即已读" })).data as Message;
  assert.deepEqual(directAgent.recipientIds, ["corn"]);
  assert.deepEqual(directAgent.readBy, { corn: directAgent.createdAt });
  assert.equal(snapshot().messages.filter(item => item.replyToId === directAgent.id).length, 0);
  const triggered = (await api("/messages", { conversationId: "weekend", text: "@Corn 测试回复回执" })).data as Message;
  await eventually(() => [directAgent.id, triggered.id].every(id => snapshot().messages.some(item => item.replyToId === id)));
  const directReply = snapshot().messages.find(item => item.replyToId === directAgent.id)!;
  assert.deepEqual(directReply.recipientIds, ["me"]);
  assert.deepEqual(directReply.readBy, {});
  const groupReply = snapshot().messages.find(item => item.replyToId === triggered.id)!;
  assert.deepEqual(groupReply.recipientIds, ["me", "xia", "milo"]);
  assert.deepEqual(groupReply.readBy, { milo: groupReply.createdAt });
  await api("/conversations/direct-corn/read", { actorId: "me", throughMessageId: directReply.id });
  assert(snapshot().messages.find(item => item.id === directReply.id)!.readBy!.me);
  assert.equal(snapshot().messages.find(item => item.id === directAgent.id)!.readBy!.me, undefined);
  const state = snapshot();
  const messages = buildCompletionMessages({ agent: state.principals.find(item => item.id === "corn")!, conversation: state.conversations.find(item => item.id === "weekend")!, source: groupReply, principals: state.principals, messages: state.messages });
  assert(messages.every(message => Object.keys(message).sort().join(",") === "content,role"));
  assert(!JSON.stringify(messages).includes('"readBy"'));
  assert(!JSON.stringify(messages).includes('"recipientIds"'));
});

test("read updates stop at the observed message, are monotonic/idempotent, and are scoped in API and WebSocket snapshots", async t => {
  const { api, snapshot, connect } = await fixture(t);
  const chat = (await api("/conversations", { kind: "group", name: "边界测试", memberIds: ["xia", "corn"] })).data;
  const first = (await api("/messages", { conversationId: chat.id, text: "第一条" })).data;
  const own = (await api("/messages", { actorId: "xia", conversationId: chat.id, text: "收件人自己的消息" })).data;
  const second = (await api("/messages", { conversationId: chat.id, text: "第二条" })).data;
  const foreign = (await api("/messages", { conversationId: "direct-xia", text: "另一个会话" })).data;
  const latest = (await api("/messages", { conversationId: chat.id, text: "客户端尚未见到的新消息" })).data;
  const [mine, theirs, outsider] = await Promise.all([connect("me"), connect("xia"), connect("chen")]);
  await eventually(() => mine.length > 0 && theirs.length > 0 && outsider.length > 0);
  const before = snapshot().revision!;
  const response = await api(`/conversations/${chat.id}/read`, { actorId: "xia", throughMessageId: second.id });
  assert.equal(response.data.updatedCount, 2);
  const savedTime = snapshot().messages.find(item => item.id === first.id)!.readBy!.xia;
  assert(savedTime);
  assert.equal(snapshot().messages.find(item => item.id === second.id)!.readBy!.xia, savedTime);
  assert.equal(snapshot().messages.find(item => item.id === own.id)!.readBy!.xia, undefined);
  assert.equal(snapshot().messages.find(item => item.id === foreign.id)!.readBy!.xia, undefined);
  assert.equal(snapshot().messages.find(item => item.id === latest.id)!.readBy!.xia, undefined);
  await eventually(() => [mine, theirs, outsider].every(events => events.at(-1)?.data.revision === before + 1));
  assert.equal(mine.at(-1)!.data.messages.find(item => item.id === first.id)!.readBy!.xia, savedTime);
  assert.equal(theirs.at(-1)!.data.messages.find(item => item.id === first.id)!.readBy!.xia, savedTime);
  assert(!outsider.at(-1)!.data.messages.some(item => [first.id, own.id, second.id, latest.id, foreign.id].includes(item.id)));
  const eventCounts = [mine.length, theirs.length, outsider.length];
  for (const throughMessageId of [second.id, first.id]) assert.equal((await api(`/conversations/${chat.id}/read`, { actorId: "xia", throughMessageId })).data.updatedCount, 0);
  await pause(50);
  assert.equal(snapshot().revision, before + 1);
  assert.deepEqual([mine.length, theirs.length, outsider.length], eventCounts);
  assert.equal(snapshot().messages.find(item => item.id === first.id)!.readBy!.xia, savedTime);
  for (const throughMessageId of [foreign.id, "nonexistent"]) assert.equal((await api(`/conversations/${chat.id}/read`, { actorId: "xia", throughMessageId })).data.code, "INVALID_READ_TARGET");
  assert.equal((await api(`/conversations/${chat.id}/read`, { actorId: "chen", throughMessageId: first.id })).data.code, "NOT_A_MEMBER");
  assert.equal((await api(`/conversations/${chat.id}/read`, { actorId: "corn", throughMessageId: first.id })).data.code, "INVALID_ACTOR");
  assert.equal((await api(`/conversations/${chat.id}/read`, { actorId: "xia" })).status, 400);
  assert.equal(snapshot().revision, before + 1);
  assert.equal((await api(`/conversations/${chat.id}/read`, { actorId: "xia", throughMessageId: latest.id })).data.updatedCount, 1);
  assert.equal(snapshot().messages.find(item => item.id === first.id)!.readBy!.xia, savedTime);
});

test("leaving and inviting preserve historical denominators; deleted messages retain receipts but cannot gain new ones", async t => {
  const { api, snapshot, restart } = await fixture(t);
  const chat = (await api("/conversations", { kind: "group", name: "成员与回执", memberIds: ["xia", "corn"] })).data;
  const original = (await api("/messages", { conversationId: chat.id, text: "原始收件人" })).data;
  await api(`/conversations/${chat.id}/read`, { actorId: "xia", throughMessageId: original.id });
  const originalState = structuredClone(snapshot().messages.find(item => item.id === original.id)!);
  await api(`/conversations/${chat.id}/members`, { principalId: "xia", action: "remove" });
  assert.equal((await api(`/conversations/${chat.id}/read`, { actorId: "xia", throughMessageId: original.id })).status, 403);
  await api(`/conversations/${chat.id}/members`, { principalId: "chen", action: "add" });
  assert(snapshot("chen").messages.some(item => item.id === original.id));
  assert.equal((await api(`/conversations/${chat.id}/read`, { actorId: "chen", throughMessageId: original.id })).data.updatedCount, 0);
  assert.deepEqual(snapshot().messages.find(item => item.id === original.id), originalState);
  await api(`/conversations/${chat.id}/members`, { principalId: "xia", action: "add" });
  assert.equal((await api(`/conversations/${chat.id}/read`, { actorId: "xia", throughMessageId: original.id })).data.updatedCount, 0);
  const next = (await api("/messages", { conversationId: chat.id, text: "新的收件人快照" })).data;
  assert.deepEqual(next.recipientIds, ["corn", "chen", "xia"]);
  await api("/reactions", { actorId: "xia", messageId: next.id, emoji: "🔥" });
  assert.deepEqual(snapshot().messages.find(item => item.id === next.id)!.readBy, { corn: next.createdAt });
  await api(`/messages/${next.id}`, { actorId: "me" }, "DELETE");
  assert.equal((await api(`/conversations/${chat.id}/read`, { actorId: "chen", throughMessageId: next.id })).data.updatedCount, 0);
  const tombstone = snapshot().messages.find(item => item.id === next.id)!;
  assert.deepEqual(tombstone.recipientIds, next.recipientIds);
  assert.deepEqual(tombstone.readBy, next.readBy);
  await restart();
  assert.deepEqual(snapshot().messages.find(item => item.id === original.id), originalState);
  assert.deepEqual(snapshot().messages.find(item => item.id === next.id), tombstone);
});

test("failed receipt persistence rolls back timestamps and broadcasts, then the same request succeeds once", async t => {
  t.mock.method(console, "error", () => {});
  const { api, snapshot, dataFile, connect } = await fixture(t);
  const chat = (await api("/conversations", { kind: "group", name: "保存失败", memberIds: ["xia", "corn"] })).data;
  const message = (await api("/messages", { conversationId: chat.id, text: "回执保存失败测试" })).data;
  const mine = await connect("me");
  await eventually(() => mine.length > 0);
  const eventCount = mine.length;
  const revision = snapshot().revision;
  const stored = readFileSync(dataFile, "utf8");
  const obstruction = `${dataFile}.${process.pid}.tmp`;
  mkdirSync(obstruction);
  assert.equal((await api(`/conversations/${chat.id}/read`, { actorId: "xia", throughMessageId: message.id })).status, 500);
  rmSync(obstruction, { recursive: true });
  assert.deepEqual(snapshot().messages.find(item => item.id === message.id)!.readBy, message.readBy);
  assert.equal(snapshot().revision, revision);
  assert.equal(readFileSync(dataFile, "utf8"), stored);
  await pause(50);
  assert.equal(mine.length, eventCount);
  assert.equal((await api(`/conversations/${chat.id}/read`, { actorId: "xia", throughMessageId: message.id })).data.updatedCount, 1);
  await eventually(() => mine.at(-1)?.data.revision === revision! + 1);
  assert(snapshot().messages.find(item => item.id === message.id)!.readBy!.xia);
  assert.equal((await api(`/conversations/${chat.id}/read`, { actorId: "xia", throughMessageId: message.id })).data.updatedCount, 0);
});
