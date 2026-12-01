import assert from "node:assert/strict";
import test from "node:test";
import { AVATAR_SHAPES, AVATAR_STATES, type AgentAvatarActivity, type AgentAvatarEvent, type AvatarState } from "../avatar-types";
import { AvatarBehaviorController, avatarStateDuration } from "./avatar-behavior";
import { BotEngine } from "./bloub/engine";
import { SHAPE_BY_ID } from "./bloub/skins";

const start = Date.parse("2026-10-10T10:00:00Z");
const at = (ms: number) => start + ms;
const iso = (ms: number) => new Date(at(ms)).toISOString();
const activity = (phase: AgentAvatarActivity["phase"], ms = 0, runId = "run-1"): AgentAvatarActivity => ({ conversationId: "chat", principalId: "ai", runId, phase, updatedAt: iso(ms) });
function event(id: string, type: AgentAvatarEvent["type"], ms: number, state?: AvatarState, runId = "run-1"): AgentAvatarEvent {
  return { id, type, conversationId: "chat", principalId: "ai", runId, state,
    createdAt: iso(ms), expiresAt: iso(ms + avatarStateDuration(state ?? (type === "completed" ? "wink" : type === "failed" ? "alert" : "notify"))) };
}

test("normal phases coalesce within the minimum dwell, then follow the latest behavior", () => {
  const controller = new AvatarBehaviorController();
  assert.equal(controller.update({ activities: [activity("queued")], events: [] }, at(0)).state, "thinking");
  const early = controller.update({ activities: [activity("tool", 50)], events: [] }, at(50));
  assert.equal(early.state, "thinking");
  assert.equal(early.nextAt, at(250));
  controller.update({ activities: [activity("responding", 180)], events: [] }, at(180));
  assert.equal(controller.sample(at(250)).state, "play");
  assert.equal(controller.update({ activities: [], events: [] }, at(260)).state, "play");
  assert.equal(controller.sample(at(500)).state, "idle");
});

test("explicit expressions preempt ordinary behavior, play once and restore CURRENT behavior", () => {
  const controller = new AvatarBehaviorController();
  controller.update({ activities: [activity("thinking")], events: [] }, at(0));
  const wink = event("wink-1", "expression", 100, "wink");
  assert.equal(controller.update({ activities: [activity("thinking")], events: [wink] }, at(100)).state, "wink");
  controller.update({ activities: [activity("tool", 500)], events: [wink] }, at(500));
  assert.equal(controller.sample(at(1699)).state, "wink");
  const resumed = controller.sample(at(1700));
  assert.equal(resumed.state, "orbit");
  assert.equal(controller.update({ activities: [activity("tool", 500)], events: [wink] }, at(1701)).playbackKey, resumed.playbackKey);
});

test("a newer explicit expression interrupts the old one; repeated snapshots never restart it", () => {
  const controller = new AvatarBehaviorController();
  const first = event("first", "expression", 0, "wink");
  const second = event("second", "expression", 100, "wink");
  assert.equal(controller.update({ activities: [], events: [first] }, at(0)).playbackKey, "first");
  assert.equal(controller.update({ activities: [], events: [first, second] }, at(100)).playbackKey, "second");
  assert.equal(controller.update({ activities: [], events: [first, second] }, at(1000)).nextAt, at(1700));
  assert.equal(controller.sample(at(1700)).state, "idle");
});

test("failure preempts ordinary dwell but cannot interrupt an explicit expression", () => {
  const controller = new AvatarBehaviorController();
  controller.update({ activities: [activity("tool")], events: [] }, at(0));
  const fail = event("failure", "failed", 10);
  assert.equal(controller.update({ activities: [], events: [fail] }, at(10)).state, "alert");
  const wink = event("wink", "expression", 20, "wink");
  assert.equal(controller.update({ activities: [], events: [fail, wink] }, at(20)).state, "wink");
  assert.equal(controller.sample(at(1620)).state, "alert");
  assert.equal(controller.sample(at(2410)).state, "idle");
});

test("unread notifications persist until read and never override active work", () => {
  const controller = new AvatarBehaviorController();
  const notification = event("note", "notify", 200);
  assert.equal(controller.update({ activities: [], events: [], unread: true }, at(0)).state, "notify");
  assert.deepEqual(controller.sample(at(60_000)), { state: "notify", playbackKey: "auto:notify", nextAt: null });
  assert.equal(controller.update({ activities: [activity("thinking")], events: [notification], unread: true }, at(60_000)).state, "wide");
  assert.equal(controller.update({ activities: [], events: [], unread: true }, at(61_000)).state, "notify");
  assert.equal(controller.update({ activities: [], events: [], unread: false }, at(62_000)).state, "idle");
});

test("terminal events from old runs do not erase or interrupt a later active run", () => {
  const controller = new AvatarBehaviorController();
  const oldDone = event("old-done", "completed", 10, undefined, "old");
  assert.equal(controller.update({ activities: [activity("tool", 200, "new")], events: [oldDone] }, at(200)).state, "orbit");
  assert.equal(controller.update({ activities: [activity("thinking", 0, "old"), activity("tool", 200, "new")], events: [oldDone] }, at(201)).state, "orbit");
});

test("overlapping work stays busy when one run ends; cancellation immediately clears its expression", () => {
  const controller = new AvatarBehaviorController();
  const expression = event("spin", "expression", 0, "orbit", "first");
  controller.update({ activities: [activity("thinking", 0, "second")], events: [expression] }, at(0));
  const cancelled = event("cancel", "cancelled", 100, undefined, "first");
  assert.equal(controller.update({ activities: [activity("thinking", 0, "second")], events: [expression, cancelled] }, at(100)).state, "wide");
  const done = event("done", "completed", 400, undefined, "second");
  assert.equal(controller.update({ activities: [activity("thinking", 0, "second")], events: [done] }, at(400)).state, "wink");
  assert.equal(controller.sample(at(2000)).state, "idle");
});

test("disconnect sleeps immediately and reconnect does not replay an interrupted one-shot", () => {
  const controller = new AvatarBehaviorController();
  const expression = event("expression", "expression", 0, "comet");
  controller.update({ activities: [activity("thinking")], events: [expression] }, at(0));
  assert.equal(controller.update({ activities: [], events: [expression], sleeping: true }, at(50)).state, "sleep");
  assert.equal(controller.update({ activities: [activity("thinking", 100)], events: [expression] }, at(350)).state, "wide");
});

test("all exposed states have finite geometry for all supported shapes", () => {
  for (const shape of AVATAR_SHAPES) for (const state of AVATAR_STATES) {
    const engine = new BotEngine(100, state, SHAPE_BY_ID.get(shape)!.radii);
    for (const time of [0, .5, avatarStateDuration(state) / 1000]) {
      const frame = engine.sample(time);
      assert.ok(frame.bodyPath.startsWith("M"), `${shape}/${state}`);
      assert.doesNotMatch(JSON.stringify(frame), /NaN|Infinity/, `${shape}/${state}/${time}`);
    }
  }
});

test("same-state one-shot replay and interrupted morph preserve the current body silhouette", () => {
  const engine = new BotEngine(100, "idle");
  engine.setState("wide", .2);
  const beforeInterrupt = engine.sample(.3).bodyPath;
  engine.setState("thinking", .3);
  assert.equal(engine.sample(.3).bodyPath, beforeInterrupt);
  engine.setState("orbit", 1);
  const beforeReplay = engine.sample(2).bodyPath;
  engine.setState("orbit", 2, true);
  assert.equal(engine.sample(2).bodyPath, beforeReplay);
});


test("new work immediately replaces an old success pulse while explicit expressions remain authoritative", () => {
  const controller = new AvatarBehaviorController();
  const done = event("done-old", "completed", 0, undefined, "old");
  assert.equal(controller.update({ activities: [], events: [done] }, at(0)).state, "wink");
  assert.equal(controller.update({ activities: [activity("thinking", 100, "new")], events: [done] }, at(100)).state, "wide");
  const explicit = event("deliberate-wink", "expression", 150, "wink", "new");
  controller.update({ activities: [activity("thinking", 100, "new")], events: [done, explicit] }, at(150));
  assert.equal(controller.update({ activities: [activity("tool", 200, "newest")], events: [done, explicit] }, at(200)).state, "wink");
  assert.equal(controller.sample(at(1750)).state, "orbit");
});


test("legacy incoming notifications do not replace current phases or create a false unread default", () => {
  const controller = new AvatarBehaviorController();
  controller.update({ activities: [activity("thinking", 0, "existing")], events: [] }, at(0));
  const notification = event("incoming", "notify", 100, undefined, "incoming-run");
  assert.equal(controller.update({ activities: [activity("tool", 300, "existing")], events: [notification] }, at(300)).state, "orbit");
  assert.equal(controller.update({ activities: [activity("responding", 600, "existing"), activity("thinking", 600, "incoming-run")], events: [notification] }, at(600)).state, "play");
  assert.equal(new AvatarBehaviorController().update({ activities: [], events: [notification] }, at(200)).state, "idle");
});

test("every active phase takes priority over unread notifications", () => {
  for (const [phase, expected] of [["queued", "thinking"], ["thinking", "wide"], ["tool", "orbit"], ["responding", "play"]] as const) {
    const controller = new AvatarBehaviorController();
    assert.equal(controller.update({ activities: [activity(phase)], events: [], unread: true }, at(0)).state, expected);
    assert.equal(controller.update({ activities: [], events: [], unread: true }, at(1000)).state, "notify");
  }
});

test("explicit and completion events interrupt the unread default then restore current read status", () => {
  const controller = new AvatarBehaviorController();
  controller.update({ activities: [], events: [], unread: true }, at(0));
  const expression = event("wide-expression", "expression", 100, "wide");
  assert.equal(controller.update({ activities: [], events: [expression], unread: true }, at(100)).playbackKey, expression.id);
  assert.equal(controller.sample(at(1900)).state, "notify");
  const done = event("finished", "completed", 2000);
  assert.equal(controller.update({ activities: [], events: [done], unread: true }, at(2000)).state, "wink");
  controller.update({ activities: [], events: [done], unread: false }, at(2100));
  assert.equal(controller.sample(at(3599)).state, "wink");
  assert.equal(controller.sample(at(3600)).state, "idle");
});

test("failure and disconnect override unread; reconnect restores unread without replaying an event", () => {
  const controller = new AvatarBehaviorController();
  const fail = event("failed-unread", "failed", 10);
  controller.update({ activities: [], events: [], unread: true }, at(0));
  assert.equal(controller.update({ activities: [], events: [fail], unread: true }, at(10)).state, "alert");
  assert.equal(controller.sample(at(2410)).state, "notify");
  assert.equal(controller.update({ activities: [], events: [fail], unread: true, sleeping: true }, at(2420)).state, "sleep");
  assert.equal(controller.update({ activities: [], events: [fail], unread: true }, at(3000)).state, "notify");
});


test("completion coalesces with an already-playing explicit wink instead of replaying it", () => {
  const controller = new AvatarBehaviorController();
  const wink = event("explicit-wink", "expression", 0, "wink");
  const done = event("completed-wink", "completed", 100);
  assert.equal(controller.update({ activities: [activity("responding")], events: [wink] }, at(0)).playbackKey, "explicit-wink");
  assert.equal(controller.update({ activities: [], events: [wink, done] }, at(100)).playbackKey, "explicit-wink");
  assert.equal(controller.sample(at(1599)).state, "wink");
  assert.equal(controller.sample(at(1600)).state, "idle");
  assert.equal(controller.update({ activities: [], events: [wink, done] }, at(1650)).state, "idle");
});
