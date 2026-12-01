import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bootstrap, Conversation, Message } from '../types';
import { committedSnapshotUpdate } from './query-cache-snapshot';

const conversation: Conversation = { id: 'room', kind: 'group', name: 'Room', memberIds: ['me', 'friend'], createdAt: '2026-10-28T00:00:00Z' };
const message: Message = { id: 'message', conversationId: 'room', senderId: 'me', text: 'Hello', reactions: {}, createdAt: '2026-10-28T00:00:01Z' };
const snapshot = (): Bootstrap => ({ principals: [], friendIds: [], conversations: [conversation], messages: [], version: 1, revision: 10, provider: 'demo' });

test('committed messages appear immediately without mutating or claiming a complete newer snapshot', () => {
  const original = snapshot();
  const next = committedSnapshotUpdate('/messages', 'POST', message, 'me')!(original);
  assert.deepEqual(next.messages, [message]);
  assert.deepEqual(original.messages, []);
  assert.equal(next.revision, 10);
  const reacted = { ...message, reactions: { '❤️': ['friend'] } };
  const updated = committedSnapshotUpdate('/reactions', 'POST', reacted, 'me')!(next);
  assert.deepEqual(updated.messages, [reacted]);
  const deleted = { ...message, text: '', deletedAt: '2026-10-28T00:00:02Z' };
  assert.deepEqual(committedSnapshotUpdate('/messages/message', 'DELETE', deleted, 'me')!(updated).messages, [deleted]);
});

test('a late message cannot resurrect a conversation removed by a newer membership snapshot', () => {
  const removed = { ...snapshot(), conversations: [] };
  assert.equal(committedSnapshotUpdate('/messages', 'POST', message, 'me')!(removed), removed);
});

test('a committed membership removal clears conversation-scoped private state', () => {
  const original = { ...snapshot(), messages: [message], replying: [{ conversationId: 'room', principalIds: ['friend'] }] };
  const next = committedSnapshotUpdate('/conversations/room/members', 'POST', { ...conversation, memberIds: ['friend'] }, 'me')!(original);
  assert.deepEqual(next.conversations, []);
  assert.deepEqual(next.messages, []);
  assert.deepEqual(next.replying, []);
  assert.equal(original.messages.length, 1);
});

test('only complete known response contracts can patch the snapshot', () => {
  for (const value of [null, {}, { id: 'message' }, { ...message, reactions: null }]) assert.equal(committedSnapshotUpdate('/messages', 'POST', value, 'me'), undefined);
  assert.equal(committedSnapshotUpdate('/unknown', 'POST', message, 'me'), undefined);
  const changed = { ...conversation, name: 'New room' };
  assert.deepEqual(committedSnapshotUpdate('/conversations/room', 'PATCH', changed, 'me')!(snapshot()).conversations, [changed]);
});
