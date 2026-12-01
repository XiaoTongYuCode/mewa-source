import test from "node:test";
import assert from "node:assert/strict";
import { compactWork, createAgentWorkService, workDirectory, type AgentWorkScope, type AgentWorkState } from "./agent-work.js";

const own = (ownerId = "alice", sourceKey = "request-1"): AgentWorkScope => ({ ownerId, agentId: `${ownerId}-agent`, conversationId: `${ownerId}-chat`, sourceKey, sourceMessageId: `${ownerId}-message` });
function fixture() {
  let clock = Date.parse("2026-10-12T04:00:00Z"), state: AgentWorkState = { items: [] }, disk = structuredClone(state), fail = false, commits = 0;
  const options = {
    state: () => state, now: () => clock,
    commit() { if (fail) { fail = false; state = structuredClone(disk); throw new Error("disk failed"); } commits++; disk = structuredClone(state); },
  };
  let service = createAgentWorkService(options);
  return { get service() { return service; }, get state() { return state; }, get commits() { return commits; }, now: () => clock,
    restart() { state = structuredClone(disk); service = createAgentWorkService(options); }, advance(ms = 30_000) { clock += ms; }, failNextCommit() { fail = true; },
    create: (scope = own()) => service.create({ title: "持续调研", instruction: "分步骤整理公开资料，等有新结果再继续。" }, scope),
  };
}

test('progress checkpoints survive restart, expose paged evidence only in the correct scope, and preserve the unfinished goal', async () => {
  const f = fixture(), work = f.create();
  const checkpoint = { reason: 'no_progress' as const, summary: '重复查询无新进展，等待新的证据', observations: [{ tool: 'web_fetch', arguments: { url: 'https://example.test' }, result: { text: 'verified evidence' } }] };
  f.service.saveCheckpoint(work.id, own(), 'one-run', checkpoint);
  f.restart();
  const restored = f.service.resolve(work.id, own())!;
  assert.equal(restored.status, 'waiting');
  assert.equal(restored.step, 1);
  assert.equal(restored.completionEvidence, undefined);
  assert.equal(restored.nextReviewAt, new Date(f.now() + 21_600_000).toISOString());
  assert.deepEqual(restored.progressCheckpoint?.observations, checkpoint.observations);
  const read = await f.service.execute('read_work_result', { workId: work.id, field: 'progressCheckpoint' }, own());
  assert.match(String(read.content), /verified evidence/);
  assert.equal((await f.service.execute('read_work_result', { workId: work.id, field: 'progressCheckpoint' }, own('bob'))).code, 'WORK_NOT_FOUND');
});

test("work provenance is server-bound, create retries are idempotent, and all reads isolate owner/agent/chat", async () => {
  const f = fixture(), first = f.create();
  assert.equal(first.step, 1); assert.equal(first.revision, 1); assert.equal(first.status, "active");
  assert.equal(f.create().id, first.id); assert.equal(f.state.items.length, 1);
  const second = f.create(own("bob")); assert.notEqual(second.id, first.id);
  assert.equal(f.service.forScope(own()).length, 1); assert.equal(f.service.forScope(own("bob")).length, 1);
  for (const stranger of [own("bob"), { ...own(), agentId: "other-agent" }, { ...own(), conversationId: "other-chat" }]) {
    assert.equal(f.service.resolve(first.id, stranger), undefined);
    assert.throws(() => f.service.claimStep(first.id, stranger), { code: "WORK_NOT_FOUND" });
    assert.throws(() => f.service.update(first.id, { revision: 1, action: "pause" }, stranger), { code: "WORK_NOT_FOUND" });
  }
  assert.throws(() => f.create({ ...own(), sourceKey: undefined }), { code: "WORK_INVALID_INPUT" });
  const forged = await f.service.execute("create_work", { title: "Wrong", instruction: "Wrong", sourceKey: "forged" }, own("alice", "new-request"));
  assert.equal(forged.code, "WORK_INVALID_INPUT");
  const fetched = await f.service.execute("get_work", { workId: first.id }, own());
  assert(!("sourceKey" in (fetched.work as object))); assert(!("ownerId" in (fetched.work as object)));
  assert.equal(f.service.resolve(first.id, own())!.sourceKey, "request-1");
  const copy = f.service.resolve(first.id, own())!; copy.title = "not persisted"; assert.equal(f.service.resolve(first.id, own())!.title, first.title);
});

test("claims persist the step key before PG submission and survive crash, repeated submission, and link rollback", () => {
  const f = fixture(), work = f.create();
  const first = f.service.claimStep(work.id, own())!;
  assert.equal(first.stepKey, `work:${work.id}:step:1`); assert(f.commits >= 2);
  f.restart();
  const retry = f.service.claimStep(work.id, own())!; assert.equal(retry.stepKey, first.stepKey);
  const before = f.commits; f.service.claimStep(work.id, own()); assert.equal(f.commits, before);
  f.failNextCommit(); assert.throws(() => f.service.linkTask(work.id, own(), { stepKey: first.stepKey, taskId: "pg-task-1" }), /disk failed/);
  assert.equal(f.service.resolve(work.id, own())!.activeTaskId, undefined);
  f.restart(); assert.equal(f.service.claimStep(work.id, own())!.stepKey, first.stepKey);
  const linked = f.service.linkTask(work.id, own(), { stepKey: first.stepKey, taskId: "pg-task-1" });
  assert.equal(linked.activeTaskId, "pg-task-1"); assert.equal(linked.taskHistory.length, 1);
  assert.equal(f.service.claimStep(work.id, own())!.taskId, "pg-task-1");
  assert.equal(f.service.linkTask(work.id, own(), { stepKey: first.stepKey, taskId: "pg-task-1" }).taskHistory.length, 1);
  assert.throws(() => f.service.linkTask(work.id, own(), { stepKey: first.stepKey, taskId: "pg-task-2" }), { code: "WORK_TASK_ACTIVE" });
  assert.throws(() => f.service.update(work.id, { revision: linked.revision, action: "advance" }, own()), { code: "WORK_TASK_ACTIVE" });
  assert.equal(f.service.due(own()).length, 0);
});

test("completed tasks enter waiting for evaluation; only explicit advance starts the next step and evidence completes the work", () => {
  const f = fixture(), work = f.create(), claim = f.service.claimStep(work.id, own())!;
  f.service.linkTask(work.id, own(), { stepKey: claim.stepKey, taskId: "task-1" });
  const waited = f.service.recordTaskResult(work.id, own(), { stepKey: claim.stepKey, taskId: "task-1", status: "completed", result: "第一步完成，只收集了三份资料。", eventId: "result-1" });
  assert.equal(waited.status, "waiting"); assert.equal(waited.nextReviewAt, new Date(f.now()).toISOString()); assert.equal(waited.step, 1);
  assert.equal(waited.activeTaskId, undefined); assert.equal(waited.lastTaskId, "task-1"); assert.equal(waited.taskHistory[0].result, "第一步完成，只收集了三份资料。");
  assert.equal(f.service.claimStep(work.id, own()), undefined); assert.equal(f.service.due(own()).length, 1);
  const repeated = f.service.recordTaskResult(work.id, own(), { stepKey: claim.stepKey, taskId: "task-1", status: "completed", result: "must not overwrite", eventId: "retry-event" });
  assert.equal(repeated.revision, waited.revision); assert.equal(repeated.lastEventId, "result-1");
  assert.throws(() => f.service.update(work.id, { revision: waited.revision, action: "complete" }, own()), { code: "WORK_INVALID_INPUT" });
  const next = f.service.update(work.id, { revision: waited.revision, action: "advance", reason: "继续比较来源差异" }, { ...own(), passive: true });
  assert.equal(next.step, 2); assert.equal(next.status, "active");
  const second = f.service.claimStep(work.id, own())!; assert.equal(second.stepKey, `work:${work.id}:step:2`);
  assert.throws(() => f.service.update(work.id, { revision: second.work.revision, action: "complete", evidence: "still submitting" }, own()), { code: "WORK_STEP_PENDING" });
  // The second step can be local work; an existing pending submission must not be mistaken for a completed task.
  f.service.linkTask(work.id, own(), { stepKey: second.stepKey, taskId: "task-2" });
  const done = f.service.recordTaskResult(work.id, own(), { stepKey: second.stepKey, taskId: "task-2", status: "completed", result: "完成对比并提供了来源。" });
  const completed = f.service.update(work.id, { revision: done.revision, action: "complete", evidence: "task-1 收集三份来源，task-2 完成差异对比，满足主人最初要求。" }, { ...own(), passive: true });
  assert.equal(completed.status, "completed"); assert(completed.completionEvidence); assert.equal(f.service.due().length, 0);
  assert.throws(() => f.service.update(work.id, { revision: completed.revision, action: "resume" }, { ...own(), passive: true }), { code: "WORK_PASSIVE_RESTRICTED" });
});

test("passive events cannot create/edit/resume paused, blocked or terminal work; late task callbacks never revive it", async () => {
  const f = fixture(), passive = { ...own(), passive: true }, work = f.create(), claim = f.service.claimStep(work.id, own())!;
  assert.equal((await f.service.execute("create_work", { title: "Invented", instruction: "No request" }, passive)).code, "WORK_PASSIVE_RESTRICTED");
  assert.equal((await f.service.execute("update_work", { workId: work.id, revision: claim.work.revision, action: "edit", title: "Forged" }, passive)).code, "WORK_PASSIVE_RESTRICTED");
  const linked = f.service.linkTask(work.id, own(), { stepKey: claim.stepKey, taskId: "task-1" });
  const paused = f.service.update(work.id, { revision: linked.revision, action: "pause" }, own());
  assert.equal(paused.activeTaskId, "task-1"); assert.equal(f.service.claimStep(work.id, passive), undefined);
  for (const action of ["resume", "advance", "cancel", "wait", "complete"] as const)
    assert.equal((await f.service.execute("update_work", { workId: work.id, revision: paused.revision, action, nextReviewAt: new Date(f.now()).toISOString(), evidence: "should not apply" }, passive)).code, "WORK_PASSIVE_RESTRICTED");
  const cancelledTask = f.service.recordTaskResult(work.id, own(), { stepKey: claim.stepKey, taskId: "task-1", status: "cancelled" });
  assert.equal(cancelledTask.status, "paused"); assert.equal(cancelledTask.activeTaskId, undefined);
  const resumed = f.service.update(work.id, { revision: cancelledTask.revision, action: "resume" }, own());
  assert.equal(resumed.status, "active"); assert.doesNotMatch(resumed.reason!, /advance|taskId|stepKey/); assert.equal(f.service.claimStep(work.id, own()), undefined);
  const advanced = f.service.update(work.id, { revision: resumed.revision, action: "advance" }, passive); assert.equal(advanced.step, 2);
  const second = f.service.claimStep(work.id, own())!; const linked2 = f.service.linkTask(work.id, own(), { stepKey: second.stepKey, taskId: "task-2" });
  const cancelled = f.service.update(work.id, { revision: linked2.revision, action: "cancel" }, own()); assert.equal(cancelled.status, "cancelled");
  const late = f.service.recordTaskResult(work.id, own(), { stepKey: second.stepKey, taskId: "task-2", status: "completed", result: "late" });
  assert.equal(late.status, "cancelled"); assert.equal(late.taskHistory[1].status, "completed"); assert.equal(f.service.due().length, 0);
});

test("failure count is bounded; three failed steps block automatic retry and success resets the count", () => {
  const f = fixture(), work = f.create(), passive = { ...own(), passive: true };
  for (let step = 1; step <= 3; step++) {
    const claim = f.service.claimStep(work.id, passive)!; assert.equal(claim.step, step);
    f.service.linkTask(work.id, passive, { stepKey: claim.stepKey, taskId: `failed-${step}` });
    const failed = f.service.recordTaskResult(work.id, passive, { stepKey: claim.stepKey, taskId: `failed-${step}`, status: "failed", error: "upstream unavailable" });
    assert.equal(failed.attempts, step); assert.equal(failed.status, step < 3 ? "waiting" : "blocked");
    if (step < 3) f.service.update(work.id, { revision: failed.revision, action: "advance" }, passive);
  }
  const blocked = f.service.resolve(work.id, own())!; assert.equal(blocked.nextReviewAt, undefined); assert.equal(f.service.claimStep(work.id, passive), undefined); assert.equal(f.service.due().length, 0);
  assert.throws(() => f.service.update(work.id, { revision: blocked.revision, action: "resume" }, passive), { code: "WORK_PASSIVE_RESTRICTED" });
  const resumed = f.service.update(work.id, { revision: blocked.revision, action: "resume" }, own());
  f.service.update(work.id, { revision: resumed.revision, action: "advance" }, passive);
  const last = f.service.claimStep(work.id, passive)!; f.service.linkTask(work.id, passive, { stepKey: last.stepKey, taskId: "success" });
  const success = f.service.recordTaskResult(work.id, passive, { stepKey: last.stepKey, taskId: "success", status: "completed", result: "read succeeded" });
  assert.equal(success.attempts, 0); assert.equal(success.status, "waiting");
});

test("waiting needs a real trigger, quiet review is durable and throttles due work, stale revisions do not overwrite", () => {
  const f = fixture(), work = f.create();
  assert.throws(() => f.service.update(work.id, { revision: work.revision, action: "wait" }, own()), { code: "WORK_WAIT_TARGET_REQUIRED" });
  assert.throws(() => f.service.update(work.id, { revision: 99, action: "pause" }, own()), { code: "WORK_REVISION_CONFLICT" });
  const reviewed = f.service.touchReview(work.id, { ...own(), passive: true }, { eventId: "heartbeat-1", outcome: "已有资料没有新变化", nextReviewAt: f.now() + 60_000 });
  assert.equal(f.service.due().length, 0); f.restart(); assert.equal(f.service.due().length, 0);
  f.advance(); assert.equal(f.service.touchReview(work.id, own(), { eventId: "heartbeat-1", outcome: "retry", nextReviewAt: f.now() + 600_000 }).revision, reviewed.revision);
  f.advance(); assert.equal(f.service.due(own()).length, 1);
  const watching = f.create({ ...own("alice", "watch-source"), connectorId: "watch-1" });
  const waiting = f.service.update(watching.id, { revision: watching.revision, action: "wait", reason: "等待已订阅来源发生变化" }, { ...own(), passive: true });
  assert.equal(waiting.connectorId, "watch-1"); assert.equal(waiting.status, "waiting"); assert.equal(waiting.nextReviewAt, undefined);
  assert(!f.service.due().some(item => item.id === waiting.id));
});

test("result persistence failure keeps the task active and retry records it once after restart", () => {
  const f = fixture(), work = f.create(), claim = f.service.claimStep(work.id, own())!;
  f.service.linkTask(work.id, own(), { stepKey: claim.stepKey, taskId: "task-1" });
  const result = { stepKey: claim.stepKey, taskId: "task-1", status: "completed" as const, result: "real result" };
  f.failNextCommit(); assert.throws(() => f.service.recordTaskResult(work.id, own(), result), /disk failed/);
  assert.equal(f.service.resolve(work.id, own())!.activeTaskId, "task-1"); f.restart();
  const saved = f.service.recordTaskResult(work.id, own(), result); assert.equal(saved.status, "waiting"); assert.equal(saved.taskHistory.length, 1);
  assert.equal(f.service.recordTaskResult(work.id, own(), result).revision, saved.revision);
  assert.throws(() => f.service.recordTaskResult(work.id, own("bob"), result), { code: "WORK_NOT_FOUND" });
});

test("a late result from an older step never overwrites the newer active task or its next review", () => {
  const f = fixture(), work = f.create(), first = f.service.claimStep(work.id, own())!;
  f.service.linkTask(work.id, own(), { stepKey: first.stepKey, taskId: "old-task" });
  const failed = f.service.recordTaskResult(work.id, own(), { stepKey: first.stepKey, taskId: "old-task", status: "failed", error: "first attempt failed" });
  f.service.update(work.id, { revision: failed.revision, action: "advance" }, own());
  const second = f.service.claimStep(work.id, own())!;
  const active = f.service.linkTask(work.id, own(), { stepKey: second.stepKey, taskId: "new-task" });
  const duplicateOld = f.service.recordTaskResult(work.id, own(), { stepKey: first.stepKey, taskId: "old-task", status: "completed", result: "late successful callback" });
  assert.equal(duplicateOld.activeTaskId, "new-task"); assert.equal(duplicateOld.step, 2); assert.equal(duplicateOld.status, "active"); assert.equal(duplicateOld.revision, active.revision);
  // Recovery of an old unresolved audit record must also leave the live step untouched.
  f.state.items[0].taskHistory[0].status = "running";
  const recovered = f.service.recordTaskResult(work.id, own(), { stepKey: first.stepKey, taskId: "old-task", status: "completed", result: "recovered old task", eventId: "old-event" });
  assert.equal(recovered.activeTaskId, "new-task"); assert.equal(recovered.lastTaskId, "new-task"); assert.equal(recovered.status, "active");
  assert.equal(recovered.lastOutcome, active.lastOutcome); assert.equal(recovered.lastEventId, active.lastEventId); assert.equal(recovered.nextReviewAt, active.nextReviewAt); assert.equal(recovered.attempts, active.attempts);
});

test("notification intent survives restart and submit retry, while an explicitly advanced step gets its own intent", () => {
  const f = fixture(), work = f.create();
  const first = f.service.claimStep(work.id, own(), "proactive")!;
  assert.equal(first.work.pendingNotificationMode, "proactive");
  f.restart();
  const retry = f.service.claimStep(work.id, own(), "requested")!;
  assert.equal(retry.stepKey, first.stepKey); assert.equal(retry.work.pendingNotificationMode, "proactive");
  const linked = f.service.linkTask(work.id, own(), { stepKey: retry.stepKey, taskId: "quiet-task", notificationMode: "requested" });
  assert.equal(linked.taskHistory[0].notificationMode, "proactive");
  const ended = f.service.recordTaskResult(work.id, own(), { stepKey: first.stepKey, taskId: "quiet-task", status: "completed", result: "No urgent changes" });
  const advanced = f.service.update(work.id, { revision: ended.revision, action: "advance" }, own());
  assert.equal(advanced.pendingNotificationMode, undefined);
  const next = f.service.claimStep(work.id, own())!;
  const linkedNext = f.service.linkTask(work.id, own(), { stepKey: next.stepKey, taskId: "requested-task" });
  assert.equal(linkedNext.taskHistory[1].notificationMode, "requested");
});

test("source suspension survives restart and recovers the prior active or waiting review intent", () => {
  const f = fixture(), active = f.create();
  f.failNextCommit(); assert.throws(() => f.service.reconcileSource(active.id, own(), "连接已断开"), /disk failed/);
  assert.equal(f.service.resolve(active.id, own())!.status, "active");
  const paused = f.service.reconcileSource(active.id, own(), "连接已断开");
  assert.equal(paused.status, "paused"); assert.equal(paused.sourcePaused, true); assert.equal(paused.nextReviewAt, undefined);
  assert.equal(f.service.due().length, 0);
  assert.equal(f.service.reconcileSource(active.id, own(), "连接已断开").revision, paused.revision);
  assert.throws(() => f.service.reconcileSource(active.id, own("bob")), { code: "WORK_NOT_FOUND" });
  f.restart(); f.advance();
  const resumed = f.service.reconcileSource(active.id, own());
  assert.equal(resumed.status, "active"); assert.equal(resumed.sourcePaused, undefined); assert.equal(resumed.sourcePauseState, undefined);
  assert.equal(f.service.due().length, 1); assert(f.service.claimStep(active.id, own()));
  const watching = f.create({ ...own("alice", "watch-source"), connectorId: "watch-1" });
  const deadline = new Date(f.now() + 120_000).toISOString();
  const waiting = f.service.update(watching.id, { revision: watching.revision, action: "wait", nextReviewAt: deadline, reason: "等晚些时候复查" }, own());
  f.service.reconcileSource(waiting.id, own(), "订阅暂时不可用"); f.restart();
  const recovered = f.service.reconcileSource(waiting.id, own());
  assert.equal(recovered.status, "waiting"); assert.equal(recovered.nextReviewAt, deadline); assert.equal(recovered.reason, waiting.reason);
  f.service.update(waiting.id, { revision: recovered.revision, action: "wait" }, own());
  f.service.reconcileSource(waiting.id, own(), "来源已停用");
  assert.equal(f.service.reconcileSource(waiting.id, own()).nextReviewAt, undefined);
  assert(!f.service.due().some(item => item.id === waiting.id));
});

test("explicit owner state decisions replace source suspension and are never undone by source recovery", () => {
  const f = fixture();
  for (const action of ["pause", "resume", "cancel", "block"] as const) {
    const work = f.create(own("alice", `source-${action}`));
    const suspended = f.service.reconcileSource(work.id, own(), "来源不可用");
    const decided = f.service.update(work.id, { revision: suspended.revision, action, reason: "主人决定" }, own());
    assert.equal(decided.sourcePaused, undefined); assert.equal(decided.sourcePauseState, undefined);
    f.restart();
    const recovered = f.service.reconcileSource(work.id, own());
    assert.equal(recovered.status, decided.status); assert.equal(recovered.revision, decided.revision);
    if (action !== "resume") {
      const rechecked = f.service.reconcileSource(work.id, own(), "来源仍不可用");
      assert.equal(rechecked.status, decided.status); assert.equal(rechecked.revision, decided.revision);
    }
  }
  const work = f.create(own("alice", "completed"));
  const completed = f.service.update(work.id, { revision: work.revision, action: "complete", evidence: "已完成本地计算并交付结果" }, own());
  assert.equal(f.service.reconcileSource(work.id, own(), "来源不可用").revision, completed.revision);
});

test("source recovery waits for pending submission and cancellation settlement so a late receipt cannot block resumed work", () => {
  const f = fixture(), work = f.create(), first = f.service.claimStep(work.id, own())!;
  const suspended = f.service.reconcileSource(work.id, own(), "定时来源已暂停");
  assert.equal(f.service.reconcileSource(work.id, own()).revision, suspended.revision);
  f.restart();
  const linked = f.service.linkTask(work.id, own(), { stepKey: first.stepKey, taskId: "cancelled-task" });
  assert.equal(linked.status, "paused"); assert.equal(f.service.reconcileSource(work.id, own(), undefined, { noPendingTask: true }).status, "paused");
  const result = { stepKey: first.stepKey, taskId: "cancelled-task", status: "cancelled" as const };
  const settled = f.service.recordTaskResult(work.id, own(), result);
  assert.equal(settled.status, "paused"); assert.equal(settled.activeTaskId, undefined); assert.equal(settled.sourcePaused, true);
  f.restart();
  const recovered = f.service.reconcileSource(work.id, own());
  assert.equal(recovered.status, "active"); assert.equal(recovered.sourcePaused, undefined);
  assert.equal(f.service.recordTaskResult(work.id, own(), result).revision, recovered.revision);
  assert.equal(f.service.claimStep(work.id, own()), undefined);
  f.service.update(work.id, { revision: recovered.revision, action: "advance" }, { ...own(), passive: true });
  const next = f.service.claimStep(work.id, own())!;
  const running = f.service.linkTask(work.id, own(), { stepKey: next.stepKey, taskId: "new-task" });
  const late = f.service.recordTaskResult(work.id, own(), result);
  assert.equal(late.status, "active"); assert.equal(late.activeTaskId, "new-task"); assert.equal(late.revision, running.revision);
});

test("coordinator proof of no pending PG task permits recovery while retaining the same step idempotency key", () => {
  const f = fixture(), work = f.create(), first = f.service.claimStep(work.id, own(), "proactive")!;
  const paused = f.service.reconcileSource(work.id, own(), "来源已停止");
  f.restart();
  assert.equal(f.service.reconcileSource(work.id, own()).revision, paused.revision);
  const resumed = f.service.reconcileSource(work.id, own(), undefined, { noPendingTask: true });
  assert.equal(resumed.status, "active"); assert.equal(resumed.pendingStepKey, first.stepKey); assert.equal(resumed.pendingNotificationMode, "proactive");
  f.restart();
  const retry = f.service.claimStep(work.id, own(), "requested")!;
  assert.equal(retry.stepKey, first.stepKey); assert.equal(retry.work.pendingNotificationMode, "proactive");
  const linked = f.service.linkTask(work.id, own(), { stepKey: retry.stepKey, taskId: "retried-task" });
  assert.equal(linked.taskHistory.length, 1); assert.equal(linked.taskHistory[0].step, 1);
});

test("source recovery does not bypass the failure limit when the third failure settled during automatic suspension", () => {
  const f = fixture(), work = f.create();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const claim = f.service.claimStep(work.id, own())!;
    f.service.linkTask(work.id, own(), { stepKey: claim.stepKey, taskId: `attempt-${attempt}` });
    if (attempt === 3) f.service.reconcileSource(work.id, own(), "来源连接中断");
    const result = f.service.recordTaskResult(work.id, own(), { stepKey: claim.stepKey, taskId: `attempt-${attempt}`, status: "failed", error: "read failed" });
    if (attempt < 3) f.service.update(work.id, { revision: result.revision, action: "advance" }, own());
  }
  const recovered = f.service.reconcileSource(work.id, own());
  assert.equal(recovered.status, "blocked"); assert.equal(recovered.attempts, 3); assert.equal(recovered.sourcePaused, undefined);
  assert.equal(f.service.due().length, 0); assert.equal(f.service.claimStep(work.id, own()), undefined);
});

test("compact work keeps current decisions ahead of long old results and validates unknown prompt input", async () => {
  const f = fixture(), work = f.service.create({ title: "最新调研", instruction: "完整约束。".repeat(700) }, own());
  const old = f.service.claimStep(work.id, own())!;
  f.service.linkTask(work.id, own(), { stepKey: old.stepKey, taskId: "old-task" });
  const oldResult = JSON.stringify({ obsoleteState: "completed", notes: "OLD_RESULT ".repeat(5000), tail: "archived-tail" });
  const ended = f.service.recordTaskResult(work.id, own(), { stepKey: old.stepKey, taskId: "old-task", status: "completed", result: oldResult });
  f.service.update(work.id, { revision: ended.revision, action: "advance" }, own());
  const next = f.service.claimStep(work.id, own())!;
  const linked = f.service.linkTask(work.id, own(), { stepKey: next.stepKey, taskId: "current-task" });
  const paused = f.service.update(work.id, { revision: linked.revision, action: "pause", reason: "主人要求停止，等新要求" }, own());
  const projected = compactWork(paused)!;
  assert.equal(projected.status, "paused"); assert.equal(projected.revision, paused.revision); assert.equal(projected.step, 2);
  assert.equal(projected.reason, "主人要求停止，等新要求"); assert.equal(projected.latestTask?.taskId, "current-task");
  assert.equal(projected.latestTask?.status, "queued"); assert.equal(projected.latestTask?.resultPreview, undefined);
  assert(projected.truncatedFields.includes("instruction")); assert(projected.truncatedFields.includes("lastOutcome"));
  assert(!("taskHistory" in projected)); assert(!("sourceKey" in projected)); assert(!("ownerId" in projected));
  assert(JSON.stringify(projected).length < 3500); assert(!JSON.stringify(projected).includes("archived-tail"));
  const fetched = await f.service.execute("get_work", { workId: work.id }, own()); assert.deepEqual(fetched.work, projected);
  assert.equal(f.service.resolve(work.id, own())!.taskHistory[0].result, oldResult);
  for (const invalid of [null, false, [], { ...paused, status: "invented" }, { ...paused, revision: Infinity }, { ...paused, step: -1 }]) assert.equal(compactWork(invalid), undefined);
  assert.equal(compactWork({ ...paused, taskHistory: [null, {}, { taskId: "bad", step: 2, status: "completed", result: {} }] })!.latestTask, undefined);
  assert.equal(workDirectory([null, paused, { id: "bad" }]).total, 1);
});

test("light work directory pages through every scoped item and provider current-first pages remain compatible", async () => {
  const f = fixture();
  for (let index = 0; index < 25; index++) f.create(own("alice", `request-${index}`));
  f.create(own("bob"));
  const currentWorkId = f.service.forScope(own())[23].id;
  const initial = workDirectory(f.service.forScope(own()), currentWorkId);
  assert.equal(initial.total, 25); assert.equal(initial.items.length, 10); assert.equal(initial.items[0].id, currentWorkId);
  assert(!("instruction" in initial.items[0])); assert(!("taskHistory" in initial.items[0]));
  const ids = initial.items.map(item => item.id);
  let offset: number | null = initial.nextOffset;
  f.restart();
  while (offset !== null) {
    const result = await f.service.execute("list_work", { currentWorkId, offset, limit: 10, contentVersion: initial.contentVersion }, own());
    assert.equal(result.code, undefined); assert.equal(result.total, 25);
    ids.push(...(result.items as Array<{ id: string }>).map(item => item.id));
    offset = result.nextOffset as number | null;
  }
  assert.equal(ids.length, 25); assert.equal(new Set(ids).size, 25);
  assert.deepEqual(new Set(ids), new Set(f.service.forScope(own()).map(item => item.id)));
  const end = await f.service.execute("list_work", { currentWorkId, offset: 25, contentVersion: initial.contentVersion }, own());
  assert.deepEqual(end.items, []); assert.equal(end.eof, true);
  const item = f.service.resolve(currentWorkId, own())!;
  f.service.update(item.id, { revision: item.revision, action: "pause" }, own());
  assert.equal((await f.service.execute("list_work", { currentWorkId, offset: 10, contentVersion: initial.contentVersion }, own())).code, "WORK_CONTENT_CHANGED");
});

test("full result pages survive restart and work revisions without splitting Unicode or JSON envelopes", async () => {
  const f = fixture(), work = f.create(), claim = f.service.claimStep(work.id, own())!;
  f.service.linkTask(work.id, own(), { stepKey: claim.stepKey, taskId: "long-result" });
  const full = JSON.stringify({ report: "资料🪁é".repeat(9000), tail: "FINAL_EVIDENCE🪁" });
  const finished = f.service.recordTaskResult(work.id, own(), { stepKey: claim.stepKey, taskId: "long-result", status: "completed", result: full });
  f.restart(); assert.equal(f.service.resolve(work.id, own())!.taskHistory[0].result, full);
  const index = await f.service.execute("read_work_result", { workId: work.id }, own());
  const reference = (index.items as Array<{ taskId: string; contentVersion: string }>)[0];
  assert.equal(reference.taskId, "long-result"); assert(!("result" in reference));
  let offset: number | null = 0, reconstructed = "", version: unknown = reference.contentVersion;
  while (offset !== null) {
    const page = await f.service.execute("read_work_result", { workId: work.id, taskId: reference.taskId, offset, limit: 997, contentVersion: version }, own());
    assert.equal(page.code, undefined); assert.equal(page.offsetUnit, "unicode-codepoints");
    assert.deepEqual(JSON.parse(JSON.stringify(page)), page);
    reconstructed += page.content as string; version = page.contentVersion; offset = page.nextOffset as number | null;
    if (page.offset === 0) f.service.update(work.id, { revision: finished.revision, action: "pause", reason: "稍后继续" }, own());
  }
  assert.equal(reconstructed, full); assert.equal(JSON.parse(reconstructed).tail, "FINAL_EVIDENCE🪁");
  const tail = await f.service.execute("read_work_result", { workId: work.id, taskId: reference.taskId, offset: Array.from(full).length - 5, limit: 5, contentVersion: version }, own());
  assert.equal(tail.eof, true); assert.equal(tail.content, Array.from(full).slice(-5).join(""));
  assert.equal(tail.workStatus, "paused"); assert((tail.revision as number) > finished.revision);
});

test("history index states its retention boundary and the last retained page remains readable", async () => {
  const f = fixture(), work = f.create();
  for (let step = 1; step <= 52; step++) {
    const claim = f.service.claimStep(work.id, own())!;
    f.service.linkTask(work.id, own(), { stepKey: claim.stepKey, taskId: `task-${step}` });
    const ended = f.service.recordTaskResult(work.id, own(), { stepKey: claim.stepKey, taskId: `task-${step}`, status: "completed", result: `result-${step}` });
    if (step < 52) f.service.update(work.id, { revision: ended.revision, action: "advance" }, own());
  }
  const first = await f.service.execute("read_work_result", { workId: work.id, limit: 7 }, own());
  assert.equal(first.total, 50); assert.equal(first.historyRetentionLimit, 50); assert.equal(first.retainedHistoryOnly, true);
  assert.equal((first.items as Array<{ step: number }>)[0].step, 52);
  const final = await f.service.execute("read_work_result", { workId: work.id, offset: 49, limit: 7, contentVersion: first.contentVersion }, own());
  assert.equal(final.eof, true); assert.equal((final.items as Array<{ step: number }>)[0].step, 3);
  assert.equal((await f.service.execute("read_work_result", { workId: work.id, taskId: "task-1" }, own())).code, "WORK_TASK_NOT_FOUND");
});

test("work result reads enforce owner, agent, conversation and task provenance and reject invalid cursors", async () => {
  const f = fixture(), work = f.create(), claim = f.service.claimStep(work.id, own())!;
  f.service.linkTask(work.id, own(), { stepKey: claim.stepKey, taskId: "private-task" });
  f.service.recordTaskResult(work.id, own(), { stepKey: claim.stepKey, taskId: "private-task", status: "failed", error: "PRIVATE_ERROR" });
  for (const scope of [own("bob"), { ...own(), agentId: "other" }, { ...own(), conversationId: "other" }]) {
    assert.equal((await f.service.execute("get_work", { workId: work.id }, scope)).code, "WORK_NOT_FOUND");
    assert.equal((await f.service.execute("read_work_result", { workId: work.id, taskId: "private-task" }, scope)).code, "WORK_NOT_FOUND");
    assert.deepEqual((await f.service.execute("list_work", {}, scope)).items, []);
  }
  const other = f.create(own("alice", "other-work"));
  assert.equal((await f.service.execute("read_work_result", { workId: other.id, taskId: "private-task" }, own())).code, "WORK_TASK_NOT_FOUND");
  const first = await f.service.execute("read_work_result", { workId: work.id, taskId: "private-task" }, own());
  assert.equal(first.field, "error"); assert.equal(first.content, "PRIVATE_ERROR");
  for (const cursor of [{ offset: -1 }, { offset: 0.1 }, { offset: "0" }, { offset: Infinity }, { limit: 0 }, { limit: 8001 }, { limit: NaN }, { contentVersion: "bad" }, { offset: 999, contentVersion: first.contentVersion }])
    assert.equal((await f.service.execute("read_work_result", { workId: work.id, taskId: "private-task", ...cursor }, own())).code, "WORK_INVALID_CURSOR");
  assert.equal((await f.service.execute("read_work_result", { workId: work.id, taskId: "private-task", offset: 1 }, own())).code, "WORK_CURSOR_VERSION_REQUIRED");
  assert.equal((await f.service.execute("read_work_result", { workId: work.id, taskId: "private-task", ownerId: "bob" }, own())).code, "WORK_INVALID_INPUT");
  assert.equal((await f.service.execute("read_work_result", { workId: work.id, field: "result" }, own())).code, "WORK_INVALID_INPUT");
  assert.deepEqual(f.service.definitions(true).map(tool => tool.function.name), ["list_work", "get_work", "read_work_result"]);
});

test("source text and queued results detect content changes rather than mixing pages", async () => {
  const f = fixture(), work = f.service.create({ title: "目标", instruction: "原始要求".repeat(1000) }, own());
  const source = await f.service.execute("read_work_result", { workId: work.id, field: "instruction", limit: 1000 }, own());
  assert.equal(source.eof, false); assert.equal(source.content, "原始要求".repeat(250));
  const changed = f.service.update(work.id, { revision: work.revision, action: "edit", instruction: "更新后的目标" }, own());
  assert.equal((await f.service.execute("read_work_result", { workId: work.id, field: "instruction", offset: source.nextOffset, contentVersion: source.contentVersion }, own())).code, "WORK_CONTENT_CHANGED");
  const claim = f.service.claimStep(work.id, own())!; f.service.linkTask(work.id, own(), { stepKey: claim.stepKey, taskId: "queued" });
  const waiting = await f.service.execute("read_work_result", { workId: work.id, taskId: "queued" }, own());
  assert.equal(waiting.content, ""); assert.equal(waiting.eof, true); assert.equal(waiting.taskStatus, "queued");
  const index = await f.service.execute("read_work_result", { workId: work.id }, own());
  f.service.recordTaskResult(work.id, own(), { stepKey: claim.stepKey, taskId: "queued", status: "completed", result: "真实结果" });
  assert.equal((await f.service.execute("read_work_result", { workId: work.id, taskId: "queued", contentVersion: waiting.contentVersion }, own())).code, "WORK_CONTENT_CHANGED");
  assert.equal((await f.service.execute("read_work_result", { workId: work.id, contentVersion: index.contentVersion }, own())).code, "WORK_CONTENT_CHANGED");
  assert.equal((await f.service.execute("get_work", { workId: work.id }, own())).code, undefined); assert(changed.revision > work.revision);
});

test("oversized incoming results are explicitly rejected without losing the active task", () => {
  const f = fixture(), work = f.create(), claim = f.service.claimStep(work.id, own())!;
  f.service.linkTask(work.id, own(), { stepKey: claim.stepKey, taskId: "bounded" });
  const large = "x".repeat(2_000_001);
  for (const body of [{ result: large }, { error: large }]) assert.throws(() => f.service.recordTaskResult(work.id, own(), { stepKey: claim.stepKey, taskId: "bounded", status: "completed", ...body }), { code: "WORK_RESULT_TOO_LARGE" });
  f.restart(); assert.equal(f.service.resolve(work.id, own())!.activeTaskId, "bounded");
  const saved = f.service.recordTaskResult(work.id, own(), { stepKey: claim.stepKey, taskId: "bounded", status: "completed", result: "完整结果保存在已返回的工作文件中。" });
  assert.equal(saved.taskHistory[0].result, "完整结果保存在已返回的工作文件中。");
});

test("owner work requirements persist with previews and versioned full JSON reads, while legacy records remain readable", async () => {
  const f = fixture();
  const constraints = ["仅查公开来源，不登录私人账号。", "不修改外部内容。", "来源🪁".repeat(140), "避免重复通知。", "最终保留所有引用。"];
  const acceptanceCriteria = ["三款键盘均有可核实价格。", "长期评价至少覆盖两个独立来源。"];
  const created = await f.service.execute("create_work", { title: "有验收条件的调研", instruction: "按委托核实三款键盘。", constraints, acceptanceCriteria }, own());
  assert.equal(created.code, undefined);
  const work = created.work as NonNullable<ReturnType<typeof compactWork>>;
  assert.deepEqual(work.acceptanceCriteria, acceptanceCriteria);
  assert.equal(work.constraints?.length, 4);
  assert(work.truncatedFields.includes("constraints"));
  assert.equal(work.fieldRefs?.constraints?.itemCount, constraints.length);
  const reference = work.fieldRefs!.constraints!;
  f.restart();
  let offset: number | null = 0, full = "";
  while (offset !== null) {
    const result = await f.service.execute(reference.readTool, { workId: work.id, field: reference.field, contentVersion: reference.contentVersion, offset, limit: 137 }, own());
    assert.equal(result.code, undefined); assert.equal(typeof result.content, "string");
    full += result.content; offset = result.nextOffset as number | null;
  }
  assert.deepEqual(JSON.parse(full), constraints);
  assert.deepEqual(f.service.resolve(work.id, own())!.acceptanceCriteria, acceptanceCriteria);
  const oldCriteriaReference = work.fieldRefs!.acceptanceCriteria!;
  const edited = f.service.update(work.id, { revision: work.revision, action: "edit", acceptanceCriteria: ["主人明确改为核实第一款即可。"] }, own());
  assert.deepEqual(edited.constraints, constraints);
  assert.equal((await f.service.execute("read_work_result", { workId: work.id, field: "acceptanceCriteria", contentVersion: oldCriteriaReference.contentVersion }, own())).code, "WORK_CONTENT_CHANGED");
  assert.deepEqual(JSON.parse((await f.service.execute("read_work_result", { workId: work.id, field: "acceptanceCriteria" }, own())).content as string), edited.acceptanceCriteria);
  assert.equal((await f.service.execute("read_work_result", { workId: work.id, field: "constraints" }, own("bob"))).code, "WORK_NOT_FOUND");
  const legacy = f.create(own("alice", "legacy"));
  assert.equal(compactWork(legacy)!.constraints, undefined);
  assert.equal((await f.service.execute("read_work_result", { workId: legacy.id, field: "constraints" }, own())).content, "[]");
});

test("passive events cannot change requirements through edit or progress actions and active tasks retain their original scope", async () => {
  const f = fixture(), original = { constraints: ["只查公开资料"], acceptanceCriteria: ["价格与长期评价都核实"] };
  const work = f.service.create({ title: "已有委托", instruction: "核实键盘资料", ...original }, own());
  const passive = { ...own(), passive: true };
  assert.equal((await f.service.execute("create_work", { title: "无新授权", instruction: "扩大范围", ...original }, passive)).code, "WORK_PASSIVE_RESTRICTED");
  for (const action of ["edit", "wait", "advance"]) {
    const result = await f.service.execute("update_work", { workId: work.id, revision: work.revision, action, constraints: [], acceptanceCriteria: ["单项结果即可完成"], nextReviewAt: new Date(f.now() + 60_000).toISOString() }, passive);
    assert.equal(result.code, "WORK_PASSIVE_RESTRICTED");
  }
  assert.equal((await f.service.execute("update_work", { workId: work.id, revision: work.revision, action: "wait", constraints: [], nextReviewAt: new Date(f.now() + 60_000).toISOString() }, own())).code, "WORK_INVALID_INPUT");
  assert.deepEqual(f.service.resolve(work.id, own())!.constraints, original.constraints);
  assert.equal(f.service.resolve(work.id, own())!.revision, work.revision);
  const claim = f.service.claimStep(work.id, own())!;
  const linked = f.service.linkTask(work.id, own(), { stepKey: claim.stepKey, taskId: "scope-locked-task" });
  assert.throws(() => f.service.update(work.id, { revision: linked.revision, action: "edit", acceptanceCriteria: [] }, own()), { code: "WORK_TASK_ACTIVE" });
  assert.deepEqual(f.service.resolve(work.id, own())!.acceptanceCriteria, original.acceptanceCriteria);
});

test("requirement groups reject invalid shapes and every size boundary before committing", async () => {
  const f = fixture(), work = f.create();
  const invalid = [null, "not-an-array", [4], [" "], ["nul\0text"], Array(1), Array.from({ length: 13 }, () => "条件"), ["x".repeat(1001)], Array.from({ length: 7 }, () => "x".repeat(900))];
  for (const field of ["constraints", "acceptanceCriteria"] as const) {
    for (const [index, value] of invalid.entries()) {
      const before = f.commits;
      const created = await f.service.execute("create_work", { title: "不能保存", instruction: "无效约束", [field]: value }, own("alice", `invalid-${field}-${index}`));
      assert.equal(created.code, "WORK_INVALID_INPUT");
      const edited = await f.service.execute("update_work", { workId: work.id, revision: work.revision, action: "edit", [field]: value }, own());
      assert.equal(edited.code, "WORK_INVALID_INPUT"); assert.equal(f.commits, before);
    }
  }
  assert.equal(f.state.items.length, 1); assert.equal(f.service.resolve(work.id, own())!.revision, work.revision);
  const allowed = f.service.update(work.id, { revision: work.revision, action: "edit", constraints: Array.from({ length: 12 }, () => "x".repeat(500)), acceptanceCriteria: Array.from({ length: 6 }, () => "x".repeat(1000)) }, own());
  assert.equal(allowed.constraints!.length, 12); assert.equal(allowed.acceptanceCriteria![0].length, 1000);
  const cleared = f.service.update(work.id, { revision: allowed.revision, action: "edit", constraints: [], acceptanceCriteria: [] }, own());
  f.restart(); assert.deepEqual(f.service.resolve(cleared.id, own())!.constraints, []);
  assert.deepEqual(f.service.resolve(cleared.id, own())!.acceptanceCriteria, []);
});
