import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message } from '../src/types.js';
import { MessageHistoryPublisher } from './message-history-publisher.js';

const message = (id: string, conversationId = 'chat'): Message => ({
  id, conversationId, senderId: 'agent', text: 'saved', createdAt: '2026-10-28T00:00:00.000Z', reactions: {},
});

test('confirmed message intervals retain changes across empty revisions and own their payload', () => {
  const publisher = new MessageHistoryPublisher(4);
  const first = message('first');
  publisher.recordChanges(4, 5, { upserts: [first], removes: [] });
  first.text = 'later local mutation';
  publisher.recordChanges(5, 8, { upserts: [], removes: [] });
  publisher.recordChanges(8, 10, { upserts: [message('second')], removes: [{ id: 'old', conversationId: 'chat' }] });
  const result = publisher.since(4, 'chat');
  assert.equal(result.reset, false);
  assert.deepEqual(result.changes.map(change => change.id), ['first', 'old', 'second']);
  assert.equal(result.changes[0].message?.text, 'saved');
  assert.equal(result.changes[1].removed, true);
  assert.deepEqual(publisher.since(10, 'chat'), { reset: false, changes: [] });
});

test('a missing publication interval resets history and stale results cannot regress it', () => {
  const publisher = new MessageHistoryPublisher(1);
  publisher.recordChanges(1, 2, { upserts: [message('before-gap')], removes: [] });
  publisher.recordChanges(3, 4, { upserts: [message('incomplete')], removes: [] });
  assert.deepEqual(publisher.since(2, 'chat'), { reset: true, changes: [] });
  assert.deepEqual(publisher.since(4, 'chat'), { reset: false, changes: [] });
  publisher.recordChanges(1, 3, { upserts: [message('late')], removes: [] });
  publisher.reset(2);
  publisher.recordChanges(4, 5, { upserts: [message('after-gap')], removes: [] });
  assert.deepEqual(publisher.since(4, 'chat').changes.map(change => change.id), ['after-gap']);
  assert.equal(publisher.since(6, 'chat').reset, true);
});

test('confirmed message changes preserve old-scope removals and payer-only notices', () => {
  const publisher = new MessageHistoryPublisher(1);
  const moved = message('moved', 'new-chat');
  moved.billingNotice = { type: 'credit_insufficient', resetAt: '2026-11-01T00:00:00.000Z' };
  moved.billingNoticeOwnerId = 'payer';
  publisher.recordChanges(1, 2, { upserts: [moved], removes: [{ id: moved.id, conversationId: 'old-chat' }] });
  assert.deepEqual(publisher.since(1, 'old-chat').changes, [{ id: 'moved', conversationId: 'old-chat', removed: true }]);
  const own = publisher.since(1, 'new-chat', 'payer').changes[0].message!;
  const other = publisher.since(1, 'new-chat', 'another-member').changes[0].message!;
  assert.deepEqual(own.billingNotice, moved.billingNotice);
  assert.equal(other.billingNotice, undefined);
  assert(!Object.hasOwn(own, 'billingNoticeOwnerId'));
  assert(!Object.hasOwn(other, 'billingNoticeOwnerId'));
  own.text = 'client mutation';
  assert.equal(publisher.since(1, 'new-chat', 'payer').changes[0].message?.text, 'saved');
});

test('large committed batches reset cursors while retained increments stay bounded', () => {
  const publisher = new MessageHistoryPublisher(1, 2, 1000);
  publisher.recordChanges(1, 2, { upserts: [message('one')], removes: [] });
  publisher.recordChanges(2, 3, { upserts: [message('two')], removes: [] });
  publisher.recordChanges(3, 4, { upserts: [message('three')], removes: [] });
  assert.equal(publisher.since(1, 'chat').reset, true);
  assert.deepEqual(publisher.since(2, 'chat').changes.map(change => change.id), ['two', 'three']);
  publisher.recordChanges(4, 5, { upserts: [message('a'), message('b'), message('c')], removes: [] });
  assert.deepEqual(publisher.since(4, 'chat'), { reset: true, changes: [] });
  const large = { ...message('large'), text: 'x'.repeat(1001) };
  publisher.recordChanges(5, 6, { upserts: [large], removes: [] });
  assert.deepEqual(publisher.since(5, 'chat'), { reset: true, changes: [] });
  publisher.recordChanges(6, 7, { upserts: [message('small')], removes: [] });
  assert.deepEqual(publisher.since(6, 'chat').changes.map(change => change.id), ['small']);
});

test('transient generating drafts never enter committed history', () => {
  const publisher = new MessageHistoryPublisher(1);
  publisher.recordChanges(1, 2, { upserts: [{ ...message('draft'), generating: true }], removes: [] });
  assert.deepEqual(publisher.since(1, 'chat'), { reset: false, changes: [] });
});
