import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { WebSocket } from "ws";
import { createMewaServer } from "./app.js";
import type { ProviderConfig } from "./provider.js";
import { createSeed } from "./seed.js";
import type { SnapshotEvent } from "../src/types.js";

async function eventually(check: () => boolean) {
  const deadline = Date.now() + 7_000;
  while (!check()) {
    assert(Date.now() < deadline, "recovery did not finish within the test deadline");
    await new Promise(done => setTimeout(done, 20));
  }
}

async function fixture(t: TestContext, provider: ProviderConfig = {}) {
  const folder = mkdtempSync(join(tmpdir(), "mewa-recovery-test-"));
  const dataFile = join(folder, "db.json");
  // Existing version 1 data has no revision or per-person preference fields.
  writeFileSync(dataFile, JSON.stringify(createSeed()));
  const server = createMewaServer({ auth: false, dataFile, provider });
  await new Promise<void>(done => server.httpServer.listen(0, "127.0.0.1", done));
  const address = server.httpServer.address();
  assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => { await server.close(); rmSync(folder, { recursive: true, force: true }); });
  const api = async (path: string, body: unknown, method = "POST") => {
    const response = await fetch(`${base}/api${path}`, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  return { server, api, base, dataFile, obstruction: `${dataFile}.${process.pid}.tmp` };
}

test("personal conversation preferences are actor-scoped and revisions survive failed commits and restarts", async t => {
  t.mock.method(console, "error", () => {});
  const { server, api, base, dataFile, obstruction } = await fixture(t);
  const mine: SnapshotEvent[] = [];
  const theirs: SnapshotEvent[] = [];
  const sockets = ["me", "xia"].map(actorId => new WebSocket(`${base.replace("http:", "ws:")}/ws?actorId=${actorId}`));
  sockets[0].on("message", raw => mine.push(JSON.parse(raw.toString())));
  sockets[1].on("message", raw => theirs.push(JSON.parse(raw.toString())));
  await Promise.all(sockets.map(socket => new Promise<void>((done, reject) => { socket.once("open", done); socket.once("error", reject); })));
  const initialRevision = server.snapshot("me").revision!;
  const original = server.snapshot("xia").conversations.find(item => item.id === "weekend")!;
  const preference = { pinned: !original.pinned, muted: !original.muted };
  const patched = await api("/conversations/weekend", { actorId: "me", ...preference }, "PATCH");
  assert.equal(patched.status, 200);
  assert.equal(patched.data.pinned, preference.pinned);
  assert.equal(patched.data.muted, preference.muted);
  assert.equal(server.snapshot("me").revision, initialRevision + 1);
  assert.deepEqual(server.snapshot("xia").conversations.find(item => item.id === "weekend"), original);
  await eventually(() => mine.at(-1)?.data.revision === initialRevision + 1 && theirs.at(-1)?.data.revision === initialRevision + 1);
  assert.equal(mine.at(-1)?.data.conversations.find(item => item.id === "weekend")?.muted, preference.muted);
  assert.equal(theirs.at(-1)?.data.conversations.find(item => item.id === "weekend")?.muted, original.muted);

  const revision = server.snapshot("me").revision!;
  mkdirSync(obstruction);
  const failed = await api("/conversations/weekend", { actorId: "me", muted: !preference.muted }, "PATCH");
  assert.equal(failed.status, 500);
  assert.equal(server.snapshot("me").revision, revision);
  assert.equal(server.snapshot("me").conversations.find(item => item.id === "weekend")?.muted, preference.muted);
  rmSync(obstruction, { recursive: true });
  assert.equal((await api("/conversations/weekend", { actorId: "chen", muted: true }, "PATCH")).status, 403);
  assert.equal(server.snapshot("me").revision, revision);
  const message = { actorId: "me", conversationId: "direct-xia", text: "revision check", requestId: "revision-check" };
  assert.equal((await api("/messages", message)).status, 201);
  assert.equal((await api("/messages", message)).status, 200);
  assert.equal(server.snapshot("me").revision, revision + 1);
  const stored = JSON.parse(readFileSync(dataFile, "utf8"));
  assert.equal(stored.version, 1);
  assert.equal(stored.revision, revision + 1);
  assert.deepEqual(stored.conversationPreferencesByActor.me.weekend, preference);
  await api("/conversations/direct-xia", { actorId: "me", muted: true }, "PATCH");
  const reopened = await api("/conversations", { actorId: "me", kind: "direct", memberIds: ["xia"] });
  assert.equal(reopened.data.muted, true);
  const reopenedByXia = await api("/conversations", { actorId: "xia", kind: "direct", memberIds: ["me"] });
  assert.notEqual(reopenedByXia.data.muted, true);
  const renamed = await api("/conversations/weekend/members", { actorId: "me", principalId: "chen", action: "add" });
  assert.equal(renamed.data.muted, preference.muted);
  const revisionBeforeRestart = server.snapshot("me").revision!;
  const xiaBeforeRestart = server.snapshot("xia").conversations.find(item => item.id === "weekend");
  sockets.forEach(socket => socket.close());
  await server.close();
  const restarted = createMewaServer({ auth: false, dataFile, provider: {} });
  try {
    assert.equal(restarted.snapshot("me").revision, revisionBeforeRestart + 1);
    assert.equal(restarted.snapshot("me").conversations.find(item => item.id === "weekend")?.muted, preference.muted);
    assert.deepEqual(restarted.snapshot("xia").conversations.find(item => item.id === "weekend"), xiaBeforeRestart);
  } finally { await restarted.close(); }
});

test("a failed reply save recovers once without repeating the completed model request", async t => {
  const errors = t.mock.method(console, "error", () => {});
  let calls = 0;
  let held: ServerResponse | undefined;
  const gateway = createServer((req, res) => {
    req.resume();
    req.on("end", () => { calls += 1; held = res; });
  });
  await new Promise<void>(done => gateway.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => { gateway.closeAllConnections(); gateway.close(() => done()); }));
  const address = gateway.address();
  assert(address && typeof address !== "string");
  const { server, api, obstruction, dataFile } = await fixture(t, {
    baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "test-only-key", model: "mock-model",
  });
  const sent = await api("/messages", { conversationId: "direct-corn", text: "persist this complete reply" });
  const queuedRevision = server.snapshot("me").revision!;
  await eventually(() => Boolean(held));
  // Starting the model run now writes its activity record before the request.
  const revision = server.snapshot("me").revision!;
  assert(revision >= queuedRevision + 1, "activity and context persistence must precede the model request");
  assert.equal(JSON.parse(readFileSync(dataFile, "utf8")).agentWorkspaces.corn.activities.find((item: { id: string }) => item.id === `reply-${sent.data.id}-corn`).status, "running");
  mkdirSync(obstruction);
  held!.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "完整模型回复，只生成一次。" } }] }));
  await eventually(() => errors.mock.callCount() > 0);
  assert.equal(server.snapshot("me").revision, revision);
  assert.equal(server.snapshot("me").messages.filter(item => item.replyToId === sent.data.id).length, 0);
  assert.equal(server.snapshot("me").replying?.length, 1);
  rmSync(obstruction, { recursive: true });
  await eventually(() => server.snapshot("me").messages.some(item => item.replyToId === sent.data.id));
  const replies = server.snapshot("me").messages.filter(item => item.replyToId === sent.data.id);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, "完整模型回复，只生成一次。");
  assert.equal(calls, 1);
  assert.equal(server.snapshot("me").revision, revision + 1);
  assert.deepEqual(server.snapshot("me").replying, []);
  const saved = JSON.parse(readFileSync(dataFile, "utf8"));
  assert.deepEqual(saved.pendingAgentReplies, {});
  assert.equal(saved.agentWorkspaces.corn.activities.find((item: { id: string }) => item.id === `reply-${sent.data.id}-corn`).status, "completed");
});

test("failed member removal restores its cancelled pending reply", async t => {
  t.mock.method(console, "error", () => {});
  const { server, api, obstruction } = await fixture(t);
  const sent = await api("/messages", { conversationId: "weekend", text: "@Corn 你好" });
  mkdirSync(obstruction);
  assert.equal((await api("/conversations/weekend/members", { principalId: "corn", action: "remove" })).status, 500);
  rmSync(obstruction, { recursive: true });
  assert(server.snapshot("me").conversations.find(item => item.id === "weekend")?.memberIds.includes("corn"));
  assert.deepEqual(server.snapshot("me").replying?.find(item => item.conversationId === "weekend")?.principalIds, ["corn"]);
  await eventually(() => server.snapshot("me").messages.some(item => item.replyToId === sent.data.id));
  assert.equal(server.snapshot("me").messages.filter(item => item.replyToId === sent.data.id).length, 1);
  assert.deepEqual(server.snapshot("me").replying, []);
});

test("WebSocket rejects foreign origins and malformed request targets without stopping the API", async t => {
  const { base } = await fixture(t);
  const wsUrl = `${base.replace("http:", "ws:")}/ws?actorId=me`;
  for (const origin of ["https://untrusted-origin.invalid", "null", `${base}/extra`, base.replace("127.0.0.1", "localhost")]) {
    const status = await new Promise<number>((done, reject) => {
      const socket = new WebSocket(wsUrl, { origin });
      socket.once("unexpected-response", (_req, res) => { const code = res.statusCode!; res.resume(); socket.terminate(); done(code); });
      socket.on("error", () => {});
      socket.once("open", () => { socket.close(); reject(new Error("foreign Origin was accepted")); });
    });
    assert.equal(status, 403);
  }
  for (const options of [{ origin: base }, { origin: "http://localhost:4173", headers: { Host: "localhost:4173" } }]) {
    const socket = new WebSocket(wsUrl, options);
    const event = await new Promise<SnapshotEvent>((done, reject) => {
      socket.once("message", raw => done(JSON.parse(raw.toString())));
      socket.once("error", reject);
    });
    assert.equal(event.type, "snapshot");
    socket.close();
  }
  const port = Number(new URL(base).port);
  for (const path of ["//[]", "http://[", "/wrong-path"]) {
    const result = await new Promise<string>((done, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      let response = "";
      socket.on("error", reject);
      socket.on("data", raw => response += raw.toString());
      socket.on("end", () => done(response));
      socket.on("connect", () => socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`));
    });
    assert.match(result, /^HTTP\/1\.1 (400|403) /);
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
  }
});
