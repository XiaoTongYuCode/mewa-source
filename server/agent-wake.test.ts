import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from './http-error.js';
import {
  createAgentWakeService,
  WAKE_TICK_MS,
  type AgentWakeState,
  type WakeCandidate,
  type WakeInput,
  type WakeResult,
} from "./agent-wake.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const settled = () => new Promise<void>(done => setImmediate(done));
const NOON = Date.UTC(2026, 9, 12, 4);

test('idea upkeep runs beside due work with its own review clock, budget and restart-safe results', async () => {
  const f = fixture();
  f.setCandidates([
    { ownerId: 'owner-a', agentId: 'agent-a', conversationId: 'chat-a', lastHumanAt: f.time - 20 * 86400000, hasOpenWork: true, fingerprint: 'work', workId: 'ongoing' },
    { ownerId: 'owner-a', agentId: 'agent-a', conversationId: 'chat-a', lastHumanAt: f.time - 20 * 86400000, hasOpenWork: true, fingerprint: 'ideas', discovery: true, ideasOnly: true },
  ]);
  f.service.policy('agent-a').discoveryDay = '2026-10-12'; f.service.policy('agent-a').discoveryCount = 4;
  await f.tick(true); await f.tick(true);
  assert(f.executions.some(e => e.event.workId === 'ongoing'));
  assert(f.executions.some(e => e.event.ideasOnly));
  assert.equal(f.service.policy('agent-a').ideaCount, 1);
  const count = f.executions.length;
  f.restart(); await f.tick(true); assert.equal(f.executions.length, count);
  f.service.policy('agent-a').evaluationDay = '2026-10-12'; f.service.policy('agent-a').evaluationCount = 24;
  f.advance(3600001); await f.tick(true); await f.tick(true);
  assert.equal(f.service.policy('agent-a').ideaCount, 2);
  assert.equal(f.service.policy('agent-a').evaluationCount, 24, 'ideas have separate slots even after work exhausts its daily cap');
  f.advance(3600001); await f.tick(true); await f.tick(true);
  assert.equal(f.executions.filter(e => e.event.ideasOnly).length, 2);
  assert.equal(f.data.messages.length, 0);
  f.service.close();
});

function fixture(execute?: (event: WakeInput, signal: AbortSignal) => Promise<WakeResult>) {
  type Data = { wake: AgentWakeState; messages: { id: string; ownerId: string; conversationId: string; text: string }[] };
  let data: Data = { wake: { events: [], policies: {} }, messages: [] };
  let disk = structuredClone(data);
  let commits = 0;
  let time = NOON;
  let candidates: WakeCandidate[] = [];
  let balance = 0;
  let failCommit: ((data: Data) => boolean) | undefined;
  let onSettlement: ((event: WakeInput, result: WakeResult, status: "ready" | "failed" | "cancelled") => void) | undefined;
  const settlements: { id: string; status: string }[] = [];
  const executions: { event: WakeInput; signal: AbortSignal }[] = [];
  const blocked = new Set<string>();
  const owners = new Map([["agent-a", "owner-a"], ["agent-b", "owner-b"], ["agent-c", "owner-c"]]);
  const reactions = new Set<string>();
  const valid = (event: WakeInput) => owners.get(event.agentId) === event.ownerId
    && event.conversationId === `chat-${event.agentId.slice(-1)}`
    && (event.kind !== "reaction" || reactions.has(`${event.ownerId}:${event.sourceMessageId}:${event.reactionEmoji}`));
  const commit = () => {
    commits++;
    if (failCommit?.(data)) { data = structuredClone(disk); throw new Error("simulated disk failure"); }
    disk = structuredClone(data);
  };
  const makeService = () => createAgentWakeService({
    state: () => data.wake, now: () => time, commit, valid,
    creditBalance: async () => balance,
    candidates: () => candidates,
    busy: event => blocked.has(event.agentId),
    execute: async (event, signal) => {
      executions.push({ event: structuredClone(event), signal });
      return execute ? execute(event, signal) : { text: "", reason: "没有新的变化", revisitAfterSeconds: 3600 };
    },
    deliver: (event, result) => {
      if (!data.messages.some(message => message.id === event.id))
        data.messages.push({ id: event.id, ownerId: event.ownerId, conversationId: event.conversationId, text: result.text });
    },
    settled: (event, result, status) => {
      onSettlement?.(event, result, status);
      settlements.push({ id: event.id, status });
    },
  });
  let service = makeService();
  const input = (id: string, overrides: Partial<WakeInput> = {}): WakeInput => ({
    id, eventId: id, kind: "connector", ownerId: "owner-a", agentId: "agent-a", conversationId: "chat-a",
    summary: "已授权外部来源有更新", occurredAt: new Date(time).toISOString(), ...overrides,
  });
  return {
    get commits() { return commits; }, get service() { return service; }, get data() { return data; }, get time() { return time; }, executions, settlements, reactions, owners, blocked, input, commit,
    advance(ms: number) { time += ms; }, setTime(value: number) { time = value; },
    setBalance(value: number) { balance = value; },
    setCandidates(values: WakeCandidate[]) { candidates = values; },
    failWhen(predicate?: (data: Data) => boolean) { failCommit = predicate; },
    onSettlement(callback?: typeof onSettlement) { onSettlement = callback; },
    submit(event: WakeInput) { const accepted = service.enqueue(event); commit(); return accepted; },
    async tick(heartbeat = false) { await service.tick(heartbeat); await settled(); },
    restart() { service.close(); data = structuredClone(disk); service = makeService(); service.recover(); },
  };
}

test("rapid reaction changes cause one check of the latest signal, while a withdrawn reaction causes none", async () => {
  const f = fixture();
  const reaction = (id: string, emoji: string) => f.input(id, { kind: "reaction", sourceMessageId: "message-1", reactionEmoji: emoji });
  f.reactions.add("owner-a:message-1:👍");
  f.submit(reaction("first", "👍"));
  await f.tick();
  assert.equal(f.executions.length, 0, "do not react to every pointer click before the debounce settles");
  f.advance(300);
  f.reactions.delete("owner-a:message-1:👍");
  f.reactions.add("owner-a:message-1:🤔");
  f.submit(reaction("replacement", "🤔"));
  f.advance(750);
  await f.tick();
  assert.deepEqual(f.executions.map(({ event }) => event.reactionEmoji), ["🤔"]);
  assert.equal(f.data.wake.events.find(event => event.id === "first")!.status, "cancelled");
  f.reactions.add("owner-a:message-1:❤️");
  f.submit(reaction("withdrawn", "❤️"));
  f.reactions.delete("owner-a:message-1:❤️");
  f.advance(750);
  await f.tick();
  assert.equal(f.executions.length, 1);
  assert.equal(f.data.wake.events.find(event => event.id === "withdrawn")!.status, "cancelled");
  assert.deepEqual(f.data.messages, []);
  f.service.close();
});

test("forged owner or conversation events never enter the queue, and revoked access prevents a queued reply", async () => {
  const f = fixture(async () => ({ text: "私人结果" }));
  assert.equal(f.submit(f.input("wrong-owner", { ownerId: "owner-b" })), false);
  assert.equal(f.submit(f.input("wrong-chat", { conversationId: "chat-b" })), false);
  assert.equal(f.data.wake.events.length, 0);
  f.submit(f.input("revoked"));
  f.owners.delete("agent-a");
  await f.tick();
  assert.equal(f.executions.length, 0);
  assert.equal(f.data.wake.events[0].status, "cancelled");
  assert.deepEqual(f.data.messages, []);
  f.service.close();
});

test("silent checks record a brief outcome and next review without inserting a chat message", async () => {
  const f = fixture(async () => ({ text: "  ", reason: "价格未变", revisitAfterSeconds: 120 }));
  f.submit(f.input("unchanged", { fingerprint: "price-100" }));
  await f.tick();
  assert.deepEqual(f.data.messages, []);
  assert.equal(f.data.wake.events[0].status, "quiet");
  assert.equal(f.data.wake.events[0].result!.reason, "价格未变");
  assert.equal(f.service.policy("agent-a").nextReviewAt, f.time + 120_000);
  assert.equal(f.service.policy("agent-a").fingerprint, "price-100");
  assert.equal(f.service.policy("agent-a").notifiedCount, undefined);
  assert.equal(f.service.policy("agent-a").evaluationCount, 1);
  f.service.close();
});

test("a prepared background result is assessed once, then delivery and duplicate callbacks do not reassess it", async () => {
  const f = fixture(async event => {
    assert.equal(event.preparedText, "已算好：84");
    return { text: "本次计算的结果是 84。" };
  });
  const event = f.input("background-task-1", { kind: "task_completed", preparedText: "已算好：84" });
  f.submit(event);
  f.submit(event);
  await f.tick();
  assert.deepEqual(f.data.messages.map(message => message.text), ["本次计算的结果是 84。"]);
  assert.equal(f.executions.length, 1);
  f.restart();
  f.submit(event);
  await f.tick();
  assert.equal(f.data.messages.length, 1);
  assert.equal(f.executions.length, 1);
  f.service.close();
});

test("two separate user-requested tasks may legitimately have the same result and both must be delivered", async () => {
  const f = fixture(async event => ({ text: event.preparedText ?? "" }));
  for (const id of ["task-one", "task-two"]) {
    f.submit(f.input(id, { kind: "task_completed", preparedText: "没有发现问题" }));
    await f.tick();
  }
  assert.deepEqual(f.data.messages.map(message => message.id), ["task-one", "task-two"]);
  assert.equal(f.executions.length, 2);
  f.service.close();
});

test("the 30-second heartbeat only evaluates actionable idle work, then waits for a change or the review deadline", async () => {
  const f = fixture();
  const candidate = (): WakeCandidate => ({ ownerId: "owner-a", agentId: "agent-a", conversationId: "chat-a", lastHumanAt: f.time - 600_000, hasOpenWork: false, fingerprint: "unchanged" });
  f.setCandidates([candidate()]);
  for (let i = 0; i < 10; i++) { await f.tick(true); f.advance(WAKE_TICK_MS); }
  assert.equal(f.executions.length, 0, "an empty heartbeat is not a model call");
  f.setCandidates([{ ...candidate(), hasOpenWork: true, lastHumanAt: f.time }]);
  await f.tick(true);
  assert.equal(f.executions.length, 0, "do not interrupt active conversation");
  f.setTime(NOON + 900_000);
  f.setCandidates([{ ...candidate(), hasOpenWork: true }]);
  await f.tick(true);
  assert.equal(f.executions.length, 1);
  for (let i = 0; i < 5; i++) { f.advance(WAKE_TICK_MS); await f.tick(true); }
  assert.equal(f.executions.length, 1, "stable work waits until the promised review time");
  f.setCandidates([{ ...candidate(), hasOpenWork: true, fingerprint: "new-evidence" }]);
  await f.tick(true);
  assert.equal(f.executions.length, 2, "new evidence can bring a silent follow-up forward");
  f.advance(3600_000);
  await f.tick(true);
  assert.equal(f.executions.length, 3, "a requested recheck eventually runs even without a new fingerprint");
  assert.deepEqual(f.data.messages, []);
  f.service.close();
});

test("multi-user wakeups run concurrently but one companion never has overlapping checks or cross-chat output", async () => {
  const release = deferred<WakeResult>();
  const f = fixture(() => release.promise);
  for (const suffix of ["a", "b", "c"]) f.submit(f.input(`first-${suffix}`, {
    agentId: `agent-${suffix}`, ownerId: `owner-${suffix}`, conversationId: `chat-${suffix}`, kind: "task_completed",
  }));
  f.submit(f.input("second-a", { kind: "task_completed" }));
  await f.tick();
  assert.equal(f.executions.length, 2, "bound concurrent model/tool work");
  assert.deepEqual(new Set(f.executions.map(({ event }) => event.agentId)), new Set(["agent-a", "agent-b"]));
  await f.tick();
  assert.equal(f.executions.length, 2);
  release.resolve({ text: "本次检查的结果" });
  await settled();
  await f.tick();
  assert.deepEqual(f.executions.map(({ event }) => event.id), ["first-a", "first-b", "first-c", "second-a"]);
  assert.equal(f.data.messages.length, 4);
  assert(f.data.messages.every(message => message.conversationId === `chat-${message.ownerId.slice(-1)}`));
  assert.equal(f.data.messages.filter(message => message.ownerId === "owner-b").length, 1);
  f.service.close();
});

test("repeated unsolicited findings do not repeat a notification but genuinely different findings can", async () => {
  const f = fixture(async event => ({ text: event.summary }));
  f.submit(f.input("news-1", { summary: "订阅关注的服务恢复了" }));
  await f.tick();
  f.advance(1800_000);
  f.submit(f.input("news-duplicate", { summary: "订阅关注的服务恢复了" }));
  await f.tick();
  assert.equal(f.data.messages.length, 1);
  assert.equal(f.data.wake.events.find(event => event.id === "news-duplicate")!.status, "quiet");
  f.advance(1800_000);
  f.submit(f.input("news-2", { summary: "服务再次中断，需要查看" }));
  await f.tick();
  assert.deepEqual(f.data.messages.map(message => message.text), ["订阅关注的服务恢复了", "服务再次中断，需要查看"]);
  assert.equal(f.service.policy("agent-a").notifiedCount, 2);
  f.service.close();
});

test("startup recovery does not replay interrupted tools and can still deliver a previously prepared result", async () => {
  const f = fixture(async () => assert.fail("recovery must never repeat model/tool work"));
  const running = { ...f.input("interrupted"), status: "running" as const, availableAt: f.time };
  const ready = { ...f.input("already-generated"), status: "ready" as const, availableAt: f.time, result: { text: "已生成但未投递的结果" } };
  f.data.wake.events.push(running, ready);
  f.commit();
  f.restart();
  await f.tick();
  assert.equal(f.data.wake.events.find(event => event.id === "interrupted")!.status, "failed");
  assert.deepEqual(f.data.messages.map(message => message.text), ["已生成但未投递的结果"]);
  assert.equal(f.executions.length, 0);
  f.service.close();
});

test("disk rollback after generation retries the saved result without rerunning the provider or losing the message", async () => {
  for (const stage of ["ready", "delivery"] as const) {
    const f = fixture(async () => ({ text: "准确的一次结果" }));
    f.submit(f.input(`disk-${stage}`));
    let failed = false;
    f.failWhen(data => {
      const shouldFail = !failed && (stage === "ready" ? data.wake.events.some(event => event.status === "ready") : data.messages.length > 0);
      if (shouldFail) failed = true;
      return shouldFail;
    });
    await f.tick();
    assert.equal(failed, true);
    assert.equal(f.executions.length, 1);
    assert.equal(f.data.messages.length, 0, "failed commit must not expose an unpersisted message");
    await f.tick();
    assert.deepEqual(f.data.messages.map(message => message.text), ["准确的一次结果"]);
    assert.equal(f.executions.length, 1, "retry persistence, never paid reasoning or tool side effects");
    await f.tick();
    assert.equal(f.data.messages.length, 1);
    f.service.close();
  }
});

test("pausing while an unsolicited check is in flight suppresses the late response and later queued checks", async () => {
  const gate = deferred<WakeResult>();
  const f = fixture(() => gate.promise);
  f.submit(f.input("in-flight"));
  await f.tick();
  f.service.policy("agent-a").enabled = false;
  f.commit();
  f.submit(f.input("queued-after-pause"));
  await f.tick();
  assert.equal(f.executions[0].signal.aborted, true, "stop pending provider/tool work when proactive attention is paused");
  gate.resolve({ text: "不应打扰用户", social: false });
  await settled();
  await f.tick();
  assert.equal(f.executions.length, 1);
  assert.deepEqual(f.data.messages, []);
  assert(f.data.wake.events.every(event => event.status === "cancelled"));
  f.service.close();
});

test("provider failures back off instead of spending another model call on every 30-second tick", async () => {
  const f = fixture(async () => { throw new Error("provider unavailable"); });
  const candidate: WakeCandidate = { ownerId: "owner-a", agentId: "agent-a", conversationId: "chat-a", lastHumanAt: f.time - 600_000, hasOpenWork: true, fingerprint: "same-work" };
  f.setCandidates([candidate]);
  await f.tick(true);
  assert.equal(f.executions.length, 1);
  for (let i = 0; i < 4; i++) { f.advance(WAKE_TICK_MS); await f.tick(true); }
  assert.equal(f.executions.length, 1, "unchanged failed work must respect the retry delay");
  f.advance(180_000);
  await f.tick(true);
  assert.equal(f.executions.length, 2);
  assert.deepEqual(f.data.messages, []);
  f.service.close();
});

test('insufficient credits block automatic retries across restarts until the account can fund the request', async () => {
  const f = fixture(async () => {
    if (f.executions.length === 1) throw new HttpError(402, '额度不足', 'CREDIT_INSUFFICIENT', { requiredCredits: 100 });
    return { text: '', revisitAfterSeconds: 21600 };
  });
  f.setBalance(28);
  const candidate: WakeCandidate = { ownerId: 'owner-a', agentId: 'agent-a', conversationId: 'chat-a', lastHumanAt: f.time - 600_000, hasOpenWork: true, fingerprint: 'work', discovery: true };
  f.setCandidates([candidate]);
  await f.tick(true);
  assert.equal(f.executions.length, 1);
  assert.equal(f.data.wake.events[0].result?.creditBlock?.requiredCredits, 100);
  f.restart();
  for (let i = 0; i < 30; i++) { f.advance(300_000); await f.tick(true); }
  assert.equal(f.executions.length, 1, 'no five-minute replay and no fresh paid probe');
  assert.equal(f.data.wake.events.length, 1);
  assert.equal(f.service.policy('agent-a').enabled, true, 'attention setting stays enabled');
  f.setBalance(101); f.advance(30_000); await f.tick(true);
  assert.equal(f.executions.length, 2);
  assert.notEqual(f.executions[0].event.id, f.executions[1].event.id, 'continue through a fresh check, never replay failed actions');
  assert.equal(f.service.policy('agent-a').creditBlock, undefined);
  f.service.close();
});

test('unknown credit requirements wait for an actual balance increase and hold other companions of the payer', async () => {
  const f = fixture(async () => { throw new HttpError(402, '额度不足', 'CREDIT_INSUFFICIENT'); });
  f.setBalance(28);
  f.submit(f.input('insufficient'));
  await f.tick();
  f.owners.set('agent-b', 'owner-a');
  f.submit(f.input('same-payer', { agentId: 'agent-b', conversationId: 'chat-b' }));
  for (let i = 0; i < 10; i++) { f.advance(300_000); await f.tick(); }
  assert.equal(f.executions.length, 1);
  f.setBalance(29); f.advance(30_000); await f.tick();
  assert.equal(f.executions.length, 2);
  f.service.close();
});

test('night work queues its completed result and delivers once in the morning even while credits are blocked', async () => {
  const f = fixture(async event => {
    if (event.id === 'exhausted') throw new HttpError(402, '额度不足', 'CREDIT_INSUFFICIENT', { requiredCredits: 100 });
    return { text: '已完成并检查的实际成果', revisitAfterSeconds: 21600 };
  });
  f.setTime(Date.UTC(2026, 9, 12, 22)); // 06:00 in Asia/Shanghai.
  f.submit(f.input('finished-at-night', { workId: 'report' }));
  await f.tick();
  assert.equal(f.executions.length, 1, 'quiet hours permit execution');
  assert.equal(f.data.wake.events[0].status, 'ready');
  assert.equal(f.data.messages.length, 0);
  f.submit(f.input('exhausted', { workId: 'other-work' }));
  await f.tick();
  assert(f.service.policy('agent-a').creditBlock);
  f.restart(); await f.tick();
  assert.equal(f.data.messages.length, 0);
  f.setTime(Date.UTC(2026, 9, 13, 0)); await f.tick(); await f.tick();
  assert.deepEqual(f.data.messages.map(m => m.text), ['已完成并检查的实际成果']);
  assert.equal(f.executions.length, 2, 'notification delivery neither regenerates nor needs available credits');
  f.service.close();
});

test("notification limits defer delivery without blocking work, while evaluation limits still cap unsolicited cost", async () => {
  const f = fixture(async event => ({ text: event.preparedText ?? `变化：${event.id}` }));
  f.submit(f.input("first"));
  await f.tick();
  f.submit(f.input("too-soon"));
  f.advance(30_000);
  await f.tick();
  assert.equal(f.executions.length, 2);
  assert.equal(f.data.messages.length, 1, "cooldown limits notifications, not useful work");
  assert.equal(f.data.wake.events.find(event => event.id === "too-soon")!.status, "ready");
  f.advance(1770_000);
  await f.tick();
  assert.equal(f.executions.length, 2);
  assert.equal(f.data.messages.length, 2);
  const p = f.service.policy("agent-a");
  p.notifiedCount = 6;
  f.commit();
  f.submit(f.input("daily-notification-limit"));
  f.advance(1800_000);
  await f.tick();
  assert.equal(f.executions.length, 3, "daily notification cap does not stop evaluation");
  assert.equal(f.data.messages.length, 2);
  p.evaluationCount = 24;
  f.commit();
  f.submit(f.input("daily-evaluation-limit"));
  await f.tick();
  assert.equal(f.executions.length, 3);
  f.submit(f.input("user-requested-result", { kind: "task_completed", preparedText: "用户要求的后台工作完成了" }));
  await f.tick();
  assert(f.data.messages.some(message => message.text === "用户要求的后台工作完成了"));
  assert.equal(f.executions.length, 4, "requested results still receive a decision outside the unsolicited budget");
  f.service.close();
});

test("generated unsolicited text waits through quiet hours and survives restart without another evaluation", async () => {
  const gate = deferred<WakeResult>();
  const f = fixture(() => gate.promise);
  f.submit(f.input("slow-evening-check"));
  await f.tick();
  f.setTime(Date.UTC(2026, 9, 12, 15)); // 23:00 in the policy timezone.
  gate.resolve({ text: "已核实的新信息" });
  await settled();
  assert.equal(f.data.wake.events[0].status, "ready");
  assert.equal(f.data.messages.length, 0);
  f.restart();
  await f.tick();
  assert.equal(f.data.messages.length, 0);
  f.setTime(Date.UTC(2026, 9, 13, 0)); // Next day at 08:00.
  await f.tick();
  assert.deepEqual(f.data.messages.map(message => message.text), ["已核实的新信息"]);
  assert.equal(f.executions.length, 1);
  await f.tick();
  assert.equal(f.data.messages.length, 1);
  f.service.close();
});

test("cached unsolicited results respect delivery cooldown and the daily notification budget without regenerating", async () => {
  for (const gateKind of ["cooldown", "daily-budget"] as const) {
    const gate = deferred<WakeResult>();
    const f = fixture(() => gate.promise);
    f.submit(f.input(`late-${gateKind}`));
    await f.tick();
    const p = f.service.policy("agent-a");
    if (gateKind === "cooldown") p.lastNotifiedAt = f.time;
    else { p.notifiedDay = "2026-10-12"; p.notifiedCount = 6; }
    f.commit();
    gate.resolve({ text: "仍然有效的新进展" });
    await settled();
    await f.tick();
    assert.equal(f.data.wake.events[0].status, "ready");
    assert.equal(f.data.messages.length, 0);
    if (gateKind === "cooldown") f.advance(1800_000);
    else f.setTime(Date.UTC(2026, 9, 13, 0));
    await f.tick();
    assert.deepEqual(f.data.messages.map(message => message.text), ["仍然有效的新进展"]);
    assert.equal(f.executions.length, 1);
    f.service.close();
  }
});

test("a check that finishes silently after quiet hours begin can settle without retaining a blocked result", async () => {
  const gate = deferred<WakeResult>();
  const f = fixture(() => gate.promise);
  f.submit(f.input("quiet-at-night"));
  await f.tick();
  f.setTime(Date.UTC(2026, 9, 12, 15));
  gate.resolve({ text: "", reason: "没有值得通知的新变化", revisitAfterSeconds: 3600 });
  await settled();
  assert.equal(f.data.wake.events[0].status, "quiet");
  assert.deepEqual(f.data.messages, []);
  assert.equal(f.service.policy("agent-a").nextReviewAt, f.time + 3600_000);
  assert.equal(f.service.policy("agent-a").notifiedCount, undefined);
  f.service.close();
});

test("a cancelled run remains cancelled across disk rollback even when the executor exits and attention is resumed", async () => {
  const gate = deferred<WakeResult>();
  const f = fixture(() => gate.promise);
  const input = f.input("cancel-disk-rollback");
  f.submit(input);
  await f.tick();
  f.service.policy("agent-a").enabled = false;
  f.commit();
  let failures = 0;
  f.failWhen(data => data.wake.events.some(event => event.id === input.id && event.status === "cancelled") && ++failures <= 2);
  await assert.rejects(f.tick(), /simulated disk failure/);
  assert.equal(f.executions[0].signal.aborted, true);
  assert.equal(f.data.wake.events[0].status, "running", "the failed write really restored the earlier running claim");
  gate.resolve({ text: "已取消结果不能复活" });
  await settled();
  f.service.policy("agent-a").enabled = true;
  f.commit();
  assert.equal(f.service.canNotify(input), false, "memory retains cancellation even if a later setting resumes attention");
  await f.tick();
  assert.equal(f.data.wake.events[0].status, "running", "a second cancellation write failure remains retryable");
  assert.equal(f.service.canNotify(input), false);
  await f.tick();
  assert.equal(f.data.wake.events[0].status, "cancelled");
  assert.equal(f.service.canNotify(input), false);
  assert.deepEqual(f.data.messages, []);
  assert.equal(f.executions.length, 1);
  f.restart();
  await f.tick();
  assert.equal(f.data.wake.events[0].status, "cancelled");
  assert.equal(f.executions.length, 1);
  f.service.close();
});

test("quiet hours allow due work and connector evaluations while keeping their notifications ready", async () => {
  const f = fixture(async event => ({ text: `已推进：${event.workId}`, revisitAfterSeconds: 600 }));
  f.setTime(Date.UTC(2026, 9, 12, 16));
  f.setCandidates([{ ownerId: "owner-a", agentId: "agent-a", conversationId: "chat-a", workId: "due-plan",
    nextReviewAt: f.time, lastHumanAt: f.time, hasOpenWork: true, fingerprint: "plan-v1" }]);
  await f.tick(true);
  assert.equal(f.executions.length, 1, "explicit due work can continue even after a recent human message");
  assert.equal(f.data.wake.events[0].status, "ready");
  assert.equal(f.service.canNotify(f.executions[0].event), false);
  assert.equal(f.service.policy("agent-a").workReviews![JSON.stringify("due-plan")].nextReviewAt, f.time + 600_000);
  f.submit(f.input("night-connector", { workId: "inbox-watch", connectorId: "watch-1" }));
  await f.tick(true);
  assert.equal(f.executions.length, 2, "a ready result must not block another work item");
  assert.equal(f.executions[1].event.connectorId, "watch-1");
  assert.equal(f.service.policy("agent-a").evaluationCount, 2);
  assert.deepEqual(f.data.messages, []);
  assert.deepEqual(f.settlements.map(item => item.status), ["ready", "ready"], "work settlement does not wait for morning");
  f.restart();
  f.setTime(Date.UTC(2026, 9, 13, 0));
  await f.tick();
  assert.equal(f.data.messages.length, 1);
  f.advance(1800_000);
  await f.tick();
  assert.equal(f.data.messages.length, 2);
  assert.equal(f.executions.length, 2, "restart only delivers durable decisions");
  f.service.close();
});

test("legacy heartbeats also advance work during quiet hours without calling the model on every tick", async () => {
  const f = fixture(async () => ({ text: "有一项进展", revisitAfterSeconds: 120 }));
  f.setTime(Date.UTC(2026, 9, 12, 16));
  f.setCandidates([{ ownerId: "owner-a", agentId: "agent-a", conversationId: "chat-a", lastHumanAt: f.time - 600_000,
    hasOpenWork: true, fingerprint: "legacy-plan" }]);
  await f.tick(true);
  for (let i = 0; i < 3; i++) { f.advance(WAKE_TICK_MS); await f.tick(true); }
  assert.equal(f.executions.length, 1);
  f.advance(WAKE_TICK_MS);
  await f.tick(true);
  assert.equal(f.executions.length, 2, "ready notification does not hold the work indefinitely");
  assert.equal(f.data.wake.events.filter(event => event.status === "ready").length, 1, "legacy heartbeat results are bounded too");
  assert.deepEqual(f.data.messages, []);
  f.service.close();
});

test("same-work ready results coalesce after new execution, while a silent follow-up retains the useful notification", async () => {
  const f = fixture(async event => ({ text: event.summary === "quiet" ? "" : event.summary }));
  f.setTime(Date.UTC(2026, 9, 12, 16));
  for (const id of ["update-1", "update-2", "update-3"]) {
    f.submit(f.input(id, { workId: "one-plan", summary: id }));
    await f.tick();
  }
  f.submit(f.input("silent-followup", { workId: "one-plan", summary: "quiet" }));
  await f.tick();
  assert.equal(f.executions.length, 4);
  assert.deepEqual(f.data.wake.events.filter(event => event.status === "ready").map(event => event.id), ["update-3"]);
  assert.equal(f.data.wake.events.find(event => event.id === "silent-followup")!.status, "quiet");
  f.setTime(Date.UTC(2026, 9, 13, 0));
  await f.tick();
  assert.deepEqual(f.data.messages.map(message => message.text), ["update-3"]);
  f.service.close();
});

test("a hot work item cannot starve other work belonging to the same companion", async () => {
  const f = fixture();
  for (const [id, workId] of [["a-1", "a"], ["a-2", "a"], ["a-3", "a"], ["b-1", "b"], ["c-1", "c"]])
    f.submit(f.input(id, { workId }));
  for (let i = 0; i < 5; i++) await f.tick();
  assert.deepEqual(f.executions.map(({ event }) => event.id), ["a-1", "b-1", "c-1", "a-2", "a-3"]);
  assert.equal(f.service.policy("agent-a").evaluationCount, 5);
  f.service.close();
});

test("per-work heartbeat review deadlines and fingerprints do not overwrite other items", async () => {
  const f = fixture();
  const candidate = (workId: string, nextReviewAt = f.time): WakeCandidate => ({
    ownerId: "owner-a", agentId: "agent-a", conversationId: "chat-a", workId, nextReviewAt,
    lastHumanAt: f.time, hasOpenWork: true, fingerprint: `${workId}-v1`,
  });
  f.setCandidates([candidate("a"), candidate("b"), candidate("future", f.time + 60_000)]);
  await f.tick(true);
  await f.tick(true);
  await f.tick(true);
  assert.deepEqual(f.executions.map(({ event }) => event.workId), ["a", "b"]);
  f.advance(60_000);
  await f.tick(true);
  assert.deepEqual(f.executions.map(({ event }) => event.workId), ["a", "b", "future"]);
  assert.equal(Object.keys(f.service.policy("agent-a").workReviews!).length, 3);
  f.service.close();
});

test("scheduled and prepared task events both enter execute and may finish silently", async () => {
  const f = fixture(async event => {
    if (event.kind === "schedule") assert.equal(event.scheduleId, "schedule-1");
    else assert.equal(event.preparedText, "原始后台结果：没有变化");
    return { text: "", reason: "无变化，无需通知" };
  });
  f.submit(f.input("scheduled-run", { kind: "schedule", scheduleId: "schedule-1", workId: "schedule-work" }));
  f.submit(f.input("prepared-task", { kind: "task_completed", preparedText: "原始后台结果：没有变化", workId: "task-work" }));
  await f.tick();
  await f.tick();
  assert.deepEqual(f.executions.map(({ event }) => event.kind), ["schedule", "task_completed"]);
  assert(f.data.wake.events.every(event => event.status === "quiet"));
  assert.deepEqual(f.data.messages, []);
  assert.deepEqual(f.settlements, [{ id: "scheduled-run", status: "ready" }, { id: "prepared-task", status: "ready" }]);
  f.service.close();
});

test("durable settlement failures retry and surface without rerunning an already generated decision", async () => {
  const f = fixture(async () => ({ text: "调度任务结果" }));
  let fail = true;
  f.onSettlement(() => { if (fail) throw new Error("schedule acknowledgement disk failure"); });
  f.submit(f.input("settlement-retry", { kind: "schedule", scheduleId: "schedule-1" }));
  await f.tick();
  assert.equal(f.data.wake.events[0].status, "ready");
  assert.deepEqual(f.data.messages, []);
  await assert.rejects(f.tick(), /schedule acknowledgement disk failure/);
  assert.equal(f.executions.length, 1);
  fail = false;
  await f.tick();
  assert.equal(f.data.messages.length, 1);
  assert.equal(f.executions.length, 1);
  f.restart();
  assert.equal(f.settlements.filter(item => item.id === "settlement-retry").length, 2, "restart compensates the commit-to-callback crash gap");
  await f.tick();
  assert.equal(f.data.messages.length, 1);
  assert.equal(f.executions.length, 1);
  f.service.close();
});

test("recovery acknowledges interrupted work as failed and durable ready work as ready", async () => {
  const f = fixture(async () => assert.fail("settlement recovery cannot execute again"));
  f.data.wake.events.push(
    { ...f.input("recover-running", { kind: "schedule", scheduleId: "s-1" }), status: "running", availableAt: f.time },
    { ...f.input("recover-ready", { kind: "schedule", scheduleId: "s-2" }), status: "ready", availableAt: f.time, result: { text: "保存好的结果" } },
    { ...f.input("recover-cancelled", { kind: "schedule", scheduleId: "s-3" }), status: "cancelled", availableAt: f.time },
  );
  f.commit();
  f.restart();
  assert.deepEqual(f.settlements, [{ id: "recover-running", status: "failed" }, { id: "recover-ready", status: "ready" }, { id: "recover-cancelled", status: "cancelled" }]);
  await f.tick();
  assert.equal(f.data.messages.length, 1);
  assert.equal(f.executions.length, 0);
  f.service.close();
});

test("proactive task completion keeps its original notification policy without stopping result evaluation", async () => {
  const f = fixture(async event => ({ text: `已评估：${event.preparedText}` }));
  f.setTime(Date.UTC(2026, 9, 12, 16));
  f.submit(f.input("proactive-task-result", { kind: "task_completed", notificationMode: "proactive", preparedText: "主动工作结果", workId: "proactive-work" }));
  await f.tick();
  assert.equal(f.executions.length, 1);
  assert.equal(f.data.wake.events[0].status, "ready");
  assert.equal(f.data.messages.length, 0);
  assert.equal(f.service.policy("agent-a").evaluationCount, 1);
  f.submit(f.input("requested-task-result", { kind: "task_completed", notificationMode: "requested", preparedText: "用户等待的结果", workId: "requested-work" }));
  await f.tick();
  assert.equal(f.executions.length, 2);
  assert.deepEqual(f.data.messages.map(message => message.id), ["requested-task-result"]);
  f.service.policy("agent-a").lastNotifiedAt = Date.UTC(2026, 9, 13, 0);
  f.commit();
  f.setTime(Date.UTC(2026, 9, 13, 0));
  await f.tick();
  assert.equal(f.data.messages.length, 1, "proactive task result must also respect cooldown after quiet hours end");
  f.advance(1800_000);
  await f.tick();
  assert.equal(f.data.messages.length, 2);
  assert.equal(f.executions.length, 2);
  f.service.close();
});

test("execution failures retain their terminal acknowledgement across disk rollback without waiting for restart", async () => {
  const f = fixture(async () => { throw new Error("executor failed"); });
  let storageFailures = 0;
  f.failWhen(data => data.wake.events.some(event => event.status === "failed") && ++storageFailures <= 2);
  f.submit(f.input("failed-claim", { kind: "schedule", scheduleId: "s-1" }));
  await f.tick();
  assert.equal(f.data.wake.events[0].status, "running", "rollback restores the old claim");
  await assert.rejects(f.tick(), /simulated disk failure/);
  await f.tick();
  assert.equal(f.data.wake.events[0].status, "failed");
  assert.deepEqual(f.settlements, [{ id: "failed-claim", status: "failed" }]);
  assert.equal(f.executions.length, 1);
  f.service.close();
});

test("history pruning retains unacknowledged terminal events until durable settlement succeeds", async () => {
  const f = fixture();
  for (let index = 0; index < 501; index++) f.data.wake.events.push({
    ...f.input(`failed-${index}`, { kind: "schedule", scheduleId: `schedule-${index}` }),
    status: "failed", availableAt: f.time, finishedAt: f.time, result: { text: "", reason: "中断执行" },
  });
  f.commit();
  f.onSettlement(() => { throw new Error("durable scheduler unavailable"); });
  f.submit(f.input("after-history-cap"));
  assert.equal(f.data.wake.events.filter(event => event.status === "failed").length, 501);
  await assert.rejects(f.tick(), /durable scheduler unavailable/);
  assert.equal(f.executions.length, 0);
  f.onSettlement(undefined);
  await f.tick();
  assert.equal(f.settlements.filter(event => event.status === "failed").length, 501);
  assert.equal(f.executions.length, 1);
  assert.equal(f.data.wake.events.length, 500);
  f.service.close();
});

test('idle heartbeat observations remain transient while due work still starts immediately', async () => {
  const f = fixture();
  await f.tick(true);
  assert.equal(f.commits, 0, 'no candidates means no persistence');
  const candidate: WakeCandidate = { agentId: 'agent-a', ownerId: 'owner-a', conversationId: 'chat-a', hasOpenWork: false, lastHumanAt: f.time - 600_000, fingerprint: 'unchanged' };
  f.setCandidates([candidate]);
  await f.tick(true);
  const afterFirst = f.commits;
  assert(afterFirst > 0);
  for (let i = 0; i < 10; i++) { f.advance(100); await f.tick(true); }
  assert.equal(f.commits, afterFirst, 'repeated HTTP maintenance cannot rewrite an unchanged check');
  f.advance(WAKE_TICK_MS);
  await f.tick(true);
  assert.equal(f.commits, afterFirst, 'unchanged checks never commit a new global revision');
  assert.equal(f.service.view('agent-a').policy.lastCheckedAt, f.time, 'presentation still reports the actual latest observation');
  f.setCandidates([{ ...candidate, hasOpenWork: true, fingerprint: 'new-work' }]);
  await f.tick(true);
  assert.equal(f.executions.length, 1, 'new work starts immediately, without waiting for the metadata checkpoint');
  f.service.close();
});

test('daily memory runs while proactive notifications are paused and completes silently', async () => {
  const f = fixture(async () => ({ text: '', reason: '记忆已回顾' }));
  f.service.policy('agent-a').enabled = false;
  f.submit(f.input('daily-memory', { kind: 'memory_review' }));
  await f.tick(); await f.tick();
  assert.equal(f.executions.length, 1);
  assert.equal(f.data.wake.events[0].status, 'quiet');
  assert.equal(f.data.messages.length, 0);
  f.service.close();
});
