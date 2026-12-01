import assert from "node:assert/strict";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import express from "express";
import { createAgentWorkspaceService, type WorkspaceServiceOptions } from "./agent-workspace.js";
import { createSeed, type Database } from "./seed.js";
import { createStateCommands } from "./state-commands.js";
import type { FileStore } from "./file-store.js";

const gate = () => { let open!: () => void; return { promise: new Promise<void>(resolve => { open = resolve; }), open: () => open() }; };
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
const scheduleInput = { title: "Command reminder", prompt: "Check the source documents.", schedule: { kind: "interval", minutes: 1, timezone: "Asia/Shanghai" } };

async function fixture(t: TestContext, options: { persist?: (draft: Database) => Promise<void>; execute?: WorkspaceServiceOptions["execute"]; dispatchSchedule?: WorkspaceServiceOptions["dispatchSchedule"]; fileStore?: FileStore } = {}) {
  const initial = createSeed(); initial.revision = 1;
  const source = { id: "command-source", conversationId: "direct-corn", senderId: "me", text: "Please remember my preference and schedule a reminder.", createdAt: new Date().toISOString(), reactions: {} };
  initial.messages.push(source);
  let saved = structuredClone(initial), held = false, clock = Date.now(), leases = 0;
  const effectErrors: unknown[] = [];
  const commands = createStateCommands({ initial, onEffectError: error => effectErrors.push(error), adapter: {
    async acquire() { leases++; assert.equal(held, false); held = true; return async () => { held = false; }; },
    async loadIfChanged(revision) { return revision === saved.revision ? undefined : structuredClone(saved); },
    async persist(draft) { await options.persist?.(draft); saved = structuredClone(draft); },
  } });
  const service = createAgentWorkspaceService({ commands, db: commands.db, commit: () => commands.markDirty(), now: () => clock, managedBackground: true,
    actor: () => commands.db.principals.find(item => item.id === "me")!, capacity: () => true, fileStore: options.fileStore,
    execute: options.execute ?? (async () => ({ text: "", failed: false })),
    dispatchSchedule: options.dispatchSchedule,
    deliver: (agent, chat, runId, text) => { commands.db.messages.push({ id: runId, conversationId: chat.id, senderId: agent.id, text, createdAt: new Date(clock).toISOString(), reactions: {} }); },
  });
  const app = express(); app.use(express.json()); service.register(app);
  app.use((error: { status?: number; message: string; code?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error.status ?? 503).json({ error: error.message, code: error.code }));
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert(address && typeof address !== "string");
  t.after(async () => { service.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await commands.close(); assert.deepEqual(effectErrors, []); });
  const api = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/agents/corn${path}`, { method, headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() };
  };
  const tools = (runId = "command-run") => service.tools(commands.db.principals.find(p => p.id === "corn")!, commands.db.conversations.find(c => c.id === "direct-corn")!, source, runId, () => true)!;
  return { commands, service, api, tools, held: () => held, leases: () => leases, advance: (ms: number) => { clock += ms; } };
}

test("workspace reads are pure and HTTP success waits for asynchronous persistence acknowledgement", async t => {
  const entered = gate(), acknowledged = gate(); let shouldWait = false;
  const f = await fixture(t, { persist: async () => { if (shouldWait) { entered.open(); await acknowledged.promise; } } });
  const agent = f.commands.db.principals.find(p => p.id === "corn")!;
  f.service.view(agent); f.service.workspace(agent); f.service.goalSchedules(agent);
  assert.equal(f.commands.db.agentWorkspaces, undefined);
  const first = await f.api("/workspace"); assert.equal(first.status, 200);
  shouldWait = true;
  let replied = false;
  const changed = f.api("/identity", { revision: first.data.identity.revision, memory: "Committed preference" }, "PATCH").then(value => { replied = true; return value; });
  await entered.promise;
  assert.equal(replied, false);
  assert.equal(f.service.view(agent).identity.memory, first.data.identity.memory);
  acknowledged.open();
  assert.equal((await changed).status, 200);
  assert.equal(f.service.view(agent).identity.memory, "Committed preference");
});

test("memory tools serialize concurrent revisions without writing frozen published state", async t => {
  const f = await fixture(t);
  await f.api("/workspace");
  const first = f.tools("first"), second = f.tools("second");
  const revision = first.readIdentity().revision;
  const results = await Promise.all([first.execute("update_memory", { revision, content: "first accepted" }, "one"), second.execute("update_memory", { revision, content: "stale overwrite" }, "two")]);
  assert.equal(results[0].saved, true);
  assert.equal(results[1].code, "REVISION_CONFLICT");
  assert.equal(first.readIdentity().memory, "first accepted");
  await first.onTool("read_identity", "audit", true);
  assert.ok(f.commands.db.agentWorkspaces!.corn.activities.some(activity => activity.id === "first:audit"));
});

test("scheduler claim is committed before external execution and a pause fences the late result", async t => {
  const claim = gate(), acknowledged = gate(), provider = gate(); let calls = 0;
  let activeSignal: AbortSignal | undefined;
  const f = await fixture(t, {
    persist: async draft => { if (draft.agentWorkspaces?.corn.schedules[0]?.running) { claim.open(); await acknowledged.promise; } },
    execute: async (_agent, _chat, _source, signal) => { activeSignal = signal; assert.equal(f.held(), false); calls++; await provider.promise; return { text: "late result", failed: false }; },
  });
  const created = await f.api("/schedules", scheduleInput); assert.equal(created.status, 201);
  const schedule = created.data.schedules[0];
  const running = f.api(`/schedules/${schedule.id}/run`, { revision: schedule.revision });
  await claim.promise; assert.equal(calls, 0);
  acknowledged.open(); assert.equal((await running).status, 202); await turn(); assert.equal(calls, 1);
  const current = f.commands.db.agentWorkspaces!.corn.schedules[0];
  assert.equal((await f.api(`/schedules/${schedule.id}`, { revision: current.revision, status: "paused" }, "PATCH")).status, 200);
  assert.equal(activeSignal?.aborted, true, "pause aborts the executor after the committed claim is removed");
  provider.open(); await turn();
  assert.equal(f.commands.db.agentWorkspaces!.corn.schedules[0].status, "paused");
  assert.ok(!f.commands.db.messages.some(message => message.text === "late result"));
});

test("failed asynchronous schedule result commits retry the generated result once", async t => {
  let calls = 0, fail = true;
  const f = await fixture(t, { persist: async draft => { if (fail && draft.messages.some(message => message.text === "durable result")) { fail = false; throw new Error("commit unavailable"); } },
    execute: async () => { calls++; return { text: "durable result", failed: false }; },
  });
  const created = await f.api("/schedules", scheduleInput), schedule = created.data.schedules[0];
  assert.equal((await f.api(`/schedules/${schedule.id}/run`, { revision: schedule.revision })).status, 202);
  await turn(); assert.equal(calls, 1);
  assert.ok(!f.commands.db.messages.some(message => message.text === "durable result"));
  const beforeRetry = f.leases();
  for (let i = 0; i < 10; i++) await f.service.tick(false);
  assert.equal(f.leases(), beforeRetry, "backoff waiting does not acquire a write lease");
  f.advance(1_001); await f.service.tick(false);
  assert.equal(calls, 1);
  assert.equal(f.commands.db.messages.filter(message => message.text === "durable result").length, 1);
});

test("failed coordinated schedule settlement retries outside its revoked command draft", async t => {
  let runId = "", fail = false, writes = 0;
  const f = await fixture(t, {
    persist: async () => { writes++; if (fail) throw new Error("settlement unavailable"); },
    dispatchSchedule: (_agent, _chat, _source, id) => { runId = id; },
    execute: async () => { assert.fail("coordinated settlement cannot rerun the provider"); },
  });
  const created = await f.api("/schedules", scheduleInput), schedule = created.data.schedules[0];
  assert.equal((await f.api(`/schedules/${schedule.id}/run`, { revision: schedule.revision })).status, 202);
  assert.ok(runId);
  fail = true;
  await assert.rejects(f.commands.mutate(() => f.service.finishScheduledRun(runId, false)), /settlement unavailable/);
  assert.equal(f.commands.db.agentWorkspaces!.corn.schedules[0].running, true);
  assert.equal(f.service.isBusy(), true);
  const writesBeforeRetry = writes;
  fail = false;
  await f.service.tick(false);
  assert.equal(writes, writesBeforeRetry + 1, "the retained result reaches persistence without the coordinator repeating settlement");
  assert.equal(f.commands.db.agentWorkspaces!.corn.schedules[0].running, false);
  assert.equal(f.commands.db.agentWorkspaces!.corn.schedules[0].lastRunStatus, "completed");
  assert.deepEqual(f.commands.db.agentWorkspaces!.corn.claims, {});
  assert.equal(f.service.isBusy(), false);
  await f.service.tick(false);
  assert.equal(writes, writesBeforeRetry + 1, "the successfully settled result is removed from the retry cache");
});

test("idle workspaces and future schedules acquire no write lease until a due run is revalidated", async t => {
  let calls = 0;
  const f = await fixture(t, { execute: async () => { calls++; return { text: "", failed: false }; } });
  await f.api("/schedules", scheduleInput);
  const before = f.leases();
  for (let i = 0; i < 20; i++) await f.service.tick();
  assert.equal(f.leases(), before);
  assert.equal(calls, 0);
  f.advance(61_000); await f.service.tick(); await turn();
  assert.ok(f.leases() > before);
  assert.equal(calls, 1);
});

test("generated file I/O runs outside commands and merges without overwriting concurrent memory", async t => {
  const storage = gate(), acknowledged = gate(); let f!: Awaited<ReturnType<typeof fixture>>;
  const fileStore = { save: async () => { assert.equal(f.held(), false); storage.open(); await acknowledged.promise; return { id: "fixture-blob" }; }, discard: async () => {} } as unknown as FileStore;
  f = await fixture(t, { fileStore });
  await f.api("/workspace");
  const tools = f.tools();
  const file = tools.execute("create_file", { name: "result.xlsx", format: "xlsx", revision: 0, workbook: { sheets: [{ name: "Result", rows: [["value"], [3]] }] } }, "file");
  await storage.promise;
  assert.equal((await tools.execute("update_memory", { revision: tools.readIdentity().revision, content: "keep concurrent preference" }, "memory")).saved, true);
  acknowledged.open(); assert.equal((await file).saved, true);
  assert.equal(tools.readIdentity().memory, "keep concurrent preference");
  assert.equal(f.commands.db.agentWorkspaces!.corn.files![0].blobId, "fixture-blob");
  assert.equal((await tools.execute("search_chat", { query: "preference" }, "search")).error, undefined);
});

test("revoked schedule sources persist a pause before returning the manual-run conflict", async t => {
  const f = await fixture(t);
  const tools = f.tools();
  const created = await tools.execute("create_schedule", scheduleInput, "schedule");
  assert.equal(created.created, true);
  const schedule = f.commands.db.agentWorkspaces!.corn.schedules[0];
  await f.commands.mutate(db => { db.messages = db.messages.filter(message => message.id !== "command-source"); f.commands.markDirty(); });
  const response = await f.api(`/schedules/${schedule.id}/run`, { revision: schedule.revision });
  assert.equal(response.status, 409);
  assert.equal(response.data.code, "SCHEDULE_SOURCE_UNAVAILABLE");
  assert.equal(f.commands.db.agentWorkspaces!.corn.schedules[0].status, "paused");
});
