import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bootstrap, Message } from '../types';
import { applySnapshotDelta, diffSnapshots, SnapshotDeltaPublisher, SnapshotDeltaReceiver } from './snapshot-delta';

const time = '2026-10-28T00:00:00.000Z';
const message = (id: string, conversationId = 'private-room'): Message => ({
  id, conversationId, senderId: 'friend', text: `Message ${id}`, createdAt: time, reactions: {},
});
const snapshot = (): Bootstrap => ({
  principals: [
    { id: 'me', kind: 'human', name: 'Me', avatar: '', bio: '', online: true },
    { id: 'friend', kind: 'human', name: 'Friend', avatar: '', bio: '', online: true },
    { id: 'agent', kind: 'agent', name: 'Agent', avatar: '', bio: '', online: true, ownerId: 'me' },
  ],
  conversations: [
    { id: 'private-room', kind: 'direct', name: 'Private', memberIds: ['me', 'friend'], createdAt: time },
    { id: 'agent-room', kind: 'direct', name: 'Agent', memberIds: ['me', 'agent'], createdAt: time },
  ],
  messages: [message('one'), message('two', 'agent-room')],
  friendIds: ['friend'], version: 1, revision: 10, provider: 'demo',
});
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const copy = <T>(value: T): T => structuredClone(value);

test('the first negotiated frame is complete and unchanged snapshots do not consume sequence numbers', () => {
  const publisher = new SnapshotDeltaPublisher(), receiver = new SnapshotDeltaReceiver();
  const original = snapshot();
  const initial = publisher.initial(original);
  assert.equal(initial.type, 'snapshot');
  assert.equal(initial.protocol, 'delta-v1');
  assert.equal(initial.sequence, 1);
  assert.deepEqual(receiver.accept(wire(initial)), original);
  assert.equal(publisher.next(copy(original)), undefined);
  const changed = { ...copy(original), revision: 11 };
  const event = publisher.next(changed);
  assert.ok(event);
  assert.equal(event.baseSequence, 1);
  assert.equal(event.sequence, 2);
  assert.deepEqual(receiver.accept(wire(event)), changed);
});

test('message append, committed replacement and deletion send only changed entities', () => {
  const publisher = new SnapshotDeltaPublisher(), receiver = new SnapshotDeltaReceiver();
  const initial = snapshot();
  receiver.accept(wire(publisher.initial(initial)));
  const appended = { ...copy(initial), revision: 11, messages: [...copy(initial.messages), message('three')] };
  const append = publisher.next(appended);
  assert.ok(append);
  assert.deepEqual(append.changes.messages?.upsert?.map(item => item.id), ['three']);
  assert.equal(append.changes.principals, undefined);
  assert.equal(append.changes.conversations, undefined);
  assert.deepEqual(receiver.accept(wire(append)), appended);

  const updated = copy(appended);
  updated.revision = 12;
  updated.messages[0].text = 'Updated content';
  updated.messages[0].reactions = { '❤️': ['me'] };
  const replacement = publisher.next(updated);
  assert.ok(replacement);
  assert.deepEqual(replacement.changes.messages?.upsert?.map(item => item.id), ['one']);
  assert.deepEqual(receiver.accept(wire(replacement)), updated);

  const removed = { ...copy(updated), revision: 13, messages: updated.messages.filter(item => item.id !== 'one') };
  const deletion = publisher.next(removed);
  assert.ok(deletion);
  assert.deepEqual(deletion.changes.messages?.remove, ['one']);
  assert.deepEqual(receiver.accept(wire(deletion)), removed);
});

test('revocation removes private principals, conversations and messages from the reconstructed view', () => {
  const publisher = new SnapshotDeltaPublisher(), receiver = new SnapshotDeltaReceiver();
  const initial = snapshot();
  receiver.accept(wire(publisher.initial(initial)));
  const revoked: Bootstrap = {
    ...copy(initial), revision: 11,
    principals: initial.principals.filter(item => item.id !== 'friend'),
    conversations: initial.conversations.filter(item => item.id !== 'private-room'),
    messages: initial.messages.filter(item => item.conversationId !== 'private-room'),
    friendIds: [],
  };
  const event = publisher.next(revoked);
  assert.ok(event);
  assert.deepEqual(event.changes.principals?.remove, ['friend']);
  assert.deepEqual(event.changes.conversations?.remove, ['private-room']);
  assert.deepEqual(event.changes.messages?.remove, ['one']);
  assert.deepEqual(receiver.accept(wire(event)), revoked);
});

test('small fields distinguish empty arrays from removed optional fields', () => {
  const publisher = new SnapshotDeltaPublisher(), receiver = new SnapshotDeltaReceiver();
  const initial = snapshot();
  initial.replying = [{ conversationId: 'agent-room', principalIds: ['agent'] }];
  initial.agentRequests = [{ id: 'request', requesterId: 'friend', agentId: 'agent', ownerId: 'me', status: 'pending', createdAt: time }];
  initial.agentActivities = [{ id: 'run', principalId: 'agent', conversationId: 'agent-room', source: 'chat', phase: 'thinking', startedAt: time, updatedAt: time, tools: [] }];
  receiver.accept(wire(publisher.initial(initial)));
  const next = copy(initial);
  next.friendIds = [];
  next.agentRequests = [];
  delete next.replying;
  delete next.agentActivities;
  const event = publisher.next(next);
  assert.ok(event);
  assert.deepEqual(event.changes.fields?.friendIds, []);
  assert.deepEqual(event.changes.fields?.agentRequests, []);
  assert.ok(event.changes.unset?.includes('replying'));
  assert.ok(event.changes.unset?.includes('agentActivities'));
  const applied = receiver.accept(wire(event));
  assert.deepEqual(applied, next);
  assert.equal(Object.hasOwn(applied!, 'replying'), false);
});

test('temporary progress is ordered by connection sequence even without a durable revision change', () => {
  const publisher = new SnapshotDeltaPublisher(), receiver = new SnapshotDeltaReceiver();
  const initial = snapshot();
  receiver.accept(wire(publisher.initial(initial)));
  const thinking = copy(initial);
  thinking.agentActivities = [{ id: 'run', principalId: 'agent', conversationId: 'agent-room', source: 'chat', phase: 'thinking', startedAt: time, updatedAt: time, tools: [] }];
  const first = publisher.next(thinking);
  assert.ok(first);
  assert.equal(first.revision, initial.revision);
  assert.equal(first.sequence, 2);
  assert.deepEqual(receiver.accept(wire(first)), thinking);
  const responding = copy(thinking);
  responding.agentActivities![0].phase = 'responding';
  responding.agentActivities![0].updatedAt = '2026-10-28T00:00:02.000Z';
  const second = publisher.next(responding);
  assert.ok(second);
  assert.equal(second.revision, initial.revision);
  assert.equal(second.baseSequence, 2);
  assert.equal(second.sequence, 3);
  assert.deepEqual(receiver.accept(wire(second)), responding);
});

test('a missing, duplicated or noncontiguous delta is rejected instead of merged', () => {
  const publisher = new SnapshotDeltaPublisher(), receiver = new SnapshotDeltaReceiver();
  const initial = snapshot();
  const full = publisher.initial(initial);
  const next = { ...copy(initial), revision: 11, friendIds: [] };
  const first = publisher.next(next);
  assert.ok(first);
  assert.throws(() => new SnapshotDeltaReceiver().accept(wire(first)));
  receiver.accept(wire(full));
  assert.throws(() => receiver.accept({ ...wire(first), baseSequence: 0 }));
  assert.throws(() => receiver.accept({ ...wire(first), sequence: 3 }));
  assert.deepEqual(receiver.accept(wire(first)), next, 'rejected frames must not advance the accepted baseline');
  assert.throws(() => receiver.accept(wire(first)), 'a repeated frame is not a second state transition');
});

test('invalid connection sequence values cannot be used as a baseline or delta', () => {
  const publisher = new SnapshotDeltaPublisher();
  const initial = publisher.initial(snapshot());
  const next = publisher.next({ ...snapshot(), revision: 11 });
  assert.ok(next);
  for (const sequence of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '2', undefined]) {
    const receiver = new SnapshotDeltaReceiver();
    assert.throws(() => receiver.accept({ ...initial, sequence }), `invalid full sequence ${String(sequence)}`);
    receiver.accept(wire(initial));
    assert.throws(() => receiver.accept({ ...next, sequence }), `invalid delta sequence ${String(sequence)}`);
  }
});

test('a negotiated full snapshot is only accepted as sequence one on a fresh connection', () => {
  const publisher = new SnapshotDeltaPublisher(), receiver = new SnapshotDeltaReceiver();
  const initial = publisher.initial(snapshot());
  assert.throws(() => receiver.accept({ ...initial, sequence: 2 }));
  assert.deepEqual(receiver.accept(wire(initial)), snapshot());
  assert.throws(() => receiver.accept(wire(initial)), 'a second full frame cannot silently reset the connection sequence');
});

test('a delta cannot remove or move backwards an already established durable revision', () => {
  const publisher = new SnapshotDeltaPublisher();
  const initial = publisher.initial(snapshot());
  const delta = publisher.next({ ...snapshot(), revision: 11, friendIds: [] });
  assert.ok(delta);
  for (const revision of [9, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '11', undefined]) {
    const receiver = new SnapshotDeltaReceiver();
    receiver.accept(wire(initial));
    assert.throws(() => receiver.accept({ ...wire(delta), revision }), `invalid revision ${String(revision)}`);
    assert.deepEqual(receiver.accept(wire(delta)), { ...snapshot(), revision: 11, friendIds: [] });
  }
});

test('a reconnected receiver starts from its new full snapshot and rejects old connection deltas', () => {
  const oldPublisher = new SnapshotDeltaPublisher(), oldReceiver = new SnapshotDeltaReceiver();
  oldReceiver.accept(wire(oldPublisher.initial(snapshot())));
  const oldSecond = oldPublisher.next({ ...snapshot(), revision: 11, friendIds: [] });
  assert.ok(oldSecond);
  oldReceiver.accept(wire(oldSecond));
  const oldThird = oldPublisher.next({ ...snapshot(), revision: 12, friendIds: ['agent'] });
  assert.ok(oldThird);
  const nextPublisher = new SnapshotDeltaPublisher(), receiver = new SnapshotDeltaReceiver();
  const fresh = { ...snapshot(), revision: 20, messages: [] };
  assert.deepEqual(receiver.accept(wire(nextPublisher.initial(fresh))), fresh);
  assert.throws(() => receiver.accept(wire(oldThird)));
  const valid = nextPublisher.next({ ...fresh, revision: 21, friendIds: [] });
  assert.ok(valid);
  assert.deepEqual(receiver.accept(wire(valid)), { ...fresh, revision: 21, friendIds: [] });
});

test('legacy full snapshots remain compatible and clear any negotiated delta baseline', () => {
  const receiver = new SnapshotDeltaReceiver(), publisher = new SnapshotDeltaPublisher();
  const initial = snapshot();
  receiver.accept(wire(publisher.initial(initial)));
  const legacy = { ...copy(initial), revision: 15, messages: [] };
  assert.deepEqual(receiver.accept({ type: 'snapshot', data: wire(legacy) }), legacy);
  const old = publisher.next({ ...initial, revision: 11, friendIds: [] });
  assert.ok(old);
  assert.throws(() => receiver.accept(wire(old)));
  assert.equal(receiver.accept({ type: 'ping' }), null);
});

test('encoded publisher baselines detect rows and small arrays mutated in place', () => {
  const publisher = new SnapshotDeltaPublisher(), receiver = new SnapshotDeltaReceiver();
  const mutable = snapshot();
  mutable.replying = [{ conversationId: 'agent-room', principalIds: ['agent'] }];
  receiver.accept(wire(publisher.initial(mutable)));
  mutable.messages[0].text = 'Changed in place';
  mutable.messages[0].reactions['❤️'] = ['me'];
  mutable.principals[1].online = false;
  mutable.conversations[0].name = 'Renamed in place';
  mutable.replying[0].principalIds.splice(0);
  const event = publisher.next(mutable);
  assert.ok(event);
  assert.deepEqual(event.changes.messages?.upsert?.map(item => item.id), ['one']);
  assert.deepEqual(event.changes.principals?.upsert?.map(item => item.id), ['friend']);
  assert.deepEqual(event.changes.conversations?.upsert?.map(item => item.id), ['private-room']);
  assert.deepEqual(receiver.accept(wire(event)), mutable);
});

test('entity reordering and insertion at the beginning preserve the authoritative list order', () => {
  const publisher = new SnapshotDeltaPublisher(), receiver = new SnapshotDeltaReceiver();
  const initial = snapshot();
  receiver.accept(wire(publisher.initial(initial)));
  const reordered = { ...copy(initial), messages: [initial.messages[1], initial.messages[0]] };
  const first = publisher.next(reordered);
  assert.ok(first);
  assert.deepEqual(first.changes.messages?.order, ['two', 'one']);
  assert.deepEqual(receiver.accept(wire(first)), reordered);
  const inserted = { ...copy(reordered), messages: [message('zero'), ...reordered.messages] };
  const second = publisher.next(inserted);
  assert.ok(second);
  assert.deepEqual(receiver.accept(wire(second)), inserted);
});

test('applying a delta preserves prior rendered state and leaves the input event unchanged', () => {
  const publisher = new SnapshotDeltaPublisher(), receiver = new SnapshotDeltaReceiver();
  const initial = snapshot(), before = copy(initial);
  const full = wire(publisher.initial(initial));
  const rendered = receiver.accept(full);
  const next = copy(initial);
  next.messages[0].text = 'New result';
  next.friendIds = [];
  const event = wire(publisher.next(next)!);
  const eventBefore = copy(event);
  assert.deepEqual(receiver.accept(event), next);
  assert.deepEqual(initial, before);
  assert.deepEqual(rendered, before);
  assert.deepEqual(full.data, before);
  assert.deepEqual(event, eventBefore);
});

test('ambiguous entity ids and malformed order lists are rejected without corrupting state', () => {
  const publisher = new SnapshotDeltaPublisher();
  const initial = publisher.initial(snapshot());
  const valid = publisher.next({ ...snapshot(), revision: 11, messages: [...snapshot().messages, message('three')] });
  assert.ok(valid);
  for (const changes of [
    { messages: { upsert: [message('three'), message('three')] } },
    { messages: { order: ['one', 'one'] } },
    { messages: { order: ['one', 'missing'] } },
    { messages: { order: ['one'] } },
    { messages: { upsert: [message('three')], remove: ['three'] } },
  ]) {
    const receiver = new SnapshotDeltaReceiver();
    receiver.accept(wire(initial));
    assert.throws(() => receiver.accept({ ...wire(valid), changes }));
    assert.deepEqual(receiver.accept(wire(valid)), { ...snapshot(), revision: 11, messages: [...snapshot().messages, message('three')] });
  }
});

test('pure diff and apply reproduce the target without changing either input', () => {
  const before = snapshot(), original = copy(before), after = copy(before);
  after.revision = 11;
  after.messages.unshift(message('first'));
  after.messages[1].text = 'Edited';
  after.principals[1].online = false;
  after.replying = [{ conversationId: 'agent-room', principalIds: ['agent'] }];
  const target = copy(after);
  const changes = diffSnapshots(before, after);
  const applied = applySnapshotDelta(before, { type: 'snapshot-delta', protocol: 'delta-v1', baseSequence: 1, sequence: 2, revision: after.revision, changes });
  assert.deepEqual(applied, after);
  assert.deepEqual(before, original);
  assert.deepEqual(after, target);
  assert.deepEqual(diffSnapshots(before, copy(before)), {});
});

test('invalid replacement fields and destructive unset lists cannot corrupt a valid baseline', () => {
  const publisher = new SnapshotDeltaPublisher();
  const full = publisher.initial(snapshot());
  const valid = publisher.next({ ...snapshot(), revision: 11, friendIds: [] });
  assert.ok(valid);
  for (const changes of [
    { fields: { privateUnknownField: [] } },
    { fields: { version: 2 } },
    { fields: { provider: 'unknown' } },
    { fields: { friendIds: ['friend', 123] } },
    { fields: { replying: null } },
    { unset: ['principals'] },
    { unset: ['version'] },
    { unset: ['replying', 'replying'] },
    { fields: { replying: [] }, unset: ['replying'] },
    { messages: { remove: ['missing'] } },
    { unknownCollection: {} },
  ]) {
    const receiver = new SnapshotDeltaReceiver();
    receiver.accept(wire(full));
    assert.throws(() => receiver.accept({ ...wire(valid), changes }));
    assert.deepEqual(receiver.accept(wire(valid)), { ...snapshot(), revision: 11, friendIds: [] });
  }
});

test('partial entity rows are rejected in full snapshots and delta upserts', () => {
  const publisher = new SnapshotDeltaPublisher();
  const initial = publisher.initial(snapshot());
  const valid = publisher.next({ ...snapshot(), revision: 11, friendIds: [] });
  assert.ok(valid);
  for (const field of ['principals', 'conversations', 'messages'] as const) {
    const partial = { id: snapshot()[field][0].id };
    const receiver = new SnapshotDeltaReceiver();
    assert.throws(() => receiver.accept({ ...wire(initial), data: { ...snapshot(), [field]: [partial] } }));
    receiver.accept(wire(initial));
    assert.throws(() => receiver.accept({ ...wire(valid), changes: { [field]: { upsert: [partial] } } }));
    assert.deepEqual(receiver.accept(wire(valid)), { ...snapshot(), revision: 11, friendIds: [] });
  }
});
test('bounded history metadata and out-of-window tombstones survive negotiated deltas',()=>{
  const initial=snapshot();initial.history={protocol:'window-v1',conversationId:'private-room',nextCursor:'older',nextAfterCursor:null,reset:true,changes:[],summaries:[]};
  const publisher=new SnapshotDeltaPublisher(),receiver=new SnapshotDeltaReceiver();receiver.accept(wire(publisher.initial(initial)));
  const next=copy(initial);next.revision=11;next.history!.reset=false;next.history!.changes=[{id:'old',conversationId:'private-room',message:{...message('old'),deletedAt:time,text:''}}];
  assert.deepEqual(receiver.accept(wire(publisher.next(next)!)),next);
  const malformed=copy(next);malformed.history!.changes=[{id:'old',conversationId:'private-room',message:message('wrong')}];
  assert.throws(()=>new SnapshotDeltaPublisher().initial(malformed));
});
