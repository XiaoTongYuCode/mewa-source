import test from "node:test";
import assert from "node:assert/strict";
import { emptyTransientState, parseTransientState } from "./transient-state.js";

test("transient state selects presentation fields and drops invalid or oversized rows", () => {
  const now = new Date().toISOString();
  const state = { ...emptyTransientState(), drafts: [{ id: "run", conversationId: "chat", senderId: "agent", replyToId: "source", text: "public paragraph", createdAt: now, generating: true, reactions: {}, attachment: { url: "secret" }, privateField: "not a DTO" }, { id: "too-large", text: "x".repeat(8001) }], status: [{ id: "run", principalId: "agent", conversationId: "chat", source: "chat", phase: "thinking", startedAt: now, updatedAt: now, tools: [], secret: "not a DTO" }] };
  const parsed = parseTransientState(state)!;
  assert.equal(parsed.drafts.length, 1); assert.equal(parsed.status.length, 1);
  assert.equal("attachment" in parsed.drafts[0], false); assert.equal("privateField" in parsed.drafts[0], false);
  assert.equal("secret" in parsed.status[0], false);
  assert.deepEqual(parseTransientState({ ...state, drafts: Array(33).fill(state.drafts[0]) })!.drafts, []);
  assert.equal(parseTransientState(null), undefined);
});

test("expired and unbounded avatar events cannot reappear after reconnect", () => {
  const event = { id: "e", conversationId: "c", principalId: "p", runId: "r", type: "completed", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 5000).toISOString() };
  const parsed = parseTransientState({ ...emptyTransientState(), events: [event, { ...event, id: "expired", expiresAt: new Date(Date.now() - 1).toISOString() }, { ...event, id: "unbounded", expiresAt: new Date(Date.now() + 120000).toISOString() }], sources: [["r", "message"], ["wrong"], ["r", {}]] })!;
  assert.deepEqual(parsed.events.map(item => item.id), ["e"]);
  assert.deepEqual(parsed.sources, [["r", "message"]]);
});
