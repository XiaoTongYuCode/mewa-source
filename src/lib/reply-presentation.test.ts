import assert from "node:assert/strict";
import test from "node:test";
import type { Principal } from "../types";
import type { AgentAvatarActivity } from "../avatar-types";
import { pendingReplyMessages, pendingReplyPrincipals } from "./reply-presentation";

const agent = (id: string): Principal => ({ id, name: id, kind: "agent", avatar: "", bio: "", online: true });
const principals: Principal[] = [agent("corn"), agent("milo"), { ...agent("me"), kind: "human" }];
const conversation = { id: "group", memberIds: ["me", "corn", "milo"] };
const activity = (principalId = "corn", phase: AgentAvatarActivity["phase"] = "responding", conversationId = "group"): AgentAvatarActivity => ({
  principalId, phase, conversationId, runId: `reply-${principalId}`, updatedAt: new Date().toISOString(),
});

test("pending replies show each current agent once and stay scoped to the selected chat", () => {
  const data = { principals, replying: [
    { conversationId: "elsewhere", principalIds: ["corn"] },
    { conversationId: "group", principalIds: ["corn", "corn", "milo", "me", "missing"] },
  ], avatarActivities: [activity(), activity("milo"), activity("me")] };
  assert.deepEqual(pendingReplyPrincipals(data, conversation, true).map((person) => person.id), ["corn", "milo"]);
  assert.deepEqual(pendingReplyPrincipals(data, { ...conversation, id: "empty" }, true), []);
});

test("disconnect hides stale pending state and reconnect restores only current state", () => {
  const data = { principals, replying: [{ conversationId: "group", principalIds: ["corn"] }], avatarActivities: [activity()] };
  assert.deepEqual(pendingReplyPrincipals(data, conversation, false), []);
  assert.equal(pendingReplyPrincipals(data, conversation, true)[0]?.id, "corn");
  assert.deepEqual(pendingReplyPrincipals({ principals, replying: [] }, conversation, true), []);
});

test("queued, thinking, tools and missing activity never show a body loading bubble", () => {
  const data = { principals, replying: [{ conversationId: "group", principalIds: ["corn"] }] };
  assert.deepEqual(pendingReplyPrincipals(data, conversation, true), []);
  for (const phase of ["queued", "thinking", "tool"] as const) {
    assert.deepEqual(pendingReplyPrincipals({ ...data, avatarActivities: [activity("corn", phase)] }, conversation, true), [], phase);
  }
  assert.deepEqual(pendingReplyPrincipals({ ...data, avatarActivities: [activity("corn", "responding", "elsewhere")] }, conversation, true), []);
  assert.deepEqual(pendingReplyPrincipals({ ...data, avatarActivities: [activity()] }, conversation, true), [principals[0]]);
  assert.deepEqual(pendingReplyPrincipals({ ...data, replying: [], avatarActivities: [activity()] }, conversation, true), []);
});

test("completed, failed, or removed-agent jobs cannot leave a loading placeholder", () => {
  assert.deepEqual(pendingReplyPrincipals({ principals }, conversation, true), []);
  assert.deepEqual(pendingReplyPrincipals({ principals, replying: [] }, conversation, true), []);
  assert.deepEqual(pendingReplyPrincipals({ principals, replying: [{ conversationId: "group", principalIds: ["corn"] }], avatarActivities: [activity()] }, { ...conversation, memberIds: ["me", "milo"] }, true), []);
});

test('prefilled bubbles share reply run identities and disappear into the first real paragraph', () => {
  const data = { principals, messages: [], replying: [{ conversationId: 'group', principalIds: ['corn', 'milo'] }], avatarActivities: [activity(), activity('milo'), activity()] };
  const placeholders = pendingReplyMessages(data, conversation, true);
  assert.deepEqual(placeholders.map(message => message.id), ['reply-corn', 'reply-milo']);
  const first = { ...placeholders[0], text: '第一段完整内容', generating: true };
  assert.deepEqual(pendingReplyMessages({ ...data, messages: [first] }, conversation, true).map(message => message.id), ['reply-milo']);
  assert.equal(pendingReplyMessages({ ...data, messages: [{ ...first, generating: undefined }, placeholders[1]] }, conversation, true).length, 0);
  assert.equal(pendingReplyMessages({ ...data, replying: [] }, conversation, true).length, 0);
  assert.equal(pendingReplyMessages(data, conversation, false).length, 0);
  assert.equal(pendingReplyMessages(data, { ...conversation, id: 'elsewhere' }, true).length, 0);
});

test('two active runs from one agent get separate prefills without borrowing a prior reply', () => {
  const data = { principals, messages: [], replying: [{ conversationId: 'group', principalIds: ['corn'] }],
    avatarActivities: [activity(), { ...activity(), runId: 'reply-next' }] };
  assert.deepEqual(pendingReplyMessages(data, conversation, true).map(message => message.id), ['reply-corn', 'reply-next']);
  const old = { id: 'reply-old', senderId: 'corn', conversationId: 'group', text: '之前的消息', createdAt: activity().updatedAt, reactions: {} };
  assert.equal(pendingReplyMessages({ ...data, messages: [old] }, conversation, true).length, 2);
});
