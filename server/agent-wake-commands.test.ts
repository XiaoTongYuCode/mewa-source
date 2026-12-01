import assert from "node:assert/strict";
import test from "node:test";
import { createAgentWakeService, type WakeInput } from "./agent-wake.js";
import { createStateCommands } from "./state-commands.js";
import { createSeed, type Database } from "./seed.js";

const gate = () => { let open!: () => void; return { promise: new Promise<void>(resolve => { open = resolve; }), open: () => open() }; };
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
const event: WakeInput = { id: "command-wake", eventId: "command-wake", ownerId: "me", agentId: "corn", conversationId: "direct-corn", kind: "task_completed", summary: "Verify saved result", occurredAt: new Date().toISOString() };

function fixture(persist?: (draft: Database) => Promise<void>) {
  const initial = createSeed(); initial.agentWakes = { events: [], policies: {} }; initial.revision = 1;
  let saved = structuredClone(initial), held = false, leases = 0;
  const effectErrors: unknown[] = [];
  const commands = createStateCommands({ initial, onEffectError: error => effectErrors.push(error), adapter: {
    async acquire() { leases++; assert.equal(held, false); held = true; return async () => { held = false; }; },
    async loadIfChanged(revision) { return revision === saved.revision ? undefined : structuredClone(saved); },
    async persist(draft) { await persist?.(draft); saved = structuredClone(draft); },
  } });
  return { commands, held: () => held, leases: () => leases, effectErrors };
}

test("wake claim commits before execution; provider I/O releases state and completion rechecks revoked membership", async t => {
  const claim = gate(), acknowledge = gate(), provider = gate(); let calls = 0;
  const f = fixture(async draft => { if (draft.agentWakes!.events[0]?.status === "running") { claim.open(); await acknowledge.promise; } });
  const service = createAgentWakeService({ commands: f.commands, state: () => f.commands.db.agentWakes!, commit: () => f.commands.markDirty(), candidates: () => [], busy: () => false,
    valid: item => f.commands.db.conversations.some(chat => chat.id === item.conversationId && chat.memberIds.includes(item.ownerId) && chat.memberIds.includes(item.agentId)),
    execute: async () => { assert.equal(f.held(), false); calls++; await provider.promise; return { text: "must not leak after removal" }; },
    deliver: item => { f.commands.db.messages.push({ id: item.id, conversationId: item.conversationId, senderId: item.agentId, text: "unexpected", createdAt: new Date().toISOString(), reactions: {} }); },
  });
  t.after(async () => { acknowledge.open(); provider.open(); service.close(); await f.commands.close(); assert.deepEqual(f.effectErrors, []); });
  const before = f.commands.revision();
  service.view("corn"); service.policy("corn");
  assert.equal(f.commands.revision(), before); assert.deepEqual(f.commands.db.agentWakes!.policies, {});
  await f.commands.mutate(() => { service.enqueue(event); });
  await service.tick(false);
  await claim.promise;
  assert.equal(calls, 0);
  assert.equal(f.commands.db.agentWakes!.events[0].status, "pending");
  acknowledge.open(); await turn();
  assert.equal(calls, 1);
  await f.commands.mutate(db => { db.conversations.find(chat => chat.id === event.conversationId)!.memberIds = ["corn"]; f.commands.markDirty(); });
  provider.open(); await turn(); await service.tick(false, false);
  assert.equal(f.commands.db.agentWakes!.events[0].status, "cancelled");
  assert.ok(!f.commands.db.messages.some(message => message.id === event.id));
});

test("rejected wake claim releases active state and retries from published pending work", async t => {
  let rejectClaim = true, calls = 0;
  const f = fixture(async draft => { if (rejectClaim && draft.agentWakes!.events[0]?.status === "running") throw new Error("claim commit unavailable"); });
  const service = createAgentWakeService({ commands: f.commands, state: () => f.commands.db.agentWakes!, commit: () => f.commands.markDirty(), candidates: () => [], busy: () => false, valid: () => true,
    execute: async () => { assert.equal(f.held(), false); calls++; return { text: "" }; }, deliver: () => assert.fail("quiet result must not deliver"),
  });
  t.after(async () => { service.close(); await f.commands.close(); assert.deepEqual(f.effectErrors, []); });
  await f.commands.mutate(() => { service.enqueue(event); });
  await service.tick(false); await turn();
  assert.equal(calls, 0);
  assert.equal(service.isBusy(), false, "a rejected claim must remove its active controller without reading a revoked draft");
  assert.equal(f.commands.snapshot().agentWakes!.events[0].status, "pending");
  assert.equal(f.commands.snapshot().agentWakes!.events[0].attempts ?? 0, 0);
  rejectClaim = false;
  await service.tick(false); await turn();
  assert.equal(calls, 1);
  assert.equal(service.isBusy(), false);
  assert.equal(f.commands.snapshot().agentWakes!.events[0].status, "quiet");
  assert.equal(f.commands.snapshot().agentWakes!.events[0].attempts, 1);
});

test("empty and not-yet-due wake queues do not acquire command leases", async t => {
  const f = fixture(); let clock = Date.now(), calls = 0, busy = false;
  const service = createAgentWakeService({ commands: f.commands, state: () => f.commands.db.agentWakes!, commit: () => f.commands.markDirty(), now: () => clock,
    enabled: false, candidates: () => [], busy: () => busy, valid: () => true, execute: async () => { calls++; return { text: "" }; }, deliver() {} });
  t.after(async () => { service.close(); await f.commands.close(); assert.deepEqual(f.effectErrors, []); });
  for (let i = 0; i < 20; i++) await service.tick();
  assert.equal(f.leases(), 0);
  await f.commands.mutate(db => { service.enqueue(event); db.agentWakes!.events[0].availableAt = clock + 60_000; f.commands.markDirty(); });
  const before = f.leases();
  for (let i = 0; i < 20; i++) await service.tick();
  assert.equal(f.leases(), before); assert.equal(calls, 0);
  clock += 60_000; busy = true;
  for (let i = 0; i < 20; i++) await service.tick();
  assert.equal(f.leases(), before, "busy pending work must wait without a write lease");
  busy = false; await service.tick(); await turn();
  assert.equal(calls, 1);
});

test("failed asynchronous result commit keeps generated work for retry without a second execution", async t => {
  let calls = 0, fail = true;
  const f = fixture(async draft => { if (fail && draft.agentWakes!.events[0]?.status === "completed") { fail = false; throw new Error("result commit unavailable"); } });
  const service = createAgentWakeService({ commands: f.commands, state: () => f.commands.db.agentWakes!, commit: () => f.commands.markDirty(), candidates: () => [], busy: () => false, valid: () => true,
    execute: async () => { assert.equal(f.held(), false); calls++; return { text: "saved once" }; },
    deliver: (item, result) => { if (!f.commands.db.messages.some(message => message.id === item.id)) f.commands.db.messages.push({ id: item.id, conversationId: item.conversationId, senderId: item.agentId, text: result.text, createdAt: new Date().toISOString(), reactions: {} }); },
  });
  t.after(async () => { service.close(); await f.commands.close(); assert.deepEqual(f.effectErrors, []); });
  await f.commands.mutate(() => { service.enqueue(event); });
  await service.tick(false); await turn();
  assert.equal(calls, 1);
  assert.equal(f.commands.db.agentWakes!.events[0].status, "running");
  await service.tick(false, false);
  assert.equal(calls, 1);
  assert.equal(f.commands.db.agentWakes!.events[0].status, "completed");
  assert.equal(f.commands.db.messages.filter(message => message.id === event.id).length, 1);
});

test("shutdown drops unacknowledged retry buffers while keeping the durable claim recoverable", async t => {
  const f = fixture(async draft => { if (draft.agentWakes!.events[0]?.status === "quiet") throw new Error("result storage unavailable"); });
  const service = createAgentWakeService({ commands: f.commands, state: () => f.commands.db.agentWakes!, commit: () => f.commands.markDirty(), candidates: () => [], busy: () => false, valid: () => true,
    execute: async () => ({ text: "" }), deliver: () => assert.fail("quiet result must not deliver"),
  });
  t.after(async () => { service.close(); await f.commands.close(); assert.deepEqual(f.effectErrors, []); });
  await f.commands.mutate(() => { service.enqueue(event); });
  await service.tick(false); await turn();
  assert.equal(service.isBusy(), true);
  service.close();
  assert.equal(service.isBusy(), false);
  assert.equal(f.commands.db.agentWakes!.events[0].status, "running");
});

test("a failed credit-notice commit retries its receipt without rerunning the model or duplicating the message", async t => {
  const resetAt = '2026-11-01T04:15:00.000Z';
  let rejectNotice = true, calls = 0;
  const f = fixture(async draft => { if (rejectNotice && draft.agentWakes!.events[0]?.status === 'failed') throw new Error('notice storage unavailable'); });
  const service = createAgentWakeService({ commands: f.commands, state: () => f.commands.db.agentWakes!, commit: () => f.commands.markDirty(), candidates: () => [], busy: () => false, valid: () => true,
    execute: async () => { calls++; throw Object.assign(new Error('credit hold'), { code: 'CREDIT_INSUFFICIENT', details: { resetAt, requiredCredits: 5 } }); }, deliver() {},
    settled: (item, result, status) => {
      if (status !== 'failed' || !result.billingNotice || f.commands.db.messages.some(message => message.id === item.id)) return;
      f.commands.db.messages.push({ id: item.id, conversationId: item.conversationId, senderId: item.agentId, text: '本次回复暂未完成。', createdAt: new Date().toISOString(), reactions: {}, billingNotice: result.billingNotice, billingNoticeOwnerId: item.ownerId });
      f.commands.markDirty();
    },
  });
  t.after(async () => { service.close(); await f.commands.close(); assert.deepEqual(f.effectErrors, []); });
  await f.commands.mutate(() => { service.enqueue(event); });
  await service.tick(false); await turn();
  assert.equal(calls, 1); assert.equal(f.commands.snapshot().agentWakes!.events[0].status, 'running');
  assert(!f.commands.snapshot().messages.some(message => message.id === event.id));
  rejectNotice = false;
  await service.tick(false, false); await service.tick(false, false);
  assert.equal(calls, 1); assert.equal(f.commands.snapshot().agentWakes!.events[0].status, 'failed');
  const messages = f.commands.snapshot().messages.filter(message => message.id === event.id);
  assert.equal(messages.length, 1); assert.deepEqual(messages[0].billingNotice, { type: 'credit_insufficient', resetAt });
  assert.equal(service.isBusy(), false);
});
