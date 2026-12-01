import test from 'node:test';
import assert from 'node:assert/strict';
import { messageRenderKey, optimisticMessage, reactionChoice, unconfirmedMessages, withReaction } from './outgoing-feedback';
import { ConversationDraftStore, editDraft } from './ui-state';

const payload = { actorId: 'me', conversationId: 'room', text: 'hello' };

test('a websocket receipt replaces precisely its optimistic bubble, including redirects', () => {
  const local = optimisticMessage(payload, 'request', 100);
  const other = optimisticMessage(payload, 'other-request', 101);
  const saved = { ...local.message, id: 'saved', conversationId: 'side-chat' };
  assert.deepEqual(unconfirmedMessages([saved], [local, other]), [other]);
  assert.equal(messageRenderKey(saved), messageRenderKey(local.message));
  assert.deepEqual(unconfirmedMessages([{ ...saved, senderId: 'someone-else' }], [local]), [local]);
  assert.deepEqual(unconfirmedMessages([{ ...saved, clientRequestId: undefined }], [local]), [local]);
});

test('HTTP success stays visible until the snapshot includes it, without requiring the receipt twice', () => {
  const local = optimisticMessage(payload, 'request');
  const saved = { ...local, pending: false, message: { ...local.message, id: 'saved' } };
  assert.deepEqual(unconfirmedMessages([], [saved]), [saved]);
  assert.deepEqual(unconfirmedMessages([{ ...saved.message, clientRequestId: undefined }], [saved]), []);
});

test('attachment and quote use the original content immediately; feedback is scoped and never restored pending', () => {
  const storage = new Map<string, string>();
  const adapter = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); }, removeItem: (key: string) => { storage.delete(key); } };
  const store = new ConversationDraftStore(adapter);
  const attachment = { name: 'photo.png', url: 'data:image/png;base64,AA', type: 'image' as const, size: '1 KB' };
  const local = optimisticMessage({ ...payload, attachment, replyToId: 'quote' }, 'request', 100);
  store.update('me', 'room', entry => ({ ...entry, composer: editDraft(entry.composer, 'hello'), sending: true,
    outgoing: [local], reactions: { quote: { emoji: '❤️', pending: true, startedAt: 100 } } }));
  assert.equal(store.get('me', 'room').outgoing?.[0].message.attachment, attachment);
  assert.equal(store.get('me', 'room').outgoing?.[0].message.replyToId, 'quote');
  assert.equal(store.get('me', 'room').outgoing?.[0].startedAt, 100);
  assert.equal(store.get('me', 'another').outgoing, undefined);
  assert.equal(store.get('other', 'room').outgoing, undefined);
  const reloaded = new ConversationDraftStore(adapter).get('me', 'room');
  assert.equal(reloaded.composer.draft, 'hello');
  assert.equal(reloaded.sending, false);
  assert.equal(reloaded.outgoing, undefined);
  assert.equal(reloaded.reactions, undefined);
});

test('optimistic reactions replace only our choice and merge concurrent participants', () => {
  const original = { ...optimisticMessage(payload, 'r').message, reactions: { '❤️': ['me', 'friend'], '😂': ['other'] } };
  const change = { emoji: '😂', pending: true, startedAt: 100 };
  const projected = withReaction(original, 'me', change);
  assert.deepEqual(projected.reactions, { '❤️': ['friend'], '😂': ['other', 'me'] });
  assert.deepEqual(original.reactions, { '❤️': ['me', 'friend'], '😂': ['other'] });
  assert.equal(reactionChoice(projected, 'me'), '😂');
  const concurrent = { ...original, reactions: { ...original.reactions, '🙏': ['new-friend'] } };
  assert.deepEqual(withReaction(concurrent, 'me', change).reactions['🙏'], ['new-friend']);
  assert.deepEqual(withReaction(projected, 'me', { emoji: null, pending: true, startedAt: 100 }).reactions, { '❤️': ['friend'], '😂': ['other'] });
  assert.equal(withReaction(projected, 'me', change), projected);
  assert.equal(withReaction(original, 'me'), original, 'rollback uses canonical reactions');
  const deleted = { ...original, deletedAt: new Date().toISOString() };
  assert.equal(withReaction(deleted, 'me', change), deleted);
});
