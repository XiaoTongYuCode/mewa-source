import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConversationDraftStore, insertMention, mentionQueryAt, shouldSendOnEnter, messagePreview,
  acknowledgeComposer, canMarkConversationRead, createComposerState, editAttachment, editDraft, editReply,
  chooseAgentMention, chooseComposerMention, composerAgentMentionIds,
  mergeSeenState, mergeSeenValues, parseSeenValues, recordSeen, SendCoordinator, SnapshotCoordinator,
} from './ui-state';
import type { Message } from '../types';
import { setLanguagePreference } from './i18n';
import { isMessageUnread } from './message-presentation';

test('a delayed bootstrap cannot replace a newer WebSocket snapshot', () => {
  const coordinator = new SnapshotCoordinator();
  const session = coordinator.start('me');
  const request = coordinator.beginRequest(session);
  assert.equal(coordinator.acceptWebSocket(session, { revision: 12 }), true);
  assert.equal(coordinator.acceptHttp(request, { revision: 11 }), false);
  assert.equal(coordinator.acceptHttp(request, { revision: 12 }), false);
  assert.equal(coordinator.acceptHttp(request, { revision: 13 }), true);
  assert.equal(coordinator.acceptWebSocket(session, { revision: 12 }), false);
});

test('concurrent refreshes are ordered by the server revision', () => {
  const coordinator = new SnapshotCoordinator();
  const session = coordinator.start('me');
  const first = coordinator.beginRequest(session);
  const second = coordinator.beginRequest(session);
  assert.equal(coordinator.acceptHttp(second, { revision: 20 }), true);
  assert.equal(coordinator.acceptHttp(first, { revision: 19 }), false);
  // Request order alone must not discard a snapshot with a genuinely newer revision.
  assert.equal(coordinator.acceptHttp(first, { revision: 21 }), true);
  assert.equal(coordinator.acceptWebSocket(session, { revision: -1 }), false);
});

test('identity switching invalidates old HTTP, sockets, and mutation sessions, including an ABA switch', () => {
  const coordinator = new SnapshotCoordinator();
  const firstMe = coordinator.start('me');
  const oldRequest = coordinator.beginRequest(firstMe);
  coordinator.acceptWebSocket(firstMe, { revision: 100 });
  const xia = coordinator.start('xia');
  const newMe = coordinator.start('me');
  assert.equal(coordinator.isCurrent(firstMe), false);
  assert.equal(coordinator.isCurrent(xia), false);
  assert.equal(coordinator.acceptHttp(oldRequest, { revision: 101 }), false);
  assert.equal(coordinator.acceptWebSocket(firstMe, { revision: 102 }), false);
  assert.equal(coordinator.acceptWebSocket(newMe, { revision: 3 }), true);
  coordinator.end(firstMe);
  assert.equal(coordinator.isCurrent(newMe), true);
  coordinator.end(newMe);
  assert.equal(coordinator.isCurrent(newMe), false);
});

test('legacy snapshots still reject an old HTTP response after a WebSocket event', () => {
  const coordinator = new SnapshotCoordinator();
  const session = coordinator.start('me');
  const old = coordinator.beginRequest(session);
  assert.equal(coordinator.acceptWebSocket(session, {}), true);
  assert.equal(coordinator.acceptHttp(old, {}), false);
  const first = coordinator.beginRequest(session);
  const second = coordinator.beginRequest(session);
  assert.equal(coordinator.acceptHttp(second, {}), true);
  assert.equal(coordinator.acceptHttp(first, {}), false);
  assert.equal(coordinator.acceptWebSocket(session, { revision: 4 }), true);
  assert.equal(coordinator.acceptHttp(coordinator.beginRequest(session), {}), false);
});

test('a committed mutation fences old HTTP and WebSocket snapshots without claiming catch-up', () => {
  const coordinator = new SnapshotCoordinator(), session = coordinator.start('me');
  coordinator.acceptWebSocket(session, { revision: 10 });
  const pending = coordinator.beginRequest(session);
  assert.equal(coordinator.acceptMutation(session, 12), true);
  assert.equal(coordinator.hasRevision(session, 12), false);
  assert.equal(coordinator.acceptHttp(pending, { revision: 11 }), false);
  assert.equal(coordinator.acceptWebSocket(session, { revision: 11 }), false);
  assert.equal(coordinator.acceptHttp(pending, {}), false);
  assert.equal(coordinator.acceptWebSocket(session, {}), false);
  assert.equal(coordinator.acceptWebSocket(session, { revision: 12 }), true);
  assert.equal(coordinator.hasRevision(session, 12), true);
  assert.equal(coordinator.acceptMutation(session, 12), false, 'already-received commit data must not be overwritten by its response');
});

test('late mutation responses cannot overwrite a newer commit or another identity', () => {
  const coordinator = new SnapshotCoordinator(), session = coordinator.start('me');
  assert.equal(coordinator.acceptMutation(session, 20), true);
  assert.equal(coordinator.acceptMutation(session, 19), false);
  assert.equal(coordinator.acceptMutation(session, Number.NaN), false);
  assert.equal(coordinator.acceptMutation(session, -1), false);
  coordinator.start('other');
  assert.equal(coordinator.acceptMutation(session, 21), false);
  const next = coordinator.start('me');
  assert.equal(coordinator.hasRevision(next, 20), false);
  assert.equal(coordinator.acceptWebSocket(next, { revision: 1 }), true, 'a new session does not inherit the old minimum revision');
});

test('read positions cannot cross identities or move backwards', () => {
  const me = { actorId: 'me', values: { weekend: '2026-10-08T02:00:00.000Z' } };
  assert.equal(recordSeen(me, 'xia', 'weekend', '2026-10-08T03:00:00.000Z'), me);
  assert.equal(recordSeen(me, 'me', 'weekend', '2026-10-08T01:00:00.000Z'), me);
  const next = recordSeen(me, 'me', 'weekend', '2026-10-08T03:00:00.000Z');
  assert.equal(next.values.weekend, '2026-10-08T03:00:00.000Z');
  assert.equal(me.values.weekend, '2026-10-08T02:00:00.000Z');
});

test('only a visible tab with an open conversation is eligible to mark messages read', () => {
  const activeVisible = true;
  assert.equal(canMarkConversationRead(activeVisible, 'hidden'), false);
  assert.equal(canMarkConversationRead(activeVisible, 'visible'), true);
  assert.equal(canMarkConversationRead(false, 'visible'), false);
});

test('a stale tab preserves the other tab read positions when persisting its own progress', () => {
  const old = '2026-10-08T01:00:00.000Z';
  const first = '2026-10-08T02:00:00.000Z';
  const second = '2026-10-08T03:00:00.000Z';
  const initial = { actorId: 'me', values: { corn: old, weekend: old } };
  const tabA = recordSeen(initial, 'me', 'corn', first);
  const staleTabB = recordSeen(initial, 'me', 'weekend', second);
  const persisted = mergeSeenValues(staleTabB.values, tabA.values);
  assert.deepEqual(persisted, { corn: first, weekend: second });
  assert.equal(staleTabB.values.corn, old, 'the merge must not mutate the stale source');
});

test('cross-tab storage events converge by max and unchanged events cannot trigger a feedback loop', () => {
  const a = { actorId: 'me', values: { corn: '2026-10-08T02:00:00.000Z' } };
  const b = { actorId: 'me', values: { weekend: '2026-10-08T03:00:00.000Z' } };
  const mergedA = mergeSeenState(a, 'me', b.values);
  const mergedB = mergeSeenState(b, 'me', a.values);
  assert.deepEqual(mergedA.values, mergedB.values);
  assert.equal(mergeSeenState(mergedA, 'me', mergedB.values), mergedA);
  assert.equal(mergeSeenState(mergedB, 'me', mergedA.values), mergedB);
  assert.equal(mergeSeenState(mergedA, 'xia', { corn: '2026-10-08T04:00:00.000Z' }), mergedA);
  assert.equal(mergeSeenState(mergedA, 'me', { corn: '2026-10-08T01:00:00.000Z' }), mergedA);
});

test('invalid persisted read maps are ignored without dropping valid timestamp entries', () => {
  for (const raw of [null, '{bad', 'null', '[]', '1']) assert.deepEqual(parseSeenValues(raw), {});
  assert.deepEqual(parseSeenValues(JSON.stringify({ corn: '2026-10-08T02:00:00.000Z', invalid: 'unknown', numeric: 1 })), { corn: '2026-10-08T02:00:00.000Z' });
});

const quote: Message = { id: 'quote-1', conversationId: 'weekend', senderId: 'xia', text: 'original', createdAt: '2026-10-08T02:00:00.000Z', reactions: {} };
const attachment = { name: 'photo.jpg', type: 'image' as const, url: 'data:image/jpeg;base64,ONE', size: '1 KB' };

test('a send acknowledgement preserves the next draft and newly selected attachment', () => {
  const sent = editReply(editAttachment(editDraft(createComposerState(), 'first message'), attachment), quote);
  const nextFile = { ...attachment, name: 'next.jpg', url: 'data:image/jpeg;base64,TWO' };
  const edited = editAttachment(editDraft(sent, 'next message'), nextFile);
  const acknowledged = acknowledgeComposer(edited, sent);
  assert.equal(acknowledged.draft, 'next message');
  assert.equal(acknowledged.attachment, nextFile);
  assert.equal(acknowledged.reply, null);
  const newQuote = { ...quote, id: 'quote-2' };
  assert.equal(acknowledgeComposer(editReply(sent, newQuote), sent).reply, newQuote);
});

test('acknowledgements clear only unchanged fields and retain deliberate edits back to the same text', () => {
  const sent = editReply(editAttachment(editDraft(createComposerState(), 'first'), attachment), quote);
  const clean = acknowledgeComposer(sent, sent);
  assert.equal(clean.draft, '');
  assert.equal(clean.reply, null);
  assert.equal(clean.attachment, undefined);
  const changedBack = editDraft(editDraft(sent, 'second'), 'first');
  assert.equal(acknowledgeComposer(changedBack, sent).draft, 'first');
  const selectedAgain = editAttachment(sent, attachment);
  assert.equal(acknowledgeComposer(selectedAgain, sent).attachment, attachment);
});

test('a lost-response retry keeps its request ID while changed payloads get a new ID', () => {
  const sends = new SendCoordinator();
  let created = 0;
  const createId = () => `request-${++created}`;
  const payload = { actorId: 'me', conversationId: 'weekend', text: 'hello', replyToId: quote.id, attachment };
  const first = sends.begin(payload, createId)!;
  assert.equal(sends.begin(payload, createId), null, 'duplicate clicks cannot start a second pending send');
  sends.failed(first);
  const retry = sends.begin({ ...payload, attachment: { url: attachment.url, type: attachment.type, name: attachment.name, size: attachment.size } }, createId)!;
  assert.equal(retry.requestId, first.requestId);
  assert.equal(created, 1);
  sends.failed(retry);
  const changed = sends.begin({ ...payload, text: 'new message' }, createId)!;
  assert.notEqual(changed.requestId, first.requestId);
  sends.succeeded(changed);
  assert.notEqual(sends.begin({ ...payload, text: 'new message' }, createId)!.requestId, changed.requestId, 'an acknowledged identical message is a new intentional send');
});

test('reply, attachment, conversation, or actor changes invalidate a failed send key', () => {
  const base = { actorId: 'me', conversationId: 'weekend', text: 'hello', replyToId: quote.id, attachment };
  for (const change of [{ replyToId: 'quote-2' }, { attachment: { ...attachment, url: 'data:image/jpeg;base64,TWO' } }, { conversationId: 'other' }, { actorId: 'xia' }]) {
    const sends = new SendCoordinator();
    const first = sends.begin(base, () => 'first')!;
    sends.failed(first);
    assert.equal(sends.begin({ ...base, ...change }, () => 'second')!.requestId, 'second');
  }
});

test('conversation drafts retain text, attachment and quote across navigation without crossing actor or room', () => {
  const drafts = new ConversationDraftStore();
  drafts.update('me', 'weekend', (entry) => ({ ...entry, composer: editReply(editAttachment(editDraft(entry.composer, 'weekend draft'), attachment), quote) }));
  drafts.update('me', 'other', (entry) => ({ ...entry, composer: editDraft(entry.composer, 'other draft') }));
  assert.equal(drafts.get('me', 'weekend').composer.draft, 'weekend draft');
  assert.equal(drafts.get('me', 'weekend').composer.reply, quote);
  assert.equal(drafts.get('me', 'weekend').composer.attachment, attachment);
  assert.equal(drafts.get('me', 'other').composer.reply, null);
  assert.equal(drafts.get('xia', 'weekend').composer.draft, '');
});

test('pending sends survive navigation and acknowledgement only consumes the submitted room fields', () => {
  const drafts = new ConversationDraftStore();
  drafts.update('me', 'weekend', (entry) => ({ ...entry, composer: editDraft(entry.composer, 'first') }));
  const sent = drafts.get('me', 'weekend').composer;
  const coordinator = drafts.get('me', 'weekend').sends;
  const payload = { actorId: 'me', conversationId: 'weekend', text: 'first' };
  const attempt = coordinator.begin(payload, () => 'one')!;
  drafts.update('me', 'weekend', (entry) => ({ ...entry, sending: true }));
  drafts.get('me', 'other');
  assert.equal(drafts.get('me', 'weekend').sending, true);
  assert.equal(drafts.get('me', 'weekend').sends.begin(payload, () => 'two'), null);
  drafts.update('me', 'weekend', (entry) => ({ ...entry, composer: editDraft(entry.composer, 'next') }));
  coordinator.succeeded(attempt);
  drafts.update('me', 'weekend', (entry) => ({ ...entry, sending: false, composer: acknowledgeComposer(entry.composer, sent) }));
  assert.equal(drafts.get('me', 'weekend').composer.draft, 'next');
  assert.equal(drafts.get('me', 'other').composer.draft, '');
});

test('a tab refresh preserves a lost-ack request ID, quote and attachment for an unchanged retry', () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) || null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const drafts = new ConversationDraftStore(storage);
  drafts.update('me', 'weekend', (entry) => ({ ...entry, composer: editReply(editAttachment(editDraft(entry.composer, 'retry me'), attachment), quote) }));
  const payload = { actorId: 'me', conversationId: 'weekend', text: 'retry me', replyToId: quote.id, attachment };
  drafts.get('me', 'weekend').sends.begin(payload, () => 'stable-request');
  drafts.update('me', 'weekend', (entry) => ({ ...entry, sending: true }));
  const refreshed = new ConversationDraftStore(storage);
  assert.equal(refreshed.get('me', 'weekend').sending, false, 'refresh must not retain a stuck spinner');
  assert.deepEqual(refreshed.get('me', 'weekend').composer.attachment, attachment);
  assert.equal(refreshed.get('me', 'weekend').composer.reply?.id, quote.id);
  assert.equal(refreshed.get('me', 'weekend').sends.begin(payload, () => 'duplicate')!.requestId, 'stable-request');
  assert.equal(refreshed.get('xia', 'weekend').composer.draft, '');
});

test('storage failure never discards an in-memory attachment or breaks the composer', () => {
  const drafts = new ConversationDraftStore({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('full'); }, removeItem() { throw new Error('blocked'); } });
  drafts.update('me', 'weekend', (entry) => ({ ...entry, composer: editAttachment(entry.composer, attachment) }));
  assert.equal(drafts.get('me', 'weekend').composer.attachment, attachment);
});

test('mention selection replaces only the current token and preserves text after the caret', () => {
  assert.deepEqual(mentionQueryAt('你好 @Co 后面的文字', 6), { start: 3, end: 6, query: 'Co' });
  assert.deepEqual(insertMention('你好 @Co 后面的文字', 6, 'Corn'), { text: '你好 @Corn  后面的文字', caret: 9 });
  assert.equal(mentionQueryAt('mail@example.com', 16), null);
  assert.equal(mentionQueryAt('@Cornelius', 10)?.query, 'Cornelius');
  assert.deepEqual(insertMention('你好', 2, 'Corn'), { text: '你好 @Corn ', caret: 9 });
});

test('same-name agent selections bind distinct identities and invalidate an unchanged-text failed-send key', () => {
  const state = editDraft(createComposerState(), '@');
  const corn = chooseAgentMention(state, 1, { id: 'corn', name: 'Mewa' });
  const milo = chooseAgentMention(state, 1, { id: 'milo', name: 'Mewa' });
  assert.equal(corn.composer.draft, milo.composer.draft);
  assert.deepEqual(composerAgentMentionIds(corn.composer), ['corn']);
  assert.deepEqual(composerAgentMentionIds(milo.composer), ['milo']);
  assert.equal(corn.caret, insertMention(state.draft, 1, 'Mewa').caret);
  const payload = { actorId: 'me', conversationId: 'weekend', text: corn.composer.draft.trim(), agentMentionIds: composerAgentMentionIds(corn.composer) };
  const sends = new SendCoordinator(), first = sends.begin(payload, () => 'corn-request')!;
  sends.failed(first);
  assert.equal(sends.begin({ ...payload, agentMentionIds: composerAgentMentionIds(milo.composer) }, () => 'milo-request')!.requestId, 'milo-request');
});

test('draft edits before and after a selected mention preserve and shift its identity using textarea offsets', () => {
  const selected = chooseAgentMention(editDraft(createComposerState(), '先问 @Me 后续资料'), 6, { id: 'corn', name: 'Mewa' }).composer;
  assert.deepEqual(composerAgentMentionIds(selected), ['corn']);
  const token = selected.agentMentions![0];
  const prefixed = editDraft(selected, `🙂${selected.draft}`);
  assert.deepEqual(prefixed.agentMentions, [{ ...token, start: token.start + 2, end: token.end + 2 }]);
  const appended = editDraft(prefixed, `${prefixed.draft}，请核实时间`);
  assert.deepEqual(composerAgentMentionIds(appended), ['corn']);
  assert.deepEqual(appended.agentMentions, prefixed.agentMentions);
  const unprefixed = editDraft(appended, appended.draft.slice(2));
  assert.deepEqual(unprefixed.agentMentions, [token]);
});

test('editing or deleting mention text revokes its identity instead of restoring a stale same-name target', () => {
  const selected = chooseAgentMention(createComposerState(), 0, { id: 'corn', name: 'Mewa' }).composer;
  for (const text of ['@Mewx ', '@MewaX ', 'x@Mewa ', '@@Mewa ', '', 'ordinary text']) {
    const edited = editDraft(selected, text);
    assert.equal(composerAgentMentionIds(edited), undefined, text);
    assert.equal(composerAgentMentionIds(editDraft(edited, selected.draft)), undefined, 'retyping the old name is not a picker selection');
  }
  assert.deepEqual(composerAgentMentionIds(editDraft(selected, '@Mewa，继续')), ['corn']);
});

test('caret-aware deletion keeps the correct identity when two selected agent names have identical text', () => {
  const first = chooseAgentMention(createComposerState(), 0, { id: 'corn', name: 'Mewa' }).composer;
  const both = chooseAgentMention(first, first.draft.length, { id: 'milo', name: 'Mewa' }).composer;
  assert.equal(both.draft, '@Mewa @Mewa ');
  assert.deepEqual(composerAgentMentionIds(editDraft(both, '@Mewa ', 0)), ['milo'], 'deleting the first visible token must not retain its old owner');
  assert.deepEqual(composerAgentMentionIds(editDraft(both, '@Mewa ', 6)), ['corn']);
  assert.equal(composerAgentMentionIds(editDraft(both, '@Mewa ')), undefined, 'a programmatic ambiguous edit has no basis to guess which owner remains');
  assert.equal(composerAgentMentionIds(editDraft(both, '@Mewa ', 99)), undefined, 'an invalid caret cannot authorize a guessed target');
  const pastedBefore = editDraft(first, '@Mewa @Mewa ', 6);
  assert.deepEqual(pastedBefore.agentMentions, [{ id: 'corn', name: 'Mewa', start: 6, end: 11 }]);
  assert.deepEqual(composerAgentMentionIds(editDraft(pastedBefore, '@Mewa ', 0)), ['corn']);
});

test('selecting a same-name human replaces the token without reusing a selected agent identity', () => {
  const selected = chooseAgentMention(createComposerState(), 0, { id: 'corn', name: 'Mewa' }).composer;
  const human = chooseComposerMention(selected, 5, { id: 'human-mewa', name: 'Mewa', kind: 'human' });
  assert.equal(composerAgentMentionIds(human.composer), undefined);
  assert.equal(human.composer.agentMentions, undefined, 'humans are not stored as agent routing targets');
  assert.equal(human.caret, insertMention(selected.draft, 5, 'Mewa').caret);
});

test('selected targets are deduplicated in text order, capped at two and replaced on same-token selection', () => {
  let composer = chooseAgentMention(createComposerState(), 0, { id: 'corn', name: 'Mewa' }).composer;
  composer = chooseAgentMention(composer, composer.draft.length, { id: 'corn', name: 'Mewa' }).composer;
  composer = chooseAgentMention(composer, composer.draft.length, { id: 'milo', name: 'Mewa' }).composer;
  composer = chooseAgentMention(composer, composer.draft.length, { id: 'nova', name: 'Mewa' }).composer;
  assert.deepEqual(composerAgentMentionIds(composer), ['corn', 'milo']);
  const replaced = chooseAgentMention(composer, 5, { id: 'nova', name: 'Mewa' }).composer;
  assert.equal(replaced.agentMentions![0].id, 'nova');
  assert.deepEqual(composerAgentMentionIds(replaced), ['nova', 'corn']);
});

test('acknowledgement clears unchanged selected targets and preserves selections made while an earlier send is pending', () => {
  const sent = chooseAgentMention(createComposerState(), 0, { id: 'corn', name: 'Mewa' }).composer;
  const cleared = acknowledgeComposer(sent, sent);
  assert.equal(cleared.draft, ''); assert.equal(composerAgentMentionIds(cleared), undefined);
  const next = chooseAgentMention(sent, 5, { id: 'milo', name: 'Mewa' }).composer;
  const acknowledged = acknowledgeComposer(next, sent);
  assert.equal(acknowledged.draft, next.draft);
  assert.deepEqual(composerAgentMentionIds(acknowledged), ['milo']);
  assert.deepEqual(composerAgentMentionIds(acknowledgeComposer(editDraft(sent, `${sent.draft}新的正文`), sent)), ['corn']);
});

test('exact agent targets and retry keys persist across room navigation and tab refresh without crossing accounts', () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) || null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const drafts = new ConversationDraftStore(storage);
  drafts.update('me', 'weekend', entry => ({ ...entry, composer: chooseAgentMention(editDraft(entry.composer, '  @'), 3, { id: 'corn', name: 'Mewa' }).composer }));
  const composer = drafts.get('me', 'weekend').composer;
  const payload = { actorId: 'me', conversationId: 'weekend', text: composer.draft.trim(), agentMentionIds: composerAgentMentionIds(composer) };
  const attempt = drafts.get('me', 'weekend').sends.begin(payload, () => 'exact-target-retry')!;
  drafts.get('me', 'weekend').sends.failed(attempt);
  drafts.update('me', 'weekend', entry => ({ ...entry }));
  drafts.get('me', 'other');
  assert.deepEqual(composerAgentMentionIds(drafts.get('me', 'weekend').composer), ['corn']);
  const restored = new ConversationDraftStore(storage);
  assert.deepEqual(restored.get('me', 'weekend').composer.agentMentions, composer.agentMentions);
  assert.equal(restored.get('me', 'weekend').sends.begin(payload, () => 'duplicate')!.requestId, 'exact-target-retry');
  assert.equal(composerAgentMentionIds(restored.get('me', 'other').composer), undefined);
  assert.equal(composerAgentMentionIds(restored.get('xia', 'weekend').composer), undefined);
});

test('restoring draft tokens discards invalid ranges, mismatched labels, empty identities and overlapping identities', () => {
  const token = { id: 'corn', name: 'Mewa', start: 0, end: 5 };
  const saved = JSON.stringify({ draft: '@Mewa hello', agentMentions: [
    token, { ...token, id: 'milo' }, { ...token, id: '' }, { ...token, start: -1 }, { ...token, start: 0.5 },
    { ...token, end: 500 }, { ...token, name: 'Other' }, { ...token, id: null }, null, 'invalid',
  ] });
  const drafts = new ConversationDraftStore({ getItem: () => saved, setItem() {}, removeItem() {} });
  assert.deepEqual(drafts.get('me', 'weekend').composer.agentMentions, [token]);
  assert.deepEqual(composerAgentMentionIds(drafts.get('me', 'weekend').composer), ['corn']);
});

test('IME confirmation and Shift Enter never dispatch a message', () => {
  const enter = { key: 'Enter', shiftKey: false, isComposing: false };
  assert.equal(shouldSendOnEnter(enter), true);
  assert.equal(shouldSendOnEnter({ ...enter, isComposing: true }), false);
  assert.equal(shouldSendOnEnter({ ...enter, keyCode: 229 }), false, 'Safari IME confirmation may clear isComposing before keydown');
  assert.equal(shouldSendOnEnter({ ...enter, shiftKey: true }), false);
});

test('mention prefix boundaries agree with server routing for punctuation and embedded names', () => {
  for (const text of ['你好，@Co', '问一下：@Co', '（@Co', '@Co', 'hi @Co']) assert.equal(mentionQueryAt(text, text.length)?.query, 'Co');
  for (const text of ['test@Corn', '@@Corn', '文内@Corn', 'user_@Corn', '@Corn，']) assert.equal(mentionQueryAt(text, text.length), null);
  assert.deepEqual(insertMention('你好，@Co', 6, 'Corn'), { text: '你好，@Corn ', caret: 9 });
});

test('message previews distinguish pure files from images, including quoted attachments', () => {
  assert.equal(messagePreview({ ...quote, text: '', attachment: { ...attachment, type: 'file', name: '文档.txt' } }), '[文件] 文档.txt');
  assert.equal(messagePreview({ ...quote, text: '', attachment }), '[图片]');
  assert.equal(messagePreview({ ...quote, attachment }), 'original');
  assert.equal(messagePreview({ ...quote, attachment, deletedAt: '2026-10-09T00:00:00.000Z' }), '消息已删除');
});

test('group notices localize the action, preserve names and never count as unread chat', () => {
  const notice: Message = { ...quote, senderId: 'system', system: {
    type: 'member_joined', inviterId: 'a', inviterName: 'Alice', memberId: 'b', memberName: '小明',
  } };
  assert.equal(messagePreview(notice), 'Alice 邀请 小明 加入了群聊');
  assert.equal(isMessageUnread(notice, 'me'), false);
  try {
    setLanguagePreference('en');
    assert.equal(messagePreview(notice), 'Alice invited 小明 to the group');
  } finally { setLanguagePreference('zh-CN'); }
});
