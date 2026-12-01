import test from "node:test";
import assert from "node:assert/strict";
import { createSeed, type Database } from "./seed.js";
import { createStateCommands } from "./state-commands.js";
import { createAgentMemoryService } from "./agent-memory.js";
import { createAgentWorkspaceService } from "./agent-workspace.js";
import type { ReplyContext } from "./provider.js";
import type { WakeInput } from "./agent-wake.js";

const gate = () => { let open!: () => void; return { promise: new Promise<void>(resolve => { open = resolve; }), open: () => open() }; };

function fixture(generate: (context: ReplyContext) => Promise<void>) {
  const clock = Date.parse("2026-10-25T00:00:00Z"), initial = createSeed(); initial.revision = 1;
  initial.messages = [{ id: "memory-source", senderId: "me", conversationId: "direct-corn", text: "I prefer short responses", createdAt: new Date(clock - 3_600_000).toISOString(), reactions: {} }];
  let saved = structuredClone(initial), held = false, writes = 0;
  const commands = createStateCommands({ initial, adapter: {
    async acquire() { assert.equal(held, false); held = true; return async () => { held = false; }; },
    async loadIfChanged(revision) { return revision === saved.revision ? undefined : structuredClone(saved); },
    async persist(next) { assert.equal(held, true); writes++; saved = structuredClone(next); },
  } });
  const workspace = createAgentWorkspaceService({ commands, db: commands.db, managedBackground: true, commit: () => commands.markDirty(), now: () => clock,
    actor: () => commands.db.principals[0], execute: async () => ({ text: "", failed: false }), deliver() {}, capacity: () => true });
  const events: WakeInput[] = [];
  const service = createAgentMemoryService({ commands, db: commands.db, workspace, commit: () => commands.markDirty(), now: () => clock, timezone: () => "Asia/Shanghai", canRun: () => true,
    enqueue(event) { events.push(event); commands.markDirty(); }, provider: { mode: "openai-compatible", async generate(context) { assert.equal(held, false); await generate(context); return ""; } } });
  return { commands, service, events, workspace, writes: () => writes, saved: () => saved,
    external(change: (state: Database) => void) { change(saved); saved.revision!++; },
    async close() { workspace.close(); await commands.close(); } };
}

test("daily memory preflight is pure and concurrent duplicate completions persist one memory and cursor", async t => {
  const entered = gate(), release = gate(); let calls = 0;
  const f = fixture(async context => { calls++; entered.open(); await release.promise;
    await context.workspace!.execute("update_memory", { revision: context.workspace!.identity.revision, content: "Prefers short responses" }, "stage"); });
  t.after(async () => { release.open(); await f.close(); });
  assert.equal(f.service.hasDueWork(), true);
  assert.equal(f.commands.db.agentWorkspaces, undefined, "a preflight must not initialize durable workspaces");
  assert.equal(f.writes(), 0);
  await f.commands.mutate(() => f.service.tick());
  const event = f.events[0], signal = new AbortController().signal;
  const first = f.service.execute(event, signal); await entered.promise;
  const second = f.service.execute(event, signal); release.open();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(f.saved().agentWorkspaces!.corn.identity.memory, "Prefers short responses");
  assert.equal(f.saved().agentWorkspaces!.corn.memoryReview!.throughMessageId, "memory-source");
  const writes = f.writes(); await f.service.execute(event, signal);
  assert.equal(calls, 1); assert.equal(f.writes(), writes);
  assert.equal(f.service.hasDueWork(), false);
});

test("daily memory cursor commit rejects source or ownership changes made by another instance during provider I/O", async t => {
  for (const change of ["deleted source", "owner removed", "edited source"] as const) await t.test(change, async t => {
    const entered = gate(), release = gate();
    const f = fixture(async () => { entered.open(); await release.promise; });
    t.after(async () => { release.open(); await f.close(); });
    await f.commands.mutate(() => f.service.tick());
    const running = f.service.execute(f.events[0], new AbortController().signal); await entered.promise;
    f.external(state => {
      if (change === "deleted source") state.messages[0].deletedAt = new Date().toISOString();
      else if (change === "edited source") state.messages[0].text = "Please forget the previous statement";
      else state.conversations.find(chat => chat.id === "direct-corn")!.memberIds = ["corn"];
    });
    const writes = f.writes(); release.open();
    assert.match((await running).reason!, /已更新/);
    assert.equal(f.writes(), writes);
    assert.equal(f.saved().agentWorkspaces!.corn.memoryReview!.throughMessageId, undefined);
  });
});
