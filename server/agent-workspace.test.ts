import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSeed } from "./seed.js";
import { createAgentWorkspaceService, nextScheduleTime, validateScheduleInput } from "./agent-workspace.js";
import { buildCompletionMessages } from "./provider.js";
import { createMewaServer } from "./app.js";
import type { AgentWorkspace } from "../src/agent-details-types.js";
import type { Message } from "../src/types.js";
import { AGENT_PHILOSOPHY } from "./agent-identity.js";

async function fixture(t: TestContext, dispatchSchedule?: Parameters<typeof createAgentWorkspaceService>[0]["dispatchSchedule"]) {
  const db = createSeed();
  let clock = Date.parse("2026-10-10T01:00:00Z");
  let calls = 0;
  const executed: { conversationId: string; source: Message }[] = [];
  let gate: Promise<void> | undefined;
  let revision = 0;
  let committed = structuredClone(db);
  let failCommit = false;
  const app = express(); app.use(express.json());
  const agent = db.principals.find(p => p.id === "corn")!;
  const chat = db.conversations.find(c => c.id === "direct-corn")!;
  const source: Message = { id: "source", conversationId: chat.id, senderId: "me", text: "记住我喜欢简洁的回答。", createdAt: new Date(clock).toISOString(), reactions: {} };
  db.messages.push(source); committed = structuredClone(db);
  const service = createAgentWorkspaceService({
    dispatchSchedule,
    db, now: () => clock, commit: () => {
      if (failCommit) { failCommit = false; Object.assign(db, structuredClone(committed)); throw new Error("synthetic disk failure"); }
      revision++; committed = structuredClone(db);
    },
    actor: req => db.principals.find(p => p.id === (req.body?.actorId ?? req.query.actorId ?? "me"))!,
    execute: async (_agent, chat, source, signal) => { calls++; executed.push({ conversationId: chat.id, source: structuredClone(source) }); await gate; signal.throwIfAborted(); return { text: "定时任务的真实结果", failed: false }; },
    deliver: (agent, chat, id, text) => { if (!db.messages.some(m => m.id === id)) db.messages.push({ id, text, senderId: agent.id, conversationId: chat.id, createdAt: new Date(clock).toISOString(), reactions: {} }); },
    capacity: () => true,
  });
  service.register(app);
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.status ?? 500).json({ error: err.message, code: err.code }));
  const server = createServer(app); await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const addr = server.address(); assert(addr && typeof addr !== "string");
  t.after(async () => { service.close(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); });
  const api = async (path = "/workspace", body?: unknown, method = body ? "POST" : "GET") => {
    const response = await fetch(`http://127.0.0.1:${addr.port}/api/agents/corn${path}`, { method, headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() as AgentWorkspace & { code?: string } };
  };
  return { db, agent, chat, source, api, service, executed, clock: () => clock, advance: (ms: number) => { clock += ms; }, calls: () => calls, setGate: (promise: Promise<void>) => { gate = promise; }, revision: () => revision, failNextCommit: () => { failCommit = true; } };
}
const input = { title: "每日一句", prompt: "提醒我出门散步。", schedule: { kind: "daily" as const, time: "09:30", timezone: "Asia/Shanghai" } };
function ownerGroup(f: Awaited<ReturnType<typeof fixture>>, id = "owner-group") {
  const chat = { ...f.chat, id, kind: "group" as const, memberIds: [f.agent.ownerId!, f.agent.id, "xia"] };
  const source: Message = { ...f.source, id: `${id}-request`, conversationId: chat.id, text: "请在这个群里定时提醒我们出门散步。" };
  f.db.conversations.push(chat); f.db.messages.push(source);
  return { chat, source };
}

test("workspace defaults are persisted and all three documents reach the owner's model context", async t => {
  const f = await fixture(t);
  const first = await f.api();
  const identity = first.data.identity;
  assert.equal(first.status, 200);
  assert(f.revision() > 0);
  assert(identity.mainPrompt.startsWith("# IDENTITY.md"));
  assert(identity.soul.includes(AGENT_PHILOSOPHY));
  assert(identity.memory.startsWith("# MEMORY.md"));
  const workspace = f.service.tools(f.agent, f.chat, f.source, "defaults-run", () => true)!;
  const system = buildCompletionMessages({ agent: f.agent, conversation: f.chat, source: f.source, principals: f.db.principals, messages: [f.source], workspace })[0].content;
  for (const content of [identity.mainPrompt, identity.soul, identity.memory]) assert(system.includes(JSON.stringify(content)));
  assert(system.includes("隐私和工具权限规则始终优先"));
  assert(system.includes(AGENT_PHILOSOPHY));
});

test("workspace owner-only access, revision conflict, identity persist and bounded credential-free memory", async t => {
  const f = await fixture(t);
  assert.equal((await f.api("/workspace?actorId=xia")).status, 403);
  const first = await f.api(); assert.equal(first.status, 200);
  const saved = await f.api("/identity", { revision: first.data.identity.revision, mainPrompt: "私有主提示", soul: "私有人格", memory: "喜欢短句" }, "PATCH");
  assert.equal(saved.status, 200); assert.equal(saved.data.identity.revision, 2);
  assert.equal((await f.api("/identity", { revision: 1, memory: "stale" }, "PATCH")).status, 409);
  assert.equal((await f.api("/identity", { revision: 2, memory: "password: abc123" }, "PATCH")).status, 400);
  assert.equal((await f.api()).data.identity.memory, "喜欢短句");
  const hooks = f.service.tools(f.agent, f.chat, f.source, "run-1", () => true)!;
  const result = await hooks.execute("update_memory", { revision: 2, content: "喜欢短句，不喝咖啡" }, "tool-1");
  assert.equal(result.saved, true);
  const recovered = f.service.tools(f.agent, f.chat, f.source, "run-1", () => true)!;
  const repeated = await recovered.execute("update_memory", { revision: 2, content: "should not replace" }, "new-tool-id-after-restart");
  assert.deepEqual(repeated, result);
  assert.equal((await f.api()).data.identity.memory, "喜欢短句，不喝咖啡");
  assert.match(String((await f.service.tools(f.agent, f.chat, f.source, "another-run", () => true)!.execute("update_memory", { revision: 3, content: "验证码为123456" }, "tool-2")).error), /验证码/);
});

test("private memory and prompt never enter visitor or group model context", async t => {
  const f = await fixture(t);
  await f.api("/identity", { revision: 1, mainPrompt: "OWNER_PROMPT", soul: "OWNER_SOUL", memory: "OWNER_MEMORY" }, "PATCH");
  const hooks = f.service.tools(f.agent, f.chat, f.source, "run", () => true)!;
  const context = { agent: f.agent, conversation: f.chat, source: f.source, principals: f.db.principals, messages: [f.source], workspace: hooks };
  const owner = JSON.stringify(buildCompletionMessages(context));
  assert(owner.includes("OWNER_MEMORY")); assert(owner.includes("OWNER_PROMPT")); assert(owner.includes("OWNER_SOUL"));
  const other = { ...f.source, senderId: "xia" };
  const guestChat = { ...f.chat, memberIds: ["xia", "corn"] };
  assert.equal(f.service.tools(f.agent, guestChat, other, "guest", () => true), undefined);
  assert(!JSON.stringify(buildCompletionMessages({ ...context, conversation: guestChat, source: other })).includes("OWNER_"));
  const group = { ...f.chat, kind: "group" as const, memberIds: ["me", "xia", "corn"] };
  assert(!JSON.stringify(buildCompletionMessages({ ...context, conversation: group })).includes("OWNER_"));
  f.service.recordRun(f.agent, guestChat, other, "guest-run", "completed");
  assert(!(await f.api()).data.activities.some(a => a.id === "guest-run"));
});

test("a requested reminder activates without approval, fires at its due time and survives a tool replay", async t => {
  const f = await fixture(t);
  const hooks = f.service.tools(f.agent, f.chat, f.source, "run", () => true)!;
  const runAt = new Date(f.clock() + 5 * 60_000).toISOString();
  const created = await hooks.execute("create_schedule", { ...input, schedule: { kind: "once", runAt, timezone: "Asia/Shanghai" } }, "create");
  assert.equal(created.created, true); assert.equal(created.requiresApproval, false); assert.equal(created.status, "active");
  assert.equal(created.nextRunAt, runAt);
  assert.equal((await f.api()).data.schedules.length, 1);
  assert.equal(f.service.workspace(f.agent).approvals.length, 0);
  f.advance(5 * 60_000 - 1); await f.service.tick(); assert.equal(f.calls(), 0);
  f.advance(1); await f.service.tick(); await new Promise<void>(done => setImmediate(done));
  assert.equal(f.calls(), 1);
  assert.equal(f.db.messages.filter(message => message.text === "定时任务的真实结果").length, 1);
  const recovered = f.service.tools(f.agent, f.chat, f.source, "run", () => true)!;
  const replay = await recovered.execute("create_schedule", input, "new-provider-id");
  assert.equal(replay.scheduleId, created.scheduleId);
  assert.equal(replay.requiresApproval, false);
  assert.equal((await f.api()).data.approvals.length, 0);
  assert.equal((await f.api()).data.schedules.length, 1);
  await f.service.tick(); assert.equal(f.calls(), 1);
});

test("an owner group reminder executes and delivers in its original conversation with real request provenance", async t => {
  const f = await fixture(t), group = ownerGroup(f);
  const hooks = f.service.tools(f.agent, group.chat, group.source, "group-owner", () => true)!;
  assert(hooks.definitions.some(tool => tool.function.name === "create_schedule"));
  const guest = { ...group.source, id: "guest-request", senderId: "xia" };
  assert.equal(f.service.tools(f.agent, group.chat, guest, "group-guest", () => true), undefined);
  const created = await hooks.execute("create_schedule", { ...input, schedule: { kind: "interval", minutes: 1, timezone: "Asia/Shanghai" } }, "create");
  assert.equal(created.created, true);
  f.advance(60_001); await f.service.tick(); await new Promise<void>(done => setImmediate(done));
  assert.equal(f.calls(), 1); assert.equal(f.executed[0].conversationId, group.chat.id);
  assert.equal(f.executed[0].source.replyToId, group.source.id);
  assert.equal(f.executed[0].source.senderId, f.agent.ownerId);
  assert.equal(f.executed[0].source.timeZone, "Asia/Shanghai");
  const delivered = f.db.messages.filter(message => message.text === "定时任务的真实结果");
  assert.equal(delivered.length, 1); assert.equal(delivered[0].conversationId, group.chat.id);
  assert.equal(f.service.workspace(f.agent).schedules[0].sourceMessageId, group.source.id);
  assert(f.service.workspace(f.agent).activities.some(item => item.runId === delivered[0].id && item.conversationId === group.chat.id && item.status === "completed"));
});

test("group schedule claims redispatch and settle in the original group after service recovery", async t => {
  const dispatched: { conversationId: string; requestId?: string; sourceId: string; timezone?: string; runId: string }[] = [];
  const f = await fixture(t, (_agent, chat, source, runId) => dispatched.push({ conversationId: chat.id, requestId: source.replyToId, sourceId: source.id, timezone: source.timeZone, runId }));
  const group = ownerGroup(f);
  await f.service.tools(f.agent, group.chat, group.source, "group-owner", () => true)!.execute("create_schedule", { ...input, schedule: { kind: "once", runAt: new Date(f.clock() + 60_000).toISOString(), timezone: "Asia/Shanghai" } }, "create");
  f.advance(60_001); await f.service.tick();
  const schedule = f.service.workspace(f.agent).schedules[0], runId = f.service.workspace(f.agent).claims[schedule.id].runId;
  f.db.agentWorkspaces![f.agent.id] = JSON.parse(JSON.stringify(f.service.workspace(f.agent)));
  f.service.start(); await f.service.tick();
  assert.equal(dispatched.length, 3);
  for (const entry of dispatched) assert.deepEqual(entry, { conversationId: group.chat.id, requestId: group.source.id, sourceId: `${runId}-source`, timezone: "Asia/Shanghai", runId });
  assert.equal(f.calls(), 0);
  f.service.finishScheduledRun(runId, false);
  const finished = f.service.workspace(f.agent);
  assert.equal(finished.schedules[0].status, "completed"); assert.equal(finished.claims[schedule.id], undefined);
  assert.equal(finished.activities.find(item => item.id === runId)?.conversationId, group.chat.id);
});

test("group schedules never dispatch or create a direct chat after their original authority is revoked", async t => {
  for (const revoked of ["owner-left", "agent-left", "request-deleted", "request-removed", "conversation-removed", "request-reattributed"] as const) await t.test(revoked, async t => {
    let dispatches = 0;
    const f = await fixture(t, () => { dispatches++; }), group = ownerGroup(f);
    await f.service.tools(f.agent, group.chat, group.source, "group-owner", () => true)!.execute("create_schedule", { ...input, schedule: { kind: "interval", minutes: 1, timezone: "Asia/Shanghai" } }, "create");
    f.db.conversations = f.db.conversations.filter(chat => chat.id !== f.chat.id);
    if (revoked === "owner-left") group.chat.memberIds = group.chat.memberIds.filter(id => id !== f.agent.ownerId);
    if (revoked === "agent-left") group.chat.memberIds = group.chat.memberIds.filter(id => id !== f.agent.id);
    if (revoked === "request-deleted") group.source.deletedAt = new Date(f.clock()).toISOString();
    if (revoked === "request-removed") f.db.messages = f.db.messages.filter(message => message.id !== group.source.id);
    if (revoked === "conversation-removed") f.db.conversations = f.db.conversations.filter(chat => chat.id !== group.chat.id);
    if (revoked === "request-reattributed") group.source.senderId = "xia";
    const conversationIds = f.db.conversations.map(chat => chat.id);
    f.advance(60_001); await f.service.tick();
    assert.equal(dispatches, 0); assert.equal(f.calls(), 0);
    assert.deepEqual(f.db.conversations.map(chat => chat.id), conversationIds);
    const state = f.service.workspace(f.agent), schedule = state.schedules[0];
    assert.equal(schedule.status, "paused"); assert.equal(schedule.running, false);
    assert.equal(schedule.lastRunStatus, "cancelled"); assert.equal(schedule.nextRunAt, null);
    assert.deepEqual(state.claims, {});
  });
});

test("revocation during a group schedule drops late results and cancels recovered claims", async t => {
  const f = await fixture(t), group = ownerGroup(f);
  await f.service.tools(f.agent, group.chat, group.source, "group-owner", () => true)!.execute("create_schedule", { ...input, schedule: { kind: "interval", minutes: 1, timezone: "Asia/Shanghai" } }, "create");
  let release!: () => void; f.setGate(new Promise<void>(done => { release = done; }));
  f.advance(60_001); await f.service.tick();
  assert.equal(f.calls(), 1);
  // Replacement catches stale chat object references retained by a running call.
  f.db.conversations = f.db.conversations.map(chat => chat.id === group.chat.id ? { ...chat, memberIds: [f.agent.id, "xia"] } : chat);
  release(); await new Promise<void>(done => setImmediate(done));
  assert.equal(f.db.messages.filter(message => message.text === "定时任务的真实结果").length, 0);
  assert.equal(f.service.workspace(f.agent).schedules[0].status, "paused");
  assert.equal(f.service.workspace(f.agent).schedules[0].lastRunStatus, "cancelled");
  assert.deepEqual(f.service.workspace(f.agent).claims, {}); assert.equal(f.service.isBusy(), false);

  let dispatches = 0;
  const durable = await fixture(t, () => { dispatches++; }), durableGroup = ownerGroup(durable);
  await durable.service.tools(durable.agent, durableGroup.chat, durableGroup.source, "group-owner", () => true)!.execute("create_schedule", { ...input, schedule: { kind: "interval", minutes: 1, timezone: "Asia/Shanghai" } }, "create");
  durable.advance(60_001); await durable.service.tick();
  const state = durable.service.workspace(durable.agent), schedule = state.schedules[0], runId = state.claims[schedule.id].runId;
  durableGroup.source.deletedAt = new Date(durable.clock()).toISOString();
  durable.service.start(); durable.service.finishScheduledRun(runId, false); await durable.service.tick();
  assert.equal(dispatches, 1); assert.equal(schedule.status, "paused"); assert.equal(schedule.lastRunStatus, "cancelled");
  assert.deepEqual(state.claims, {});
});

test("manual reruns reject a group schedule whose original request was deleted", async t => {
  let dispatches = 0;
  const f = await fixture(t, () => { dispatches++; }), group = ownerGroup(f);
  await f.service.tools(f.agent, group.chat, group.source, "group-owner", () => true)!.execute("create_schedule", input, "create");
  const schedule = f.service.workspace(f.agent).schedules[0];
  group.source.deletedAt = new Date(f.clock()).toISOString();
  const result = await f.api(`/schedules/${schedule.id}/run`, { revision: schedule.revision });
  assert.equal(result.status, 409); assert.equal(result.data.code, "SCHEDULE_SOURCE_UNAVAILABLE");
  assert.equal(dispatches, 0); assert.equal(schedule.status, "paused"); assert.deepEqual(f.service.workspace(f.agent).claims, {});
});

test("legacy pending schedules activate once and their cached tool receipts no longer demand approval", async t => {
  const f = await fixture(t);
  const state = f.service.workspace(f.agent);
  state.approvals.push({ id: "legacy", agentId: f.agent.id, kind: "create_schedule", title: "旧定时提案", summary: "等待审批", status: "pending", createdAt: new Date(f.clock()).toISOString(), expiresAt: new Date(f.clock() + 86_400_000).toISOString(), decidedAt: null, proposal: input, runId: "legacy-run" });
  state.toolResults["legacy-run:create_schedule"] = { proposed: true, approvalId: "legacy", status: "pending" };
  f.service.start();
  assert.equal(state.schedules.length, 1);
  assert.equal(state.schedules[0].status, "active");
  assert.equal(state.approvals[0].status, "approved");
  const repeated = await f.service.tools(f.agent, f.chat, f.source, "legacy-run", () => true)!.execute("create_schedule", input, "retry");
  assert.equal(repeated.created, true);
  assert.equal(repeated.requiresApproval, false);
  assert.equal(repeated.scheduleId, state.schedules[0].id);
  assert.equal((await f.api()).data.approvals.length, 0);
  f.service.start(); assert.equal(state.schedules.length, 1);
});

test("legacy overdue, expired and rejected reminders are never revived by the policy migration", async t => {
  const f = await fixture(t);
  const state = f.service.workspace(f.agent);
  const now = f.clock();
  const proposal = { ...input, schedule: { kind: "once" as const, runAt: new Date(now - 1_000).toISOString(), timezone: "Asia/Shanghai" } };
  const approval = { id: "overdue", agentId: f.agent.id, kind: "create_schedule" as const, title: "错过的提醒", summary: "等待审批", status: "pending" as const, createdAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 86_400_000).toISOString(), decidedAt: null, proposal, runId: "overdue-run" };
  state.approvals.push(approval, { ...approval, id: "rejected", status: "rejected", proposal: input }, { ...approval, id: "expired", expiresAt: new Date(now - 1).toISOString(), proposal: input, runId: "expired-run" });
  f.service.start(); await f.service.tick();
  assert.equal(state.schedules.length, 0); assert.equal(f.calls(), 0);
  assert.equal(state.approvals[0].status, "expired");
  assert.equal(state.approvals[1].status, "rejected");
  assert.equal(state.approvals[2].status, "expired");
  assert.match(String(state.toolResults["overdue-run:create_schedule"].error), /原定时间已过/);
});

test("a failed persistence cannot leave an active schedule or a successful receipt", async t => {
  const f = await fixture(t); await f.api();
  f.failNextCommit();
  await assert.rejects(f.service.tools(f.agent, f.chat, f.source, "create-run", () => true)!.execute("create_schedule", input, "one"), /synthetic disk failure/);
  assert.equal(f.service.workspace(f.agent).schedules.length, 0);
  assert.equal(f.service.workspace(f.agent).toolResults["create-run:create_schedule"], undefined);
  assert.equal(f.service.workspace(f.agent).toolResults[`request:${f.source.id}:create_schedule`], undefined);
  const retry = await f.service.tools(f.agent, f.chat, f.source, "create-run", () => true)!.execute("create_schedule", input, "two");
  assert.equal(retry.created, true);
  assert.equal(f.service.workspace(f.agent).schedules.length, 1);
});

test("a trusted owner request adds only scheduling to read-only wake tools and is checked again at execution", async t => {
  const f = await fixture(t), wake = { ...f.source, id: "synthetic-wake", text: "检查这次互动" };
  const restricted = f.service.tools(f.agent, f.chat, wake, "wake-without-request", () => true, true)!;
  assert(!restricted.definitions.some(tool => tool.function.name === "create_schedule"));
  assert((await restricted.execute("create_schedule", input, "forbidden")).error);
  const hooks = f.service.tools(f.agent, f.chat, wake, "wake", () => true, true, false, f.source)!;
  const added = hooks.definitions.filter(tool => !restricted.definitions.some(other => other.function.name === tool.function.name)).map(tool => tool.function.name);
  assert.deepEqual(added, ["create_schedule"]); assert.equal(hooks.readOnly, true);
  for (const name of ["update_memory", "write_file", "delete_file", "update_plan", "run_code", "google_mail_prepare", "google_calendar_prepare"])
    assert((await hooks.execute(name, {}, `forbidden-${name}`)).error, name);
  const created = await hooks.execute("create_schedule", input, "schedule");
  assert.equal(created.created, true); assert.equal(created.requiresApproval, false);
  assert.equal(f.service.workspace(f.agent).schedules[0].sourceMessageId, f.source.id);
  assert.equal(f.service.workspace(f.agent).approvals.length, 0);
  f.source.deletedAt = new Date(f.clock()).toISOString();
  assert((await hooks.execute("create_schedule", input, "after-delete")).error);
  for (const invalid of [{ ...f.source, id: "invented", deletedAt: undefined }, { ...f.source, senderId: "xia", deletedAt: undefined }, { ...f.source, conversationId: "other-chat", deletedAt: undefined }]) {
    const denied = f.service.tools(f.agent, f.chat, wake, "invalid", () => true, true, false, invalid)!;
    assert(!denied.definitions.some(tool => tool.function.name === "create_schedule"));
  }
});

test("foreground and repeated wake requests reuse a persistent schedule and return its current paused or completed state", async t => {
  const f = await fixture(t), wake = { ...f.source, id: "synthetic-wake" };
  const created = await f.service.tools(f.agent, f.chat, f.source, "foreground", () => true)!.execute("create_schedule", input, "first");
  const state = f.service.workspace(f.agent), schedule = state.schedules[0];
  state.toolResults = {}; // Receipt pruning or legacy restoration cannot lose a live schedule's provenance.
  const again = await f.service.tools(f.agent, f.chat, wake, "reaction-1", () => true, true, false, f.source)!.execute("create_schedule", { ...input, title: "不得改写" }, "retry");
  assert.equal(again.scheduleId, created.scheduleId); assert.equal(again.reused, true); assert.equal(schedule.title, input.title);
  assert.equal(state.schedules.length, 1);
  await f.api(`/schedules/${schedule.id}`, { revision: schedule.revision, status: "paused" }, "PATCH");
  const paused = await f.service.tools(f.agent, f.chat, wake, "reaction-2", () => true, true, false, f.source)!.execute("create_schedule", input, "repeat");
  assert.equal(paused.status, "paused"); assert.equal(paused.nextRunAt, null); assert.match(String(paused.message), /未重新开启/);
  schedule.status = "completed"; schedule.nextRunAt = null;
  const completed = await f.service.tools(f.agent, f.chat, wake, "reaction-3", () => true, true, false, f.source)!.execute("create_schedule", input, "completed");
  assert.equal(completed.scheduleId, created.scheduleId); assert.equal(completed.status, "completed"); assert.equal(completed.nextRunAt, null);
  state.toolResults = {};
  await f.api(`/schedules/${schedule.id}`, { revision: schedule.revision }, "DELETE");
  const deleted = await f.service.tools(f.agent, f.chat, wake, "reaction-4", () => true, true, false, f.source)!.execute("create_schedule", input, "deleted");
  assert.equal(deleted.created, false); assert.equal(deleted.status, "cancelled"); assert(deleted.error); assert.equal(state.schedules.length, 0);
  for (let i = 0; i < 550; i++) state.toolResults[`old-${i}:tool`] = { saved: true };
  await f.service.tools(f.agent, f.chat, f.source, "prune", () => true)!.execute("update_memory", { revision: state.identity.revision, content: "喜欢简洁" }, "prune");
  const afterPrune = await f.service.tools(f.agent, f.chat, wake, "reaction-5", () => true, true, false, f.source)!.execute("create_schedule", input, "after-prune");
  assert.equal(afterPrune.status, "cancelled"); assert.equal(state.schedules.length, 0);
});

test("legacy foreground receipts attach to the real owner request while failed schedule attempts remain retryable", async t => {
  const f = await fixture(t), state = f.service.workspace(f.agent), wake = { ...f.source, id: "wake" };
  const originalReply: Message = { ...f.source, id: "old-agent-reply", senderId: f.agent.id, replyToId: f.source.id, text: "已安排" };
  f.db.messages.push(originalReply);
  const old = (await f.api("/schedules", input)).data.schedules[0];
  state.toolResults[`${originalReply.id}:create_schedule`] = { created: true, scheduleId: old.id, status: "active", nextRunAt: old.nextRunAt };
  const replay = await f.service.tools(f.agent, f.chat, wake, "new-reaction-id", () => true, true, false, f.source)!.execute("create_schedule", input, "replay");
  assert.equal(replay.scheduleId, old.id); assert.equal(state.schedules[0].sourceMessageId, f.source.id); assert.equal(state.schedules.length, 1);
  const nextRequest = { ...f.source, id: "new-owner-request" }; f.db.messages.push(nextRequest);
  const retryHooks = f.service.tools(f.agent, f.chat, wake, "retryable", () => true, true, false, nextRequest)!;
  const failed = await retryHooks.execute("create_schedule", { ...input, schedule: { kind: "once", runAt: new Date(f.clock() - 1).toISOString(), timezone: "Asia/Shanghai" } }, "bad-time");
  assert(failed.error); assert.equal(state.toolResults[`request:${nextRequest.id}:create_schedule`], undefined);
  assert.equal((await retryHooks.execute("create_schedule", input, "valid-time")).created, true);
  assert.equal(state.schedules.length, 2);
});

test("legacy terminal schedule decisions survive a new reaction run without resurrecting reminders", async t => {
  const f = await fixture(t), state = f.service.workspace(f.agent), wake = { ...f.source, id: "wake" };
  for (const status of ["cancelled", "expired", "rejected"] as const) {
    const request = { ...f.source, id: `request-${status}` }; f.db.messages.push(request);
    const reply = { ...f.source, id: `reply-${status}`, senderId: f.agent.id, replyToId: request.id }; f.db.messages.push(reply);
    state.toolResults[`${reply.id}:create_schedule`] = { created: false, status, error: "原安排已结束" };
    const result = await f.service.tools(f.agent, f.chat, wake, `new-reaction-${status}`, () => true, true, false, request)!.execute("create_schedule", input, status);
    assert.equal(result.created, false); assert.equal(result.status, status); assert(result.error);
  }
  assert.equal(state.schedules.length, 0);
});

test("schedule cancellation receipts survive the temporary cache limit until their owner request is deleted", async t => {
  const f = await fixture(t), state = f.service.workspace(f.agent), wake = { ...f.source, id: "synthetic-wake" };
  const created = await f.service.tools(f.agent, f.chat, f.source, "original", () => true)!.execute("create_schedule", input, "create");
  const schedule = state.schedules[0];
  await f.api(`/schedules/${created.scheduleId}`, { revision: schedule.revision }, "DELETE");
  const liveKey = `request:${f.source.id}:create_schedule`;
  const retired = { ...f.source, id: "retired-owner-request", deletedAt: new Date(f.clock()).toISOString() };
  f.db.messages.push(retired);
  const retiredKey = `request:${retired.id}:create_schedule`;
  state.toolResults[retiredKey] = { created: false, status: "cancelled", requiresApproval: false };
  for (let index = 0; index < 550; index++) state.toolResults[`temporary-${index}:tool`] = { saved: true };
  await f.service.tools(f.agent, f.chat, f.source, "cleanup", () => true)!.execute("get_plan", {}, "read");
  assert.equal(state.toolResults[liveKey].status, "cancelled");
  assert.equal(state.toolResults[retiredKey], undefined);
  assert.equal(Object.keys(state.toolResults).filter(key => key !== liveKey).length, 500);
  // Reload the JSON state before a fresh reaction run to exercise durable data,
  // rather than retaining a previous hooks instance or in-memory receipt.
  f.db.agentWorkspaces![f.agent.id] = JSON.parse(JSON.stringify(state));
  const replay = await f.service.tools(f.agent, f.chat, wake, "later-reaction", () => true, true, false, f.source)!.execute("create_schedule", input, "replay");
  assert.equal(replay.status, "cancelled"); assert.equal(replay.created, false);
  assert.equal(f.service.workspace(f.agent).schedules.length, 0);
});

test("schedule cancellation receipts remain durable across all authorized groups during another chat's cache cleanup", async t => {
  const f = await fixture(t), groups = [ownerGroup(f, "group-one"), ownerGroup(f, "group-two")];
  for (const group of groups) {
    const created = await f.service.tools(f.agent, group.chat, group.source, `${group.chat.id}-run`, () => true)!.execute("create_schedule", input, "create");
    const schedule = f.service.workspace(f.agent).schedules.find(item => item.id === created.scheduleId)!;
    assert.equal((await f.api(`/schedules/${schedule.id}`, { revision: schedule.revision }, "DELETE")).status, 200);
  }
  const state = f.service.workspace(f.agent);
  for (let index = 0; index < 550; index++) state.toolResults[`temporary-group-${index}:tool`] = { saved: true };
  await f.service.tools(f.agent, f.chat, f.source, "direct-cleanup", () => true)!.execute("get_plan", {}, "read");
  f.db.agentWorkspaces![f.agent.id] = JSON.parse(JSON.stringify(state));
  for (const group of groups) {
    assert.equal(f.service.workspace(f.agent).toolResults[`request:${group.source.id}:create_schedule`].status, "cancelled");
    const wake = { ...group.source, id: `${group.chat.id}-wake` };
    const replay = await f.service.tools(f.agent, group.chat, wake, `${group.chat.id}-reaction`, () => true, true, false, group.source)!.execute("create_schedule", input, "replay");
    assert.equal(replay.created, false); assert.equal(replay.status, "cancelled");
  }
  assert.equal(f.service.workspace(f.agent).schedules.length, 0);
});

test("due schedules deliver real results once, prevent overlapping execution, pause/resume and delete persist", async t => {
  const f = await fixture(t);
  const created = await f.api("/schedules", { ...input, schedule: { kind: "interval", minutes: 1, timezone: "Asia/Shanghai" } });
  let task = created.data.schedules[0]; assert(task.nextRunAt);
  let release!: () => void; f.setGate(new Promise<void>(done => { release = done; }));
  f.advance(60_001); await f.service.tick(); await f.service.tick();
  assert.equal(f.calls(), 1); assert.equal((await f.api()).data.schedules[0].running, true);
  release(); await new Promise<void>(done => setImmediate(done));
  const state = (await f.api()).data;
  assert.equal(state.schedules[0].running, false); assert.equal(state.schedules[0].lastRunStatus, "completed");
  assert.equal(f.db.messages.filter(m => m.text === "定时任务的真实结果").length, 1);
  task = state.schedules[0];
  const paused = await f.api(`/schedules/${task.id}`, { revision: task.revision, status: "paused" }, "PATCH");
  assert.equal(paused.data.schedules[0].nextRunAt, null);
  f.advance(2 * 60_000); await f.service.tick(); assert.equal(f.calls(), 1);
  task = paused.data.schedules[0];
  const resumed = await f.api(`/schedules/${task.id}`, { revision: task.revision, status: "active" }, "PATCH");
  assert.equal(resumed.data.schedules[0].status, "active");
  assert.equal((await f.api(`/schedules/${task.id}`, { revision: task.revision }, "DELETE")).status, 409);
  assert.equal((await f.api(`/schedules/${task.id}`, { revision: resumed.data.schedules[0].revision }, "DELETE")).data.schedules.length, 0);
});

test("restart pauses uncertain claimed executions and recurring outages never flood missed runs", async t => {
  const f = await fixture(t);
  const created = await f.api("/schedules", input);
  const state = f.service.workspace(f.agent), task = state.schedules[0];
  task.running = true; state.claims[task.id] = { runId: "crashed-run", dueAt: task.nextRunAt! };
  f.service.start();
  assert.equal(task.status, "paused"); assert.equal(task.running, false); assert.equal(task.lastRunStatus, "cancelled");
  assert(!state.claims[task.id]); assert.equal(f.calls(), 0);
  const next = await f.api("/schedules", { ...input, schedule: { kind: "interval", minutes: 1, timezone: "UTC" } });
  assert.equal(next.status, 201);
  f.advance(10 * 86_400_000); f.service.start(); await f.service.tick();
  assert.equal(f.calls(), 0); assert(Date.parse(state.schedules[1].nextRunAt!) > f.clock());
  assert.equal(created.status, 201);
});

test("schedule validation covers timezone, offset, bounds and daily DST once per local day", () => {
  const now = Date.parse("2026-10-10T01:00:00Z");
  assert.throws(() => validateScheduleInput({ ...input, schedule: { kind: "once", runAt: "2026-10-10T10:00:00", timezone: "UTC" } }, now));
  assert.throws(() => validateScheduleInput({ ...input, schedule: { kind: "daily", time: "24:00", timezone: "UTC" } }, now));
  assert.throws(() => validateScheduleInput({ ...input, schedule: { kind: "interval", minutes: 0, timezone: "UTC" } }, now));
  assert.throws(() => validateScheduleInput({ ...input, schedule: { kind: "daily", time: "09:30", timezone: "bad/zone" } }, now));
  const spec = { kind: "daily" as const, time: "01:30", timezone: "America/New_York" };
  assert.equal(nextScheduleTime(spec, Date.parse("2026-11-01T05:31:00Z"), "2026-11-01T05:30:00Z"), "2026-11-02T06:30:00.000Z");
  assert.equal(nextScheduleTime({ kind: "daily", time: "02:30", timezone: "America/New_York" }, Date.parse("2026-03-08T05:00:00Z")), "2026-03-09T06:30:00.000Z");
});

test("authenticated workspace routes ignore forged actorId and enforce owner cookies", async t => {
  const folder = mkdtempSync(join(tmpdir(), "mewa-workspace-auth-"));
  const deliveries: { code: string }[] = [];
  const server = createMewaServer({ dataFile: join(folder, "db.json"), provider: {}, auth: { secret: "workspace-test-secret-at-least-32-characters", sendCode: async (_email, code) => { deliveries.push({ code }); } } });
  await new Promise<void>(done => server.httpServer.listen(0, "127.0.0.1", done));
  const addr = server.httpServer.address(); assert(addr && typeof addr !== "string");
  const port = addr.port;
  t.after(async () => { await server.close(); rmSync(folder, { recursive: true, force: true }); });
  async function api(path: string, body?: unknown, cookie?: string, method = body ? "POST" : "GET") {
    const response = await fetch(`http://127.0.0.1:${port}/api${path}`, { method, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json(), cookie: response.headers.get("set-cookie")?.split(";")[0] };
  }
  async function login(email: string) {
    const challenge = await api("/auth/code", { email });
    const verify = await api("/auth/verify", { challengeId: challenge.data.challengeId, code: deliveries.at(-1)!.code });
    const cookie = verify.cookie!;
    await api("/auth/onboard", { name: "测试用户", avatar: "/avatars/onboard-1.svg", agent: { name: "Mewa", avatar: "/avatars/corn.png" } }, cookie);
    const state = (await api("/bootstrap", undefined, cookie)).data;
    return { cookie, agent: state.principals.find((p: any) => p.kind === "agent") };
  }
  const owner = await login("owner@example.com"), outsider = await login("other@example.com");
  const path = `/agents/${owner.agent.id}/workspace`;
  assert.equal((await api(path)).status, 401);
  assert.equal((await api(`${path}?actorId=${owner.agent.ownerId}`, undefined, outsider.cookie)).status, 403);
  const own = await api(path, undefined, owner.cookie); assert.equal(own.status, 200);
  assert.equal((await api(`/agents/${owner.agent.id}/identity`, { actorId: owner.agent.ownerId, revision: 1, memory: "hack" }, outsider.cookie, "PATCH")).status, 403);
});


test("manual schedule run delivers without changing the next automatic occurrence", async t => {
  const f = await fixture(t);
  const created = await f.api("/schedules", input);
  const task = created.data.schedules[0];
  const response = await f.api(`/schedules/${task.id}/run`, { revision: task.revision });
  assert.equal(response.status, 202);
  await new Promise<void>(done => setImmediate(done));
  assert.equal(f.calls(), 1);
  const next = (await f.api()).data.schedules[0];
  assert.equal(next.nextRunAt, task.nextRunAt);
  assert.equal(next.status, "active");
  assert.equal(next.lastRunStatus, "completed");
  assert.equal((await f.api(`/schedules/${task.id}/run`, { revision: task.revision })).status, 409);
});

test("a paused schedule rejects manual runs before creating a claim", async t => {
  const f = await fixture(t, () => assert.fail("paused schedules must not dispatch"));
  const created = await f.api("/schedules", input);
  const task = created.data.schedules[0];
  const paused = await f.api(`/schedules/${task.id}`, { revision: task.revision, status: "paused" }, "PATCH");
  const response = await f.api(`/schedules/${task.id}/run`, { revision: paused.data.schedules[0].revision });
  assert.equal(response.status, 409);
  assert.equal(response.data.code, "SCHEDULE_PAUSED");
  assert.equal(f.service.workspace(f.agent).schedules[0].running, false);
  assert.deepEqual(f.service.workspace(f.agent).claims, {});
  assert.equal(f.calls(), 0);
});


test("storage failure retries the cached schedule result without calling the model twice", async t => {
  const f = await fixture(t);
  const created = await f.api("/schedules", { ...input, schedule: { kind: "interval", minutes: 1, timezone: "UTC" } });
  let release!: () => void;
  f.setGate(new Promise<void>(done => { release = done; }));
  f.advance(60_001); await f.service.tick();
  f.failNextCommit(); release(); await new Promise<void>(done => setImmediate(done));
  assert.equal(f.calls(), 1);
  assert.equal(f.service.view(f.agent).schedules[0].running, true);
  assert.equal(f.db.messages.filter(m => m.text === "定时任务的真实结果").length, 0);
  f.advance(1_001); await f.service.tick();
  assert.equal(f.calls(), 1);
  assert.equal(f.service.view(f.agent).schedules[0].running, false);
  assert.equal(f.service.view(f.agent).schedules[0].lastRunStatus, "completed");
  assert.equal(f.db.messages.filter(m => m.text === "定时任务的真实结果").length, 1);
  assert.equal(created.status, 201);
});

test("concurrent memory updates keep the first accepted revision and reject the stale writer", async t => {
  const f = await fixture(t);
  const first = f.service.tools(f.agent, f.chat, f.source, "first", () => true)!;
  const second = f.service.tools(f.agent, f.chat, f.source, "second", () => true)!;
  assert.equal((await first.execute("update_memory", { content: "喜欢清淡的食物", revision: first.identity.revision }, "one")).saved, true);
  assert.match(String((await second.execute("update_memory", { content: "stale writer", revision: second.identity.revision }, "two")).error), /已经更新/);
  assert.equal(f.service.view(f.agent).identity.memory, "喜欢清淡的食物");
});

test("durable schedule claims redispatch with the same identity after enqueue failure, without executing the legacy path", async t => {
  const dispatched: string[] = [];
  let failDispatch = true;
  const f = await fixture(t, (_agent, _chat, _source, runId) => {
    dispatched.push(runId);
    if (failDispatch) throw new Error("wake queue temporarily unavailable");
  });
  const created = await f.api("/schedules", { ...input, schedule: { kind: "once", runAt: new Date(f.clock() + 60_000).toISOString(), timezone: "Asia/Shanghai" } });
  const scheduleId = created.data.schedules[0].id;
  f.advance(60_001);
  await assert.rejects(f.service.tick(), /temporarily unavailable/);
  const durableClaim = f.service.workspace(f.agent).claims[scheduleId];
  assert(durableClaim);
  assert.equal(f.service.workspace(f.agent).schedules[0].running, true);
  failDispatch = false;
  await f.service.tick();
  assert.deepEqual(dispatched, [durableClaim.runId, durableClaim.runId]);
  assert.equal(f.calls(), 0);
  assert.equal(f.service.workspace(f.agent).schedules[0].running, true);
  f.service.finishScheduledRun(durableClaim.runId, false);
  const finished = f.service.workspace(f.agent);
  assert.equal(finished.schedules[0].running, false);
  assert.equal(finished.schedules[0].status, "completed");
  assert.equal(finished.claims[scheduleId], undefined);
  await f.service.tick();
  assert.equal(dispatched.length, 2);
  assert.equal(f.db.messages.filter(message => message.id === durableClaim.runId).length, 0);
});

test("schedule recovery redispatches its saved wake and settlement persistence failures remain retryable", async t => {
  const dispatched: string[] = [];
  const f = await fixture(t, (_agent, _chat, _source, runId) => { dispatched.push(runId); });
  const created = await f.api("/schedules", { ...input, schedule: { kind: "interval", minutes: 5, timezone: "Asia/Shanghai" } });
  assert.equal(created.status, 201);
  f.advance(300_001);
  await f.service.tick();
  const scheduleId = f.service.workspace(f.agent).schedules[0].id;
  const runId = f.service.workspace(f.agent).claims[scheduleId].runId;
  f.service.start();
  assert.deepEqual(dispatched, [runId, runId]);
  assert.equal(f.calls(), 0);
  f.failNextCommit();
  assert.throws(() => f.service.finishScheduledRun(runId, true), /尚未保存/);
  assert.equal(f.service.workspace(f.agent).schedules[0].running, true);
  assert.equal(f.service.workspace(f.agent).claims[scheduleId].runId, runId);
  f.service.finishScheduledRun(runId, true);
  const schedule = f.service.workspace(f.agent).schedules[0];
  assert.equal(schedule.running, false);
  assert.equal(schedule.lastRunStatus, "failed");
  assert.equal(schedule.status, "active");
  assert(schedule.nextRunAt && Date.parse(schedule.nextRunAt) > f.clock());
  const revision = schedule.revision;
  f.service.finishScheduledRun(runId, true);
  assert.equal(f.service.workspace(f.agent).schedules[0].revision, revision);
  assert.equal(f.calls(), 0);
});

test('each side chat keeps its own task checklist without overwriting main chat or another task', async t => {
  const f = await fixture(t);
  const first = { ...f.chat, id: 'side-first', ownerId: f.agent.ownerId, thread: { parentId: f.chat.id, purpose: 'task' as const, requestId: 'first', requestSignature: 'first' } };
  const second = { ...first, id: 'side-second', thread: { ...first.thread, requestId: 'second' } };
  f.db.conversations.push(first, second);
  const getTools = (chat: typeof first) => {
    const source = { ...f.source, id: `${chat.id}-request`, conversationId: chat.id };
    f.db.messages.push(source);
    return f.service.tools(f.agent, chat, source, `${chat.id}-run`, () => true)!;
  };
  const one = getTools(first), two = getTools(second);
  assert.equal(((await one.execute('get_plan', {}, 'get-1')).plan as any).revision, 0);
  const saved = await one.execute('update_plan', { revision: 0, title: '第一项研究', steps: [{ title: '核对来源', status: 'in_progress' }] }, 'save-1');
  assert.equal(saved.saved, true);
  assert.equal(((await two.execute('get_plan', {}, 'get-2')).plan as any).revision, 0);
  const main = f.service.tools(f.agent, f.chat, f.source, 'main-plan', () => true)!;
  assert.equal(((await main.execute('get_plan', {}, 'get-main')).plan as any).revision, 0);
  await two.execute('update_plan', { revision: 0, title: '第二项工作', steps: [{ title: '整理文件', status: 'pending' }] }, 'save-2');
  assert.equal(((await one.execute('get_plan', {}, 're-read-1')).plan as any).title, '第一项研究');
  assert.equal(((await two.execute('get_plan', {}, 're-read-2')).plan as any).title, '第二项工作');
});

test('memory reads recover the latest revision after a concurrent owner correction', async t => {
  const f = await fixture(t);
  const hooks = f.service.tools(f.agent, f.chat, f.source, 'correction', () => true)!;
  const before = hooks.identity.revision;
  assert.equal((await f.api('/identity', { revision: before, memory: '主人修正后的偏好' }, 'PATCH')).status, 200);
  assert.equal(hooks.readIdentity().memory, '主人修正后的偏好');
  assert.equal(hooks.readIdentity().revision, before + 1);
  assert.equal((await hooks.execute('update_memory', { content: '过期结果', revision: before }, 'stale')).code, 'REVISION_CONFLICT');
  assert.equal(f.service.workspace(f.agent).identity.memory, '主人修正后的偏好');
});
