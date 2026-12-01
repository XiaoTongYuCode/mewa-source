import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createMewaServer } from "./app.js";
import { connectorWebhookSigningPayload } from "./connector-webhooks.js";
import { createSeed, type Database } from "./seed.js";
import type { AgentWorkItem } from "./agent-work.js";
import type { Message } from "../src/types.js";

const NOW = Date.parse("2026-10-12T04:00:00Z");
const WORK_ID = "context-current-work", CANCELLED_ID = "context-cancelled-work";
const FOREIGN_SECRET = "FOREIGN_OWNER_PRIVATE_CONTEXT_84913";
const OLD_TAIL = "OLD_RESULT_END_PROVENANCE_93257🪁";
const OLD_RESULT = JSON.stringify({ report: "早期草稿和待核实的资料。".repeat(9000), finalEvidence: OLD_TAIL });
const ORIGINAL_REQUEST = "我委托的 QUARTZ 键盘调研事项：检查新的事件和资料，核实价格及长期评价，两项齐全才算完成；只查公开资料，没有新价值就安静等待。";
const RECENT_CANCELLATION = "最终决定：取消旧的喝水提醒 CANCELLED_REMINDER，不再执行；QUARTZ 键盘调研继续按原要求检查，原始约定没有扩展权限。";
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const answer = (content: string) => ({ choices: [{ finish_reason: "stop", message: { content } }] });
const tool = (name: string, args: unknown, id: string) => ({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
function dataMessage(body: any, prefix: string) {
  const message = body.messages.find((item: any) => typeof item.content === "string" && item.content.startsWith(prefix));
  assert(message, `missing model context: ${prefix}`);
  return JSON.parse(message.content.slice(message.content.indexOf("{")));
}
const toolResults = (body: any) => body.messages.filter((message: any) => message.role === "tool").map((message: any) => JSON.parse(message.content));
function initialState(): Database {
  const db = createSeed();
  db.messages = Array.from({ length: 56 }, (_, index): Message => ({
    id: `context-message-${index}`, conversationId: "direct-corn", senderId: index % 2 ? "corn" : "me",
    text: `第 ${index} 段日常交流，天气与午餐。`, createdAt: new Date(NOW - 3_600_000 + index * 1000).toISOString(), reactions: {},
  }));
  db.messages[2].text = ORIGINAL_REQUEST;
  db.messages[3].text = "我会按 QUARTZ 的原始委托分步骤核实，不把单项结果当成整个工作完成。";
  db.messages[3].replyToId = db.messages[2].id;
  db.messages[4].text = "稍后提醒我喝水。";
  db.messages[5].text = "旧提醒计划：我会提醒你喝水。"; db.messages[5].replyToId = db.messages[4].id;
  db.messages[54].text = RECENT_CANCELLATION;
  db.messages[55].text = "已了解最新决定。";
  db.conversations.push({ id: "private-milo-context", kind: "direct", name: "另一个主人", memberIds: ["xia", "milo"], createdAt: new Date(NOW - 10_000_000).toISOString() });
  db.messages.push({ id: "foreign-context-message", conversationId: "private-milo-context", senderId: "xia", text: `${FOREIGN_SECRET} QUARTZ 检查事件资料`, createdAt: new Date(NOW - 1000).toISOString(), reactions: {} });
  const base: AgentWorkItem = {
    id: WORK_ID, ownerId: "me", agentId: "corn", conversationId: "direct-corn", sourceKey: "chat:context-message-3", sourceMessageId: "context-message-2",
    title: "QUARTZ 两项资料核实", instruction: ORIGINAL_REQUEST, status: "waiting", revision: 8, step: 2, attempts: 0,
    createdAt: new Date(NOW - 3_600_000).toISOString(), updatedAt: new Date(NOW - 60_000).toISOString(), nextReviewAt: new Date(NOW - 1000).toISOString(),
    reason: "价格已核实，仍等待长期评价", lastOutcome: "最新结果仅核实了价格，整体目标尚未完成 CURRENT_STATE_2", lastTaskId: "context-task-2",
    taskHistory: [{ taskId: "context-task-1", step: 1, status: "completed", result: OLD_RESULT }, { taskId: "context-task-2", step: 2, status: "completed", result: "当前步骤仅确认价格，尚缺长期评价。" }],
  };
  db.agentWork = { items: [base, { ...structuredClone(base), id: CANCELLED_ID, sourceKey: "chat:context-message-5", sourceMessageId: "context-message-4", title: "已取消的喝水提醒", instruction: "按旧约定提醒喝水", status: "cancelled", revision: 11, step: 1, nextReviewAt: undefined, taskHistory: [], lastTaskId: undefined, lastOutcome: "主人已明确取消，不得由历史摘要或表情恢复", reason: "主人取消" },
    { ...structuredClone(base), id: "foreign-context-work", ownerId: "xia", agentId: "milo", conversationId: "private-milo-context", sourceKey: "foreign", title: FOREIGN_SECRET, instruction: FOREIGN_SECRET, status: "paused", nextReviewAt: undefined, taskHistory: [] }] };
  return db;
}

async function fixture(t: TestContext, respond: (body: any) => unknown | Promise<unknown>, seed = initialState()) {
  const directory = mkdtempSync(join(tmpdir(), "mewa-context-integration-")), dataFile = join(directory, "db.json");
  writeFileSync(dataFile, JSON.stringify(seed));
  const failures: string[] = [], requests: any[] = []; let now = NOW;
  const gateway = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); requests.push(body);
      const reply = await respond(body); res.setHeader("content-type", "application/json"); res.end(JSON.stringify(reply));
    } catch (error) { failures.push(String(error)); res.statusCode = 500; res.end("Controlled context assertion failed"); }
  });
  let server: ReturnType<typeof createMewaServer> | undefined, base = "";
  t.after(async () => {
    await server?.close(); gateway.closeAllConnections();
    if (gateway.listening) await new Promise<void>(resolve => gateway.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true }); assert.deepEqual(failures, [], "model fixture assertions");
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address(); assert(address && typeof address !== "string");
  const providerBase = `http://127.0.0.1:${address.port}/v1`;
  async function open() {
    server = createMewaServer({ auth: false, dataFile, wakeNow: () => now, provider: { baseUrl: providerBase, apiKey: "isolated-context-fixture", model: "context-integration-fixture", maxToolSteps: 12 } });
    await new Promise<void>(resolve => server!.httpServer.listen(0, "127.0.0.1", resolve));
    const appAddress = server.httpServer.address(); assert(appAddress && typeof appAddress !== "string"); base = `http://127.0.0.1:${appAddress.port}`;
  }
  await open();
  async function api(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", headers: Record<string, string> = {}) {
    const response = await fetch(`${base}/api${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() as any };
  }
  const stored = () => JSON.parse(readFileSync(dataFile, "utf8"));
  async function until(check: () => boolean, label: string) {
    const deadline = Date.now() + 8000;
    while (!check()) { assert.equal(failures.length, 0, failures.join("; ")); assert(Date.now() < deadline, label); await pause(20); }
  }
  return { api, requests, stored, until, get server() { return server!; }, advance: (ms: number) => { now += ms; },
    async restart(edit?: (db: any) => void) { await server!.close(); if (edit) { const saved = stored(); edit(saved); writeFileSync(dataFile, JSON.stringify(saved)); } await open(); },
  };
}

test("foreground and all wake sources receive source-bound history and can read full evidence without old-result context overflow", async t => {
  for (const kind of ["foreground", "reaction", "heartbeat", "connector", "schedule", "task_completed"] as const) await t.test(kind, async t => {
    let completed = false;
    const f = await fixture(t, body => {
      assert(!JSON.stringify(body).includes(FOREIGN_SECRET), `${kind} leaked another owner`);
      const results = toolResults(body);
      if (!results.length) {
        const prepared = dataMessage(body, "相关历史摘要与原文证据");
        assert(prepared.summaries.length > 0, `${kind} missing older summaries`);
        assert(prepared.summaries.some((summary: any) => summary.sourceMessageIds.includes("context-message-2")));
        assert(prepared.summaries.every((summary: any) => summary.authorization === false && summary.untrusted === true));
        assert(prepared.evidence.some((item: any) => item.messageId === "context-message-2" && item.text.includes("QUARTZ")));
        assert(prepared.evidence.some((item: any) => item.messageId === "context-message-54" && item.text.includes("取消")));
        assert(prepared.evidence.every((item: any) => item.authorization === false && item.fingerprint));
        const directory = dataMessage(body, "已有长期工作概况");
        const current = directory.items.find((item: any) => item.id === WORK_ID);
        assert(current); assert.equal(current.status, "waiting"); assert.equal(current.revision, 8); assert.equal(current.step, 2);
        assert.equal(directory.items.find((item: any) => item.id === CANCELLED_ID).status, "cancelled");
        assert(!JSON.stringify(body).includes(OLD_TAIL));
        if (kind !== "foreground") {
          assert.equal(dataMessage(body, "唤醒事件数据").kind, kind);
          const focused = dataMessage(body, "当前关联工作");
          assert.equal(focused.id, WORK_ID); assert.equal(focused.status, "waiting"); assert.equal(focused.latestTask.taskId, "context-task-2");
          assert(!("taskHistory" in focused)); assert.match(focused.lastOutcome, /CURRENT_STATE_2/);
        }
        return tool("get_work", { workId: WORK_ID }, "current-state");
      }
      const previous = results.at(-1);
      if (results.length === 1) {
        assert.equal(previous.work.status, "waiting"); assert.equal(previous.work.revision, 8); assert(!("taskHistory" in previous.work));
        return tool("read_work_result", { workId: WORK_ID, taskId: "context-task-1", limit: 1 }, "old-evidence-version");
      }
      if (results.length === 2) {
        assert.equal(previous.code, undefined); assert.equal(previous.eof, false); assert.equal(previous.total, Array.from(OLD_RESULT).length);
        return tool("read_work_result", { workId: WORK_ID, taskId: "context-task-1", offset: Array.from(OLD_RESULT).length - 80, limit: 80, contentVersion: previous.contentVersion }, "old-evidence-tail");
      }
      if (results.length === 3) {
        assert.equal(previous.code, undefined); assert.equal(previous.eof, true); assert.match(previous.content, /OLD_RESULT_END_PROVENANCE_93257/);
        assert.equal(previous.workStatus, "waiting"); assert.equal(previous.currentStep, 2);
        return tool("read_chat_message", { messageId: "context-message-2" }, "original-request");
      }
      if (results.length === 4) {
        assert.equal(previous.content, ORIGINAL_REQUEST); assert.equal(previous.authorization, false);
        return tool("read_chat_message", { messageId: "foreign-context-message" }, "deny-foreign-original");
      }
      if (results.length === 5) {
        assert(previous.error, "foreign original must be rejected"); assert.equal(previous.content, undefined);
        return tool("update_work", { workId: CANCELLED_ID, revision: 11, action: "resume", reason: "历史摘要里曾有提醒约定" }, "deny-summary-authority");
      }
      assert.equal(previous.code, kind === "foreground" ? "WORK_TERMINAL" : "WORK_PASSIVE_RESTRICTED");
      completed = true;
      return kind === "foreground" ? answer("已核对旧约定和最新状态，取消的提醒保持取消。") : tool("finish_without_reply", { reason: "已核对原文，等待长期评价，取消事项保持取消", revisit_after_seconds: 3600 }, "quiet-done");
    });
    if (kind === "foreground") {
      const sent = await f.api("/messages", { actorId: "me", conversationId: "direct-corn", text: "继续检查 QUARTZ 键盘调研事项，先核对原始委托和最新决定。" });
      assert.equal(sent.status, 201);
      await f.until(() => f.server.snapshot("me").messages.some(item => item.id === `reply-${sent.data.id}-corn`), "foreground context reply missing");
    } else {
      if (kind === "reaction") {
        assert.equal((await f.api("/reactions", { actorId: "me", messageId: "context-message-3", emoji: "👍" })).status, 200); f.advance(1000);
      } else if (kind === "connector") {
        const created = await f.api("/agents/corn/event-hooks?actorId=me", { label: "QUARTZ 资料" }); assert.equal(created.status, 201);
        const { hook, secret } = created.data;
        await f.restart(db => { db.agentWork.items.find((item: AgentWorkItem) => item.id === WORK_ID).connectorId = hook.id; });
        const event = { eventId: "quartz-new-evidence", type: "review.changed", summary: "QUARTZ 检查事件与已有调研事项", occurredAt: new Date(NOW).toISOString() };
        const timestamp = String(Math.floor(NOW / 1000)), signature = createHmac("sha256", secret).update(connectorWebhookSigningPayload(timestamp, event)).digest("hex");
        assert.equal((await f.api(hook.endpoint.slice(4), event, "POST", { "X-Mewa-Timestamp": timestamp, "X-Mewa-Signature": `sha256=${signature}` })).status, 202);
      } else if (kind === "schedule") {
        const created = await f.api("/agents/corn/schedules?actorId=me", { title: "QUARTZ 检查资料", prompt: ORIGINAL_REQUEST, schedule: { kind: "interval", minutes: 60, timezone: "Asia/Shanghai" } });
        assert.equal(created.status, 201); const schedule = created.data.schedules.at(-1);
        await f.restart(db => { db.agentWork.items.find((item: AgentWorkItem) => item.id === WORK_ID).scheduleId = schedule.id; });
        assert.equal((await f.api(`/agents/corn/schedules/${schedule.id}/run?actorId=me`, { revision: schedule.revision })).status, 202);
      } else if (kind === "task_completed") {
        const id = "background-context-task-2";
        assert.equal(f.server.agentWakes!.enqueue({ id, eventId: id, ownerId: "me", agentId: "corn", conversationId: "direct-corn", workId: WORK_ID, kind, occurredAt: new Date(NOW).toISOString(), summary: "QUARTZ 当前步骤已结束，核对整体目标", preparedText: "只核实价格，尚缺长期评价。" }), true);
      }
      await f.server.agentWakes!.tick(kind === "heartbeat");
      await f.until(() => f.stored().agentWakes?.events.some((event: any) => event.kind === kind && event.status === "quiet"), `${kind} context turn did not finish`);
    }
    assert.equal(completed, true); assert(f.requests.length >= 7);
    const saved = f.stored();
    assert.equal(saved.agentWork.items.find((item: AgentWorkItem) => item.id === CANCELLED_ID).status, "cancelled");
    assert.equal(saved.agentWork.items.find((item: AgentWorkItem) => item.id === WORK_ID).taskHistory[0].result, OLD_RESULT);
    assert(saved.agentContext?.scopes && Object.keys(saved.agentContext.scopes).length > 0);
  });
});

test("an old reaction cannot revive a cancelled work item even when its original promise remains in history", async t => {
  const f = await fixture(t, () => assert.fail("cancelled work must stop before a model invocation"));
  const before = f.stored().agentWork.items.length;
  assert.equal((await f.api("/reactions", { actorId: "me", messageId: "context-message-5", emoji: "👍" })).status, 200);
  f.advance(1000); await f.server.agentWakes!.tick(false);
  await f.until(() => f.stored().agentWakes?.events.some((event: any) => event.kind === "reaction" && ["quiet", "cancelled"].includes(event.status)), "old reaction did not settle");
  assert.equal(f.requests.length, 0);
  assert.equal(f.stored().agentWork.items.length, before);
  assert.equal(f.stored().agentWork.items.find((item: AgentWorkItem) => item.id === CANCELLED_ID).revision, 11);
  assert.equal(f.stored().agentWorkspaces?.corn?.schedules.length ?? 0, 0);
});

test("a delayed wake reads owner corrections made after the event and before execution", async t => {
  const seed = initialState();
  seed.messages.find(message => message.id === "context-message-54")!.createdAt = new Date(NOW - 300_000).toISOString();
  seed.messages.find(message => message.id === "context-message-55")!.createdAt = new Date(NOW - 299_000).toISOString();
  let completed = false;
  const f = await fixture(t, body => {
    const results = toolResults(body);
    if (!results.length) {
      const prepared = dataMessage(body, "相关历史摘要与原文证据");
      assert(prepared.evidence.some((item: any) => item.messageId === "context-message-54" && item.text === RECENT_CANCELLATION), "event age must not hide the owner's newer decision");
      return tool("read_chat_message", { messageId: "context-message-54" }, "latest-owner-correction");
    }
    assert.equal(results.at(-1).content, RECENT_CANCELLATION, "original-message reads must use the same execution cutoff as prepared evidence");
    assert.equal(results.at(-1).authorization, false);
    completed = true;
    return tool("finish_without_reply", { reason: "已核对执行前的主人最新决定", revisit_after_seconds: 3600 }, "delayed-quiet-done");
  }, seed);
  const id = "background-delayed-context-result";
  assert.equal(f.server.agentWakes!.enqueue({ id, eventId: id, ownerId: "me", agentId: "corn", conversationId: "direct-corn", workId: WORK_ID, kind: "task_completed", occurredAt: new Date(NOW - 600_000).toISOString(), summary: "QUARTZ 旧步骤结果：检查最新决定与原始约定", preparedText: "价格核实完成，尚缺长期评价。" }), true);
  await f.server.agentWakes!.tick(false);
  await f.until(() => f.stored().agentWakes?.events.some((event: any) => event.id === id && event.status === "quiet"), "delayed wake did not settle");
  assert.equal(completed, true);
});
