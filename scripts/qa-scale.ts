import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createMewaServer } from "../server/app.js";
import type { Database } from "../server/seed.js";
import type { Bootstrap } from "../src/types.js";

// Bounded local acceptance sample, not a sustained load or capacity benchmark.
// Uses a separate temporary database, deterministic text fixtures and injected
// mail. Never loads .env, calls SMTP/models, or reads the preview database.
const directory = mkdtempSync(join(tmpdir(), "mewa-scale-acceptance-"));
const dataFile = join(directory, "db.json");
const delivered = new Map<string, string>();
const options = {
  dataFile,
  provider: {},
  auth: {
    secret: "synthetic-scale-acceptance-secret-not-used-in-live-services",
    sendCode: async (email: string, code: string) => { delivered.set(email, code); },
  },
};
let server = createMewaServer(options);
async function listen() {
  await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address();
  assert(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}
let base = await listen();
async function post(path: string, body: unknown, cookie?: string) {
  const response = await fetch(`${base}/api${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, 200);
  return { data, cookie: response.headers.get("set-cookie")?.split(";", 1)[0] };
}
async function register(email: string, name: string) {
  const challenge = await post("/auth/code", { email });
  const verified = await post("/auth/verify", { challengeId: challenge.data.challengeId, code: delivered.get(email) });
  assert(verified.cookie);
  await post("/auth/onboard", { name, avatar: "/avatars/onboard-1.svg", companionIds: [] }, verified.cookie);
  return { id: verified.data.user.id as string, cookie: verified.cookie };
}
try {
  const alice = await register("scale-alice@example.test", "Scale Alice");
  const bob = await register("scale-bob@example.test", "Scale Bob");
  await server.close();
  const db = JSON.parse(readFileSync(dataFile, "utf8")) as Database;
  const counts = new Map([[alice.id, 0], [bob.id, 0]]);
  for (let chatIndex = 0; chatIndex < 1_000; chatIndex++) {
    // 900 conversations / 9000 messages for Alice, 100 / 1000 for Bob.
    const owner = chatIndex < 900 ? alice.id : bob.id;
    const conversationId = `scale-conversation-${chatIndex}`;
    const createdAt = new Date(Date.UTC(2026, 9, 9, 0, 0, chatIndex * 10)).toISOString();
    counts.set(owner, counts.get(owner)! + 1);
    db.conversations.push({ id: conversationId, name: `规模验证 ${String(chatIndex + 1).padStart(4, "0")} · 长名称与多字节文字`, kind: "group", memberIds: [owner, "corn"], ownerId: owner, createdAt });
    for (let messageIndex = 0; messageIndex < 10; messageIndex++) {
      const senderId = messageIndex % 2 ? "corn" : owner;
      const recipientId = senderId === owner ? "corn" : owner;
      const time = new Date(Date.UTC(2026, 9, 9, 0, 0, chatIndex * 10 + messageIndex)).toISOString();
      db.messages.push({ id: `scale-message-${chatIndex}-${messageIndex}`, conversationId, senderId, text: `第 ${messageIndex + 1} 条合成验收消息。${"验证多字节文本、换行、列表与会话隔离。".repeat(8)}\n这些内容仅存在于隔离临时夹具。`, createdAt: time, recipientIds: [recipientId], readBy: recipientId === "corn" ? { corn: time } : {}, reactions: messageIndex === 0 ? { "💚": [owner] } : {} });
    }
  }
  assert.equal(db.conversations.length, 1_000);
  assert.equal(db.messages.length, 10_000);
  writeFileSync(dataFile, JSON.stringify(db), { mode: 0o600 });
  const databaseBytes = Buffer.byteLength(readFileSync(dataFile));
  const startup = performance.now();
  server = createMewaServer(options);
  base = await listen();
  const startupMs = performance.now() - startup;
  const beforeMemory = process.memoryUsage();
  async function measure(label: string, account: typeof alice, other: typeof bob) {
    const start = performance.now();
    const response = await fetch(`${base}/api/bootstrap?actorId=${other.id}`, { headers: { Cookie: account.cookie } });
    const headersMs = performance.now() - start;
    assert.equal(response.status, 200);
    const text = await response.text();
    const durationMs = performance.now() - start;
    const snapshot = JSON.parse(text) as Bootstrap;
    assert.equal(snapshot.conversations.length, counts.get(account.id));
    assert.equal(snapshot.messages.length, counts.get(account.id)! * 10);
    assert(snapshot.conversations.every(chat => chat.memberIds.includes(account.id) && !chat.memberIds.includes(other.id)));
    const allowedChats = new Set(snapshot.conversations.map(chat => chat.id));
    assert(snapshot.messages.every(message => allowedChats.has(message.conversationId) && message.senderId !== other.id));
    assert.deepEqual(snapshot.principals.filter(person => person.kind === "human").map(person => person.id), [account.id]);
    assert(!text.includes("scale-alice@example.test") && !text.includes("scale-bob@example.test"));
    assert(snapshot.principals.every(person => person.soul === undefined));
    return { label, conversationCount: snapshot.conversations.length, messageCount: snapshot.messages.length, responseBytes: Buffer.byteLength(text), headersMs: Math.round(headersMs * 100) / 100, durationMs: Math.round(durationMs * 100) / 100, isolation: "passed" };
  }
  const sequential = [await measure("alice-single", alice, bob), await measure("bob-single", bob, alice)];
  const parallel = await Promise.all([
    measure("alice-parallel-1", alice, bob), measure("bob-parallel-1", bob, alice),
    measure("alice-parallel-2", alice, bob), measure("bob-parallel-2", bob, alice),
  ]);
  const afterMemory = process.memoryUsage();
  const report = {
    recordedAt: new Date().toISOString(), timezone: "Asia/Shanghai", scope: "isolated local finite sample; not a load test or production capacity certification",
    node: process.version, platform: `${process.platform}/${process.arch}`, fixture: { conversations: 1_000, messages: 10_000, attachmentBytes: 0, accounts: 2, aliceConversations: 900, bobConversations: 100, databaseBytes },
    startupMs: Math.round(startupMs * 100) / 100, sequential, finiteParallel: { requestCount: 4, results: parallel },
    processMemory: { note: "process samples only, not measured peak memory", before: beforeMemory, after: afterMemory },
    passed: true, limits: ["Single local Node process; six measured bootstrap requests", "No real SMTP, model provider, user database, browser render or physical-device test", "No long-running traffic, mutation pressure, network shaping, WebSocket fanout, or multi-instance persistence", "Full-history snapshot remains linear in accessible text history; paging and delta events remain future work"],
  };
  const target = resolve("docs/qa/prelaunch-scale-api.json");
  mkdirSync(resolve("docs/qa"), { recursive: true });
  writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ passed: true, report: target, fixture: report.fixture, startupMs: report.startupMs, sequential, parallelMaxMs: Math.max(...parallel.map(item => item.durationMs)) }, null, 2));
} finally {
  await server.close();
  rmSync(directory, { recursive: true, force: true });
}
