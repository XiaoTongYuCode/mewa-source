import assert from "node:assert/strict";
import test from "node:test";
import { createViewDependencies } from "./view-dependencies.js";
import { createSeed } from "./seed.js";
import { freezeStateValue } from "./database-snapshot.js";
import type { AgentWorkItem } from "./agent-work.js";

function fixture() {
  const db = createSeed(), agent = db.principals.find(item => item.id === "corn")!;
  const chats = db.conversations.filter(chat => chat.memberIds.includes("me") && chat.memberIds.includes("corn"));
  const work: AgentWorkItem = { id: "goal", ownerId: "me", agentId: "corn", conversationId: "direct-corn", sourceKey: "source", title: "Goal", instruction: "Read", status: "active", revision: 1,
    createdAt: "2026-10-28T00:00:00Z", updatedAt: "2026-10-28T00:00:00Z", step: 1, taskHistory: [{ taskId: "task", step: 1, status: "completed", result: "First result" }], attempts: 0 };
  db.agentWork = { items: [work] };
  return { db, agent, chats, work };
}

test("canonical view dependencies agree across PostgreSQL jsonb field order and frozen snapshots", () => {
  const f = fixture(), versions = createViewDependencies();
  const first = versions.work(f.db, f.agent, f.chats);
  const reordered = JSON.parse(JSON.stringify(f.db, (_key, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).reverse()) : value));
  freezeStateValue(reordered);
  assert.equal(versions.work(reordered, f.agent, f.chats), first);
  assert.equal(createViewDependencies().work(reordered, f.agent, f.chats), first);
  f.db.revision = 100;
  f.db.messages.push({ id: "irrelevant", conversationId: "direct-corn", senderId: "me", text: "Unrelated", reactions: {}, createdAt: "2026-10-28T00:00:00Z" });
  assert.equal(versions.work(f.db, f.agent, f.chats), first);
});

test("mutable and shallow-frozen rows never reuse a hash after a nested result changes", () => {
  const f = fixture(), versions = createViewDependencies();
  Object.freeze(f.work);
  const first = versions.work(f.db, f.agent, f.chats);
  f.work.taskHistory[0].result = "Changed nested result";
  assert.notEqual(versions.work(f.db, f.agent, f.chats), first);
});

test("schedule content, claims and source validity are explicit view dependencies", () => {
  const f = fixture(), versions = createViewDependencies();
  f.db.agentWorkspaces = { corn: { agentId: "corn", identity: { mainPrompt: "", soul: "", memory: "", revision: 1, updatedAt: "now", memoryUpdatedAt: null }, activities: [], approvals: [], claims: {}, toolResults: {}, schedules: [{
    id: "scheduled", agentId: "corn", sourceMessageId: "request", title: "Reminder", prompt: "Research", schedule: { kind: "interval", minutes: 60, timezone: "UTC" },
    status: "active", nextRunAt: "2026-10-29T00:00:00Z", lastRunAt: null, lastRunStatus: null, createdAt: "now", updatedAt: "now", revision: 1, running: false,
  }] } };
  f.db.messages.push({ id: "request", conversationId: "direct-corn", senderId: "me", text: "Set reminder", reactions: {}, createdAt: "now" });
  const before = versions.work(f.db, f.agent, f.chats);
  f.db.agentWorkspaces.corn.claims.scheduled = { runId: "run", dueAt: "now" };
  const claimed = versions.work(f.db, f.agent, f.chats); assert.notEqual(claimed, before);
  f.db.messages.find(message => message.id === "request")!.deletedAt = "now";
  assert.notEqual(versions.work(f.db, f.agent, f.chats), claimed);
});
