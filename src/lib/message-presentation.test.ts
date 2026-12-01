import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message } from '../types';
import { formatConversationTime, isMessageUnread, ReadReceiptCoordinator, startsMessageInterval } from './message-presentation';

const message = (createdAt: string): Message => ({ id: 'm1', conversationId: 'c1', senderId: 'xia', text: 'hello', createdAt, reactions: {} });

test('conversation timestamps distinguish today, another day and another year', () => {
  const now = new Date(2026, 9, 9, 18, 0);
  assert.equal(formatConversationTime(new Date(2026, 9, 9, 7, 3).toISOString(), now), '07:03');
  assert.equal(formatConversationTime(new Date(2026, 9, 8, 23, 59).toISOString(), now), '10月8日 23:59');
  assert.equal(formatConversationTime(new Date(2025, 11, 31, 8, 0).toISOString(), now), '2025年12月31日 08:00');
});

test('time separators start the history, cross midnight, and include the exact five minute boundary', () => {
  const previous = message(new Date(2026, 9, 9, 10, 0).toISOString());
  assert.equal(startsMessageInterval(previous), true);
  assert.equal(startsMessageInterval(message(new Date(2026, 9, 9, 10, 4, 59).toISOString()), previous), false);
  assert.equal(startsMessageInterval(message(new Date(2026, 9, 9, 10, 5).toISOString()), previous), true);
  assert.equal(startsMessageInterval(message(new Date(2026, 9, 10, 0, 0).toISOString()), message(new Date(2026, 9, 9, 23, 59).toISOString())), true);
});

test('server receipts govern unread status without crossing actors or admitting later invitees', () => {
  const m = { ...message('2026-10-09T10:00:00Z'), recipientIds: ['me', 'corn'], readBy: { corn: '2026-10-09T10:00:00Z' } };
  assert.equal(isMessageUnread(m, 'me', '2099-01-01T00:00:00Z'), true);
  assert.equal(isMessageUnread(m, 'corn'), false);
  assert.equal(isMessageUnread(m, 'new-member'), false);
  assert.equal(isMessageUnread({ ...m, readBy: { ...m.readBy, me: '2026-10-09T10:01:00Z' } }, 'me'), false);
  assert.equal(isMessageUnread({ ...m, deletedAt: '2026-10-09T10:02:00Z' }, 'me'), false);
});

test('read writes coalesce snapshots, retry failures and isolate conversation and identity', () => {
  const reads = new ReadReceiptCoordinator();
  const first = reads.begin('me', 'room-a', 'm1')!;
  assert.ok(first);
  assert.equal(reads.begin('me', 'room-a', 'm1'), null);
  assert.equal(reads.begin('me', 'room-a', 'm2'), null);
  assert.ok(reads.begin('xia', 'room-a', 'm1'));
  assert.ok(reads.begin('me', 'room-b', 'm1'));
  reads.finish(first, false);
  const retry = reads.begin('me', 'room-a', 'm1')!;
  assert.ok(retry);
  reads.finish(first, true);
  assert.equal(reads.begin('me', 'room-a', 'm1'), null);
  reads.finish(retry, true);
  assert.equal(reads.begin('me', 'room-a', 'm1'), null);
  assert.ok(reads.begin('me', 'room-a', 'm2'));
});

test('an old identity generation cannot finish or block the new A-B-A session', () => {
  const reads = new ReadReceiptCoordinator();
  const old = reads.begin('me', 'room', 'm1', 0)!;
  const current = reads.begin('me', 'room', 'm1', 2)!;
  assert.ok(current);
  reads.finish(old, false);
  assert.equal(reads.begin('me', 'room', 'm1', 2), null);
  reads.finish(current, true);
  assert.equal(reads.begin('me', 'room', 'm1', 2), null);
});
