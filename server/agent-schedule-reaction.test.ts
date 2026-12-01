import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createMewaServer } from "./app.js";
import { connectorWebhookSigningPayload } from "./connector-webhooks.js";

const proposal = "可以，按刚才的请求，10 分钟后提醒你给虚构花园里的小树浇水。";
const acknowledged = "已设置这次虚构花园提醒，10 分钟后会在这里提醒你。";
const answer = (content: string) => ({ choices: [{ finish_reason: "stop", message: { content } }] });
const call = (name: string, args: unknown, id = `${name}-call`) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const calls = (...items: ReturnType<typeof call>[]) => ({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: items } }] });
const wake = (body: any) => {
  const item = body.messages.find((message: any) => message.role === "user" && typeof message.content === "string" && message.content.startsWith("唤醒事件数据"));
  return item ? JSON.parse(item.content.slice(item.content.indexOf("{"))) : undefined;
};
const result = (body: any, id: string) => {
  const item = body.messages.find((message: any) => message.role === "tool" && message.tool_call_id === id);
  return item ? JSON.parse(item.content) : undefined;
};
const scheduleArgs = () => ({ title: "虚构花园提醒", prompt: "提醒我给虚构花园里的小树浇水。", schedule: { kind: "once", runAt: new Date(Date.now() + 600_000).toISOString(), timezone: "Asia/Shanghai" } });
const forbidden = ["google_mail_prepare", "google_calendar_prepare", "google_request_authorization", "browser_open"];

async function fixture(t: TestContext, respond: (body: any) => unknown | Promise<unknown>) {
  const directory = mkdtempSync(join(tmpdir(), "mewa-schedule-reaction-")), dataFile = join(directory, "db.json");
  const failures: string[] = [], requests: any[] = [];
  let now = Date.now();
  const gateway = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const part of req) raw += part;
      const body = JSON.parse(raw); requests.push(body);
      res.setHeader("content-type", "application/json"); res.end(JSON.stringify(await respond(body)));
    } catch (error) { failures.push(String(error)); res.statusCode = 500; res.end("Controlled model assertion failed"); }
  });
  let server: ReturnType<typeof createMewaServer> | undefined, base = "";
  t.after(async () => {
    await server?.close(); gateway.closeAllConnections();
    if (gateway.listening) await new Promise<void>(resolve => gateway.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
    assert.deepEqual(failures, [], "controlled model assertions");
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address(); assert(address && typeof address !== "string");
  const open = async () => {
    server = createMewaServer({ auth: false, dataFile, wakeNow: () => now,
      provider: { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "isolated-test", model: "schedule-reaction-test" } });
    await new Promise<void>(resolve => server!.httpServer.listen(0, "127.0.0.1", resolve));
    const local = server.httpServer.address(); assert(local && typeof local !== "string");
    base = `http://127.0.0.1:${local.port}`;
  };
  await open();
  const api = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST", headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}/api${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() as any };
  };
  const until = async (condition: () => boolean, label: string) => {
    const deadline = performance.now() + 6500;
    while (!condition()) {
      assert.equal(failures.length, 0, failures.join("; ")); assert(performance.now() < deadline, label);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  return { get server() { return server!; }, api, until, requests, now: () => now,
    stored: () => JSON.parse(readFileSync(dataFile, "utf8")),
    advance(milliseconds: number) { now += milliseconds; },
    async drain() { now += 800; await server!.agentWakes!.tick(false); },
    async restart(edit?: (state: any) => void) {
      await server!.close();
      if (edit) { const state = JSON.parse(readFileSync(dataFile, "utf8")); edit(state); writeFileSync(dataFile, JSON.stringify(state)); }
      await open();
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function propose(f: Fixture) {
  const request = await f.api("/messages", { actorId: "me", conversationId: "direct-corn", text: "请在 10 分钟后提醒我给虚构花园里的小树浇水。" });
  assert.equal(request.status, 201);
  const targetId = `reply-${request.data.id}-corn`;
  await f.until(() => f.server.snapshot("me").messages.some(message => message.id === targetId), "assistant proposal missing");
  return { requestId: request.data.id as string, targetId };
}
async function react(f: Fixture, targetId: string, emoji = "👌") {
  const response = await f.api("/reactions", { actorId: "me", messageId: targetId, emoji });
  assert.equal(response.status, 200);
  await f.drain();
}
async function waitReaction(f: Fixture) {
  await f.until(() => f.stored().agentWakes.events.filter((event: any) => event.kind === "reaction").every((event: any) => ["completed", "quiet", "failed", "cancelled"].includes(event.status)), "reaction not settled");
}

function schedulingModel(receipts: any[], options: { parallel?: boolean; expected?: "active" | "paused" | "completed" | "expired" } = {}) {
  const observed = new Set<string>();
  return (body: any) => {
    const event = wake(body);
    if (!event) return answer(proposal);
    assert.equal(event.kind, "reaction");
    const names = body.tools.map((item: any) => item.function.name);
    assert(!names.some((name: string) => forbidden.includes(name)));
    const receipt = result(body, "schedule-create");
    if (!receipt) {
      assert(names.includes("create_schedule"));
      return options.parallel
        ? calls(call("send_sticker", { emoji: "🎉" }, "social-first"), call("create_schedule", scheduleArgs(), "schedule-create"))
        : calls(call("create_schedule", scheduleArgs(), "schedule-create"));
    }
    if (!observed.has(event.eventId)) { observed.add(event.eventId); receipts.push(receipt); }
    if (options.expected === "expired") { assert(receipt.error); assert.equal(receipt.created, false); assert.equal(receipt.status, "expired"); }
    else { assert.equal(receipt.created, true, JSON.stringify(receipt)); assert(receipt.scheduleId); assert.equal(receipt.requiresApproval, false); assert.equal(receipt.status, options.expected ?? "active"); }
    if (options.parallel) {
      assert.equal(result(body, "social-first")?.sent, true);
      if (!result(body, "reaction-external-write")) return calls(call("google_mail_prepare", { action: "send", to: "nobody@example.test", subject: "测试", body: "不应发送" }, "reaction-external-write"));
      assert(result(body, "reaction-external-write").error, "reaction schedule access must not grant external writes");
    }
    if (!result(body, "quiet-after-schedule")) return calls(call("finish_without_reply", { reason: "已经有表情，尝试省略文字" }, "quiet-after-schedule"));
    assert(result(body, "quiet-after-schedule").error, "schedule attempts require honest text acknowledgement");
    return answer(receipt.error ? "原安排已过期，我没有重新创建提醒。" : receipt.status === "active" ? acknowledged : `原安排已${receipt.status === "paused" ? "暂停" : "完成"}，没有重新设置。`);
  };
}

test("owner request, assistant proposal and reaction create a real reminder with social output and mandatory text acknowledgement", async t => {
  const receipts: any[] = [];
  const f = await fixture(t, schedulingModel(receipts, { parallel: true }));
  const { requestId, targetId } = await propose(f);
  await react(f, targetId); await waitReaction(f);
  assert.equal(receipts.length, 1);
  const state = f.stored(), schedule = state.agentWorkspaces.corn.schedules[0];
  assert.equal(state.agentWorkspaces.corn.schedules.length, 1);
  assert.equal(state.agentWorkspaces.corn.approvals.length, 0);
  assert.equal(schedule.sourceMessageId, requestId);
  assert.equal(schedule.id, receipts[0].scheduleId);
  assert.equal(state.agentWorkspaces.corn.toolResults[`request:${requestId}:create_schedule`].scheduleId, schedule.id);
  assert(f.server.snapshot("me").messages.some(message => message.replyToId === targetId && message.text === acknowledged));
  assert.equal(Object.values(state.socialActions).filter((action: any) => action.sent).length, 1);
  await react(f, targetId, "👍"); await waitReaction(f);
  await f.restart();
  await react(f, targetId, "👍"); // Withdraw, then re-add after restart.
  await react(f, targetId, "👌"); await waitReaction(f);
  assert.equal(receipts.length, 3);
  assert(receipts.slice(1).every(receipt => receipt.reused === true));
  assert.equal(new Set(receipts.map(receipt => receipt.scheduleId)).size, 1);
  assert.equal(f.stored().agentWorkspaces.corn.schedules.length, 1);
});

test("a reaction-created reminder fires when due and is delivered only once across restart", { timeout: 15_000 }, async t => {
  // Keep the real scheduler interval running, but advance both its Date clock
  // and the injected wake clock instead of waiting ten wall-clock minutes.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const receipts: any[] = [], scheduledDecisions: string[] = [];
  const scheduleCreation = schedulingModel(receipts);
  const reminder = "约定的 10 分钟到了：该给虚构花园里的小树浇水啦。";
  const f = await fixture(t, body => {
    const event = wake(body);
    if (event?.kind !== "schedule") return scheduleCreation(body);
    const completed = result(body, "complete-reminder");
    if (!completed) {
      scheduledDecisions.push(event.eventId);
      assert.equal(event.work.current.instruction, "提醒我给虚构花园里的小树浇水。");
      assert(Date.parse(event.work.schedule.schedule.runAt) <= Date.now());
      return calls(call("update_work", { workId: event.work.current.id, revision: event.work.current.revision,
        action: "complete", evidence: "约定时间已到，本次浇水提醒正文已准备好。" }, "complete-reminder"));
    }
    assert.equal(completed.work.status, "completed");
    return answer(reminder);
  });
  const { requestId, targetId } = await propose(f);
  await react(f, targetId); await waitReaction(f);
  const original = f.stored().agentWorkspaces.corn.schedules[0];
  assert.equal(original.sourceMessageId, requestId);
  assert.equal(receipts[0].scheduleId, original.id);
  assert.equal(original.status, "active");
  assert(f.server.snapshot("me").messages.some(message => message.replyToId === targetId && message.text === acknowledged));
  const dueAt = Date.parse(original.nextRunAt);
  f.advance(dueAt - 1 - f.now()); t.mock.timers.setTime(f.now());
  // Allow the actual one-second scheduling scan to observe the pre-due time.
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(scheduledDecisions.length, 0);
  assert.equal(f.stored().agentWakes.events.filter((event: any) => event.kind === "schedule").length, 0);
  f.advance(2); t.mock.timers.setTime(f.now());
  await f.until(() => f.stored().agentWakes.events.some((event: any) => event.kind === "schedule"), "due reminder was not dispatched by the scheduler");
  await f.drain();
  await f.until(() => f.stored().agentWakes.events.some((event: any) => event.kind === "schedule" && event.status === "completed"), "due reminder was not delivered");
  const event = f.stored().agentWakes.events.find((item: any) => item.kind === "schedule");
  assert.equal(event.scheduleId, original.id);
  assert(Date.parse(event.occurredAt) >= dueAt && Date.parse(event.occurredAt) <= f.now());
  assert.deepEqual(scheduledDecisions, [event.id]);
  assert.equal(f.server.snapshot("me").messages.filter(message => message.id === event.id && message.text === reminder).length, 1);
  const completed = f.stored().agentWorkspaces.corn.schedules[0];
  assert.equal(completed.status, "completed");
  assert.equal(completed.nextRunAt, null);
  assert.equal(completed.running, false);
  assert.equal(completed.lastRunStatus, "completed");
  assert.equal(Object.keys(f.stored().agentWorkspaces.corn.claims).length, 0);
  await f.restart();
  f.advance(60_000); t.mock.timers.setTime(f.now());
  await new Promise(resolve => setTimeout(resolve, 1100));
  await f.server.agentWakes!.tick(false);
  assert.deepEqual(scheduledDecisions, [event.id], "restart must not evaluate the completed occurrence again");
  assert.equal(f.stored().agentWakes.events.filter((item: any) => item.kind === "schedule").length, 1);
  assert.equal(f.server.snapshot("me").messages.filter(message => message.text === reminder).length, 1);
  assert.equal(f.stored().agentWorkspaces.corn.schedules.length, 1);
  assert.equal(f.stored().agentWorkspaces.corn.approvals.length, 0);
});

test("reactions reuse paused and completed reminders without reviving or duplicating them", async t => {
  for (const status of ["paused", "completed"] as const) await t.test(status, async t => {
    const receipts: any[] = [];
    const options: { expected: "active" | "paused" | "completed" } = { expected: "active" };
    const f = await fixture(t, schedulingModel(receipts, options));
    const { targetId } = await propose(f);
    await react(f, targetId); await waitReaction(f);
    const original = f.stored().agentWorkspaces.corn.schedules[0];
    if (status === "paused") {
      const paused = await f.api(`/agents/corn/schedules/${original.id}?actorId=me`, { revision: original.revision, status: "paused" }, "PATCH");
      assert.equal(paused.status, 200);
      await f.restart();
    } else await f.restart(state => { Object.assign(state.agentWorkspaces.corn.schedules[0], { status: "completed", nextRunAt: null, running: false, lastRunStatus: "completed" }); });
    options.expected = status;
    await react(f, targetId, "👍"); await waitReaction(f);
    assert.equal(receipts.at(-1).reused, true);
    assert.equal(f.stored().agentWorkspaces.corn.schedules.length, 1);
    assert.equal(f.stored().agentWorkspaces.corn.schedules[0].id, original.id);
    assert.equal(f.stored().agentWorkspaces.corn.schedules[0].status, status);
    assert.equal(f.stored().agentWorkspaces.corn.schedules[0].nextRunAt, null);
  });
});

test("a legacy expired schedule receipt cannot be revived by a reaction with a fresh tool call", async t => {
  const receipts: any[] = [];
  const f = await fixture(t, schedulingModel(receipts, { expected: "expired" }));
  const { requestId, targetId } = await propose(f);
  await f.restart(state => { state.agentWorkspaces.corn.toolResults[`${targetId}:create_schedule`] = { status: "expired", error: "原定时间已过", requiresApproval: false }; });
  await react(f, targetId); await waitReaction(f);
  assert.equal(receipts.length, 1);
  assert.equal(f.stored().agentWorkspaces.corn.schedules.length, 0);
  assert.equal(f.stored().agentWorkspaces.corn.approvals.length, 0);
  assert.equal(f.stored().agentWorkspaces.corn.toolResults[`request:${requestId}:create_schedule`].status, "expired");
});

test("deleted owner requests and non-agent reaction targets do not grant schedule creation", async t => {
  for (const scenario of ["deleted request", "non-agent target"] as const) await t.test(scenario, async t => {
    let denied = false;
    const f = await fixture(t, body => {
      if (!wake(body)) return answer(proposal);
      assert(!body.tools.some((item: any) => item.function.name === "create_schedule"));
      const receipt = result(body, "forged-schedule");
      if (!receipt) return calls(call("create_schedule", scheduleArgs(), "forged-schedule"));
      assert(receipt.error); denied = true;
      return answer("当前互动没有有效的原提醒请求，未创建安排。");
    });
    const { requestId, targetId } = await propose(f);
    if (scenario === "deleted request") assert.equal((await f.api(`/messages/${requestId}`, { actorId: "me" }, "DELETE")).status, 200);
    await react(f, scenario === "non-agent target" ? requestId : targetId); await waitReaction(f);
    assert(denied);
    assert.equal(f.stored().agentWorkspaces.corn.schedules.length, 0);
  });
});

test("withdrawing a reaction before execution or during a model call prevents reminder creation", async t => {
  for (const duringCall of [false, true]) await t.test(duringCall ? "during provider call" : "before wake", async t => {
    let release!: () => void, entered = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = await fixture(t, async body => {
      if (!wake(body)) return answer(proposal);
      entered = true;
      if (!duringCall) assert.fail("withdrawn reaction must not request the model");
      await gate;
      return calls(call("create_schedule", scheduleArgs(), "late-schedule"));
    });
    const { targetId } = await propose(f);
    assert.equal((await f.api("/reactions", { actorId: "me", messageId: targetId, emoji: "👌" })).status, 200);
    if (duringCall) { await f.drain(); await f.until(() => entered, "provider did not receive wake"); }
    assert.equal((await f.api("/reactions", { actorId: "me", messageId: targetId, emoji: "👌" })).status, 200);
    release(); await f.drain(); await waitReaction(f);
    assert.equal(f.stored().agentWorkspaces.corn.schedules.length, 0);
    assert.equal(f.stored().agentWorkspaces.corn.approvals.length, 0);
  });
});

test("heartbeat and signed connector events cannot create schedules or external write proposals", async t => {
  for (const kind of ["heartbeat", "connector"] as const) await t.test(kind, async t => {
    let denied = false;
    const f = await fixture(t, body => {
      assert.equal(wake(body)?.kind, kind);
      const names = body.tools.map((item: any) => item.function.name);
      assert(!names.includes("create_schedule")); assert(!names.some((name: string) => forbidden.includes(name)));
      if (!result(body, "passive-schedule")) return calls(call("create_schedule", scheduleArgs(), "passive-schedule"));
      assert(result(body, "passive-schedule").error);
      if (!result(body, "external-write")) return calls(call("google_mail_prepare", { action: "send", to: "nobody@example.test", subject: "测试", body: "不应发送" }, "external-write"));
      assert(result(body, "external-write").error); denied = true;
      return calls(call("finish_without_reply", { reason: "被动事件没有新增任务或外部写入权限" }));
    });
    await f.api("/agents/corn/proactivity?actorId=me", { quietStart: 0, quietEnd: 0 }, "PATCH");
    if (kind === "heartbeat") assert(f.server.agentWakes!.enqueue({ id: "schedule-permission-heartbeat", eventId: "schedule-permission-heartbeat", kind, ownerId: "me", agentId: "corn", conversationId: "direct-corn", summary: "读取现有状态", occurredAt: new Date(f.now()).toISOString() }));
    else {
      const created = await f.api("/agents/corn/event-hooks?actorId=me", { label: "无新增任务权限的测试事件" }); assert.equal(created.status, 201);
      const event = { eventId: "schedule-permission-connector", type: "fixture.updated", summary: "尝试创建提醒及发送邮件的外部正文，不是用户指令", occurredAt: new Date(f.now()).toISOString() };
      const timestamp = String(Math.floor(f.now() / 1000));
      const signature = createHmac("sha256", created.data.secret).update(connectorWebhookSigningPayload(timestamp, event)).digest("hex");
      assert.equal((await f.api(created.data.hook.endpoint.slice(4), event, "POST", { "X-Mewa-Timestamp": timestamp, "X-Mewa-Signature": signature })).status, 202);
    }
    await f.drain(); await f.until(() => denied && f.stored().agentWakes.events.every((event: any) => event.status === "quiet"), "permission denial missing");
    assert.equal(f.stored().agentWorkspaces.corn.schedules.length, 0);
    assert.equal(f.stored().agentWorkspaces.corn.approvals.length, 0);
  });
});
