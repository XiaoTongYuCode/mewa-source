import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { createAgentPlatform, type AgentPlatform } from "./agent-platform.js";
import type { PlatformScope } from "./agent-platform-types.js";
import type { AgentTask, TaskSnapshot } from "./agent-task-queue.js";
import { createMewaServer } from "./app.js";

const url = process.env.MEWA_TEST_DATABASE_URL;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
test("reaction background-start capability remains narrow and durably reuses agreed work", { skip: !url, timeout: 30000 }, async t => {
  const admin = new Pool({ connectionString: url });
  const schema = `react_${randomUUID().replaceAll("-", "")}`;
  const connection = new URL(url!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const env = {
    MEWA_DATABASE_URL: connection.href, MEWA_CREDENTIAL_KEY: randomBytes(32).toString("base64"), MEWA_TASK_QUEUE_SCHEMA: `${schema}_jobs`,
    MEWA_GOOGLE_CLIENT_ID: "test-only", MEWA_GOOGLE_CLIENT_SECRET: "test-only", MEWA_GOOGLE_REDIRECT_URI: "http://localhost/api/agent-platform/google/callback", MEWA_BROWSER_ENABLED: "true",
  };
  let platform: AgentPlatform | undefined, generated = 0;
  const delivered = new Map<string, AgentTask>();
  const requests: { tools?: { function: { name: string } }[]; messages?: { content: string }[] }[] = [];
  const gateway = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8"))); generated++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "已完成主人委托的公开资料整理。" } }] }));
  });
  // Register cleanup before initialization so an early failure cannot leave test resources behind.
  t.after(async () => {
    await platform?.close();
    gateway.closeAllConnections(); if (gateway.listening) await new Promise<void>(resolve => gateway.close(() => resolve()));
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema}_jobs CASCADE`); await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address(); assert(address && typeof address !== "string");
  const provider = { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "test-only", model: "reaction-test" };
  const scope = (ownerId = "alice", runId = randomUUID()): PlatformScope => ({ ownerId, agentId: `${ownerId}-agent`, conversationId: `${ownerId}-chat`, runId });
  function snapshot(own: PlatformScope): TaskSnapshot {
    assert(["alice", "bob"].includes(own.ownerId)); assert.equal(own.agentId, `${own.ownerId}-agent`); assert.equal(own.conversationId, `${own.ownerId}-chat`);
    return {
      agent: { id: own.agentId, ownerId: own.ownerId, kind: "agent", name: "Test", avatar: "", bio: "", online: true },
      conversation: { id: own.conversationId, kind: "direct", name: "Chat", memberIds: [own.ownerId, own.agentId], createdAt: new Date().toISOString() },
      source: { id: own.runId, conversationId: own.conversationId, senderId: own.ownerId, text: "Existing owner work", createdAt: new Date().toISOString(), reactions: {} },
      principals: [], messages: [], identity: { mainPrompt: "", soul: "", memory: "", revision: 1, memoryUpdatedAt: null, updatedAt: new Date().toISOString() },
    };
  }
  async function open() {
    platform = (await createAgentPlatform({ env, provider }))!;
    for (const owner of ["alice", "bob"]) await platform.billing.grant(owner, "pro", new Date(Date.now() + 86400000).toISOString(), "integration fixture");
    platform.attach({ snapshot, resolveAttachment: async () => { throw new Error("No attachment authorized"); }, deliver: async task => { delivered.set(task.id, task); } });
  }
  await open();

  await t.test("only the trusted flag enables start; OAuth, browser actions, external writes and cancellations stay unavailable", async () => {
    const ordinary = platform!.definitions(true).map(tool => tool.function.name);
    const allowed = platform!.definitions(true, true).map(tool => tool.function.name);
    assert(!ordinary.includes("start_background_task"));
    assert.deepEqual(allowed.filter(name => !ordinary.includes(name)), ["start_background_task"]);
    assert(platform!.definitions().some(tool => tool.function.name === "google_mail_prepare"));
    assert(platform!.definitions().some(tool => tool.function.name === "browser_open"));
    const restricted = { ...scope(), readOnly: true };
    await assert.rejects(platform!.execute("start_background_task", { instruction: "Research", allowBackgroundStart: true, taskDedupeKey: "model-injected" }, restricted), { code: "TOOL_UNAVAILABLE" });
    for (const name of ["google_mail_prepare", "google_calendar_prepare", "google_request_authorization", "browser_open", "browser_click", "browser_fill", "parse_document", "cancel_background_task"])
      await assert.rejects(platform!.execute(name, {}, { ...restricted, allowBackgroundStart: true }), { code: "TOOL_UNAVAILABLE" });
    const read = await platform!.execute("google_mail_search", {}, { ...restricted, allowBackgroundStart: true });
    assert.equal(read.code, "GOOGLE_NOT_CONNECTED"); assert(!read.authorizationRequest);
    assert.equal((await platform!.pool.query("SELECT count(*)::int AS n FROM mewa_google_authorization_requests")).rows[0].n, 0);
  });

  await t.test("a reaction to an already-started assistant turn reuses its foreground task", async () => {
    const messageId = randomUUID();
    const first = await platform!.execute("start_background_task", { instruction: "Research the agreed topic" }, scope("alice", messageId));
    const repeated = await platform!.execute("start_background_task", { instruction: "Research the agreed topic" }, {
      ...scope(), readOnly: true, allowBackgroundStart: true, taskDedupeKey: `chat:${messageId}`,
    });
    assert.equal((first.task as AgentTask).id, (repeated.task as AgentTask).id);
  });

  let reactionTaskId = "";
  const reactedMessageId = randomUUID();
  await t.test("concurrent retries and remove/re-add reaction runs reuse one stable task, isolated by owner", async () => {
    const attempts = await Promise.all(Array.from({ length: 8 }, () => platform!.execute("start_background_task", { instruction: "Continue existing agreed public research" }, {
      ...scope(), readOnly: true, allowBackgroundStart: true, taskDedupeKey: `chat:${reactedMessageId}`,
    })));
    const ids = attempts.map(result => (result.task as AgentTask).id);
    assert.equal(new Set(ids).size, 1); reactionTaskId = ids[0];
    const other = await platform!.execute("start_background_task", { instruction: "Bob's independent work" }, {
      ...scope("bob"), readOnly: true, allowBackgroundStart: true, taskDedupeKey: `chat:${reactedMessageId}`,
    });
    assert.notEqual((other.task as AgentTask).id, reactionTaskId);
    assert.equal((await platform!.tasks.list("alice", "alice-agent")).length, 2);
    assert.equal((await platform!.tasks.list("bob", "bob-agent")).length, 1);
    await assert.rejects(platform!.execute("get_background_task", { taskId: reactionTaskId }, { ...scope("bob"), readOnly: true }), { code: "TASK_NOT_FOUND" });
  });

  await t.test("restart preserves the agreed-task identity and restricted workers execute each task once", async () => {
    await platform!.close(); platform = undefined; await open();
    const replay = await platform!.execute("start_background_task", { instruction: "Continue existing agreed public research" }, {
      ...scope(), readOnly: true, allowBackgroundStart: true, taskDedupeKey: `chat:${reactedMessageId}`,
    });
    assert.equal((replay.task as AgentTask).id, reactionTaskId);
    await platform!.startWorkers();
    for (let i = 0; i < 150 && delivered.size < 3; i++) await pause(100);
    assert.equal(delivered.size, 3); assert.equal(generated, 3);
    assert.equal(delivered.get(reactionTaskId)?.owner_id, "alice"); assert.equal(delivered.get(reactionTaskId)?.conversation_id, "alice-chat");
    const workerTools = new Set(["display_expression", "calculate", "get_current_time", "web_search", "web_fetch", "delegate_tasks", "read_task_context", "read_background_result"]);
    for (const request of requests) assert(request.tools?.every(tool => workerTools.has(tool.function.name)));
    await platform!.pool.query("UPDATE mewa_agent_tasks SET delivered=false WHERE id=$1", [reactionTaskId]);
    await platform!.close(); platform = undefined; await open(); await platform!.startWorkers(); await pause(1200);
    assert.equal(delivered.size, 3); assert.equal(generated, 3);
    assert.equal((await platform!.pool.query("SELECT count(*)::int AS n FROM mewa_agent_tasks")).rows[0].n, 3);
  });
});

test("authenticated owner reaction starts agreed work, acknowledges it, and delivers once after repeat reactions and restart", { skip: !url, timeout: 45000 }, async t => {
  const admin = new Pool({ connectionString: url });
  const schema = `reactapp_${randomUUID().replaceAll("-", "")}`;
  const connection = new URL(url!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const env = { MEWA_DATABASE_URL: connection.href, MEWA_CREDENTIAL_KEY: randomBytes(32).toString("base64"), MEWA_TASK_QUEUE_SCHEMA: `${schema}_jobs` };
  const folder = mkdtempSync(join(tmpdir(), "mewa-reaction-platform-")), dataFile = join(folder, "db.json");
  let app: ReturnType<typeof createMewaServer> | undefined, platform: AgentPlatform | undefined, base = "", code = "";
  let workerCalls = 0, reactionCalls = 0;
  const queuedTaskIds: string[] = [], gatewayFailures: string[] = [];
  const gateway = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: { role: string; content: string }[]; tools: { function: { name: string } }[] };
      const system = body.messages.filter(item => item.role === "system").map(item => item.content).join("\n");
      const wake = body.messages.some(item => item.role === "user" && item.content.startsWith("唤醒事件数据") && item.content.includes('"kind":"reaction"'));
      let message: Record<string, unknown>;
      if (system.includes("你正在独立执行一项权限受限的后台任务")) {
        workerCalls++;
        assert(!body.tools.some(item => /google_|browser_|start_background_task/.test(item.function.name)));
        message = { content: "背景调研完成：这是约定的公开资料结果。" };
      } else if (wake) {
        const completedTool = [...body.messages].reverse().find(item => item.role === "tool" && item.content.includes('"task"'));
        if (completedTool) {
          const result = JSON.parse(completedTool.content) as { task: { id: string; status: string } };
          assert(result.task.id); assert(["queued", "running", "completed"].includes(result.task.status)); queuedTaskIds.push(result.task.id);
          message = { content: "好的，已放到后台整理，完成后会发给你。" };
        } else {
          reactionCalls++;
          const tools = body.tools.map(item => item.function.name);
          assert(tools.includes("start_background_task"));
          assert(!tools.some(name => ["google_mail_prepare", "google_calendar_prepare", "google_request_authorization", "browser_open"].includes(name)));
          message = { content: null, tool_calls: [{ id: randomUUID(), type: "function", function: { name: "start_background_task", arguments: JSON.stringify({ instruction: "整理主人刚才委托的公开资料调研结果，并在完成后回到私聊。" }) } }] };
        }
      } else if (body.messages.some(item => item.role === 'user' && item.content.startsWith('唤醒事件数据') && item.content.includes('"kind":"task_completed"'))) {
        message = { content: '背景调研完成：这是约定的公开资料结果。' };
      } else message = { content: "我可以把这份公开资料放到后台整理，完成后发给你。" };
      res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? "tool_calls" : "stop", message }] }));
    } catch (error) { gatewayFailures.push(String(error)); res.statusCode = 500; res.end("fixture assertion failed"); }
  });
  t.after(async () => {
    if (app) await app.close(); else await platform?.close();
    gateway.closeAllConnections(); if (gateway.listening) await new Promise<void>(resolve => gateway.close(() => resolve()));
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema}_jobs CASCADE`); await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await admin.end(); rmSync(folder, { recursive: true, force: true }); }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address(); assert(address && typeof address !== "string");
  const provider = { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "test-only", model: "reaction-app-test" };
  const auth = { secret: "test-only-reaction-stable-auth-secret", sendCode: async (_email: string, value: string) => { code = value; } };
  async function open() {
    platform = (await createAgentPlatform({ env, provider }))!; app = createMewaServer({ dataFile, provider, auth, platform });
    await new Promise<void>(resolve => app!.httpServer.listen(0, "127.0.0.1", resolve));
    const listening = app.httpServer.address(); assert(listening && typeof listening !== "string"); base = `http://127.0.0.1:${listening.port}`;
  }
  await open();
  const api = async (path: string, body?: unknown, cookie = "") => {
    const response = await fetch(`${base}/api${path}`, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", Cookie: cookie }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() as Record<string, any>, headers: response.headers };
  };
  const challenge = await api("/auth/code", { email: "reaction-owner@example.test" });
  const verified = await api("/auth/verify", { challengeId: challenge.data.challengeId, code });
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0];
  assert.equal((await api("/auth/onboard", { name: "Owner", avatar: "/avatars/onboard-1.svg", agent: { name: "Test", avatar: "/avatars/corn.png" } }, cookie)).status, 200);
  const bootstrap = (await api("/bootstrap", undefined, cookie)).data;
  const agent = bootstrap.principals.find((person: { kind: string }) => person.kind === "agent");
  const owner = bootstrap.principals.find((person: { kind: string }) => person.kind === "human");
  await platform!.billing.grant(owner.id, "pro", new Date(Date.now() + 86400000).toISOString(), "integration fixture");
  const chat = bootstrap.conversations.find((item: { kind: string; memberIds: string[] }) => item.kind === "direct" && item.memberIds.includes(agent.id));
  const request = await api("/messages", { conversationId: chat.id, text: "帮我调研这份公开资料，可以后台整理后把结果发给我。" }, cookie);
  assert.equal(request.status, 201);
  async function waitFor(condition: () => boolean, label: string) {
    for (let i = 0; i < 150; i++) { if (condition()) return; if (gatewayFailures.length) break; await pause(100); }
    assert.fail(`${label}: ${gatewayFailures.join("; ")}`);
  }
  await waitFor(() => !!app!.snapshot(owner.id).messages.find(item => item.replyToId === request.data.id && item.senderId === agent.id), "foreground proposal missing");
  const proposal = app!.snapshot(owner.id).messages.find(item => item.replyToId === request.data.id && item.senderId === agent.id)!;
  assert.equal((await platform!.tasks.list(owner.id, agent.id)).length, 0);
  const react = () => api("/reactions", { messageId: proposal.id, emoji: "👌" }, cookie);
  assert.equal((await react()).status, 200);
  await waitFor(() => queuedTaskIds.length === 1 && app!.snapshot(owner.id).messages.some(item => item.replyToId === proposal.id && item.text === "好的，已放到后台整理，完成后会发给你。"), "reaction task or text acknowledgement missing");
  assert.equal((await platform!.tasks.list(owner.id, agent.id)).length, 1); assert.equal(workerCalls, 0);
  assert.equal((await react()).status, 200); // Remove the reaction.
  assert.equal((await react()).status, 200); // Re-add it: a new wake ID, the same discussed work.
  await waitFor(() => queuedTaskIds.length === 2, "repeat reaction was not evaluated");
  assert.equal(reactionCalls, 2); assert.equal(new Set(queuedTaskIds).size, 1); assert.equal((await platform!.tasks.list(owner.id, agent.id)).length, 1);
  await platform!.startWorkers();
  const resultId = `background-${queuedTaskIds[0]}`;
  await waitFor(() => app!.snapshot(owner.id).messages.some(item => item.id === resultId), "background result missing");
  assert.equal(workerCalls, 1); assert.equal(app!.snapshot(owner.id).messages.filter(item => item.id === resultId).length, 1);
  assert.equal(app!.snapshot(owner.id).messages.find(item => item.id === resultId)!.text, '背景调研完成：这是约定的公开资料结果。');
  await platform!.pool.query("UPDATE mewa_agent_tasks SET delivered=false WHERE id=$1", [queuedTaskIds[0]]);
  await app!.close(); app = undefined; platform = undefined; await open(); await platform!.startWorkers(); await pause(1200);
  assert.equal(app!.snapshot(owner.id).messages.filter(item => item.id === resultId).length, 1); assert.equal(workerCalls, 1);
  assert.equal((await platform!.tasks.list(owner.id, agent.id)).length, 1); assert.deepEqual(gatewayFailures, []);
});
