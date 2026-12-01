import assert from 'node:assert/strict';
import test from 'node:test';
import { MessagePages } from './message-pages';
import type { Bootstrap, Message } from '../types';
import type { MessagePage } from '../list-types';
const message = (id: number, text = String(id)): Message => ({ id: String(id), conversationId: 'chat', senderId: 'owner', createdAt: new Date(id * 1000).toISOString(), text, reactions: {} });
const page = (ids: number[], revision = 1, cursor: string | null = null, after: string | null = null): MessagePage => ({ conversationId: 'chat', items: ids.map(id => message(id)), relatedMessages: [], principals: [], revision, nextCursor: cursor, nextAfterCursor: after });
function snapshot(ids = [50, 51], revision = 1, reset = false): Bootstrap {
  return { version: 1, revision, provider: 'demo', friendIds: [], principals: [], conversations: [{ id: 'chat', kind: 'direct', name: 'Chat', memberIds: ['owner'], createdAt: '' }], messages: ids.map(id => message(id)), history: { protocol: 'window-v1', conversationId: 'chat', nextCursor: 'before-50', nextAfterCursor: null, reset, changes: [], summaries: [] } };
}
test('latest windows preserve explicitly loaded older pages and apply edits beyond the tail', () => {
  const cache = new MessagePages(); cache.acceptSnapshot(snapshot(), 'stream'); cache.acceptPage(page([48, 49], 1, 'before-48'), 'before');
  const changed = snapshot([51, 52], 2); changed.history!.changes = [{ id: '48', conversationId: 'chat', message: { ...message(48), deletedAt: 'deleted', text: '' } }];
  const result = cache.acceptSnapshot(changed, 'stream').data;
  assert.deepEqual(result.messages.map(message => message.id), ['48', '49', '50', '51', '52']);
  assert.equal(result.messages[0].deletedAt, 'deleted'); assert.equal(result.history!.nextCursor, 'before-48');
});
test('per-row revision barriers preserve fresh HTTP rows while still accepting older edits to other cached pages', () => {
  const cache = new MessagePages(); cache.acceptSnapshot(snapshot(), 'stream'); cache.acceptPage(page([48, 49], 4), 'before');
  const changed = snapshot([50, 51], 3); changed.history!.changes = [{ id: '48', conversationId: 'chat', message: message(48, 'old') }, { id: '50', conversationId: 'chat', message: message(50, 'edited') }];
  cache.acceptSnapshot(changed, 'stream');
  assert.equal(cache.messages().find(message => message.id === '48')!.text, '48');
  assert.equal(cache.messages().find(message => message.id === '50')!.text, 'edited');
});
test('late page responses cannot resurrect removed messages and changes cannot inject another chat', () => {
  const cache = new MessagePages(); cache.acceptSnapshot(snapshot(), 'stream');
  const changed = snapshot([50, 51], 4); changed.history!.changes = [{ id: '49', conversationId: 'chat', removed: true }, { id: 'secret', conversationId: 'other', message: { ...message(60), id: 'secret', conversationId: 'other' } }];
  cache.acceptSnapshot(changed, 'stream'); cache.acceptPage(page([48, 49], 2), 'before');
  assert.deepEqual(cache.messages().map(message => message.id), ['48', '50', '51']);
});
test('around pages do not join a distant tail across a missing interval; directional paging closes the gap', () => {
  const cache = new MessagePages(); cache.acceptSnapshot(snapshot(), 'stream'); cache.acceptPage(page([10, 11], 2, 'before-10', 'after-11'), 'replace');
  cache.acceptSnapshot(snapshot([51, 52], 3), 'stream');
  assert.deepEqual(cache.messages().map(message => message.id), ['10', '11']);
  cache.acceptPage(page([12, 13], 3, 'before-12', 'after-13'), 'after');
  assert.equal(cache.nextCursor, 'before-10'); assert.equal(cache.nextAfterCursor, 'after-13');
});
test('stream reset and authorization loss clear pages while ordinary HTTP refresh preserves loaded history', () => {
  const cache = new MessagePages(); cache.acceptSnapshot(snapshot(), 'stream'); cache.acceptPage(page([48, 49]), 'before');
  cache.acceptSnapshot(snapshot([51, 52], 2, true), 'http'); assert(cache.messages().some(message => message.id === '48'));
  cache.acceptSnapshot(snapshot([51, 52], 2, true), 'stream'); assert(!cache.messages().some(message => message.id === '48'));
  const revoked = snapshot(); revoked.conversations = [];
  assert.deepEqual(cache.acceptSnapshot(revoked, 'stream').data.messages, []);
  assert.equal(cache.conversationId, undefined);
});
test('around replacement cannot revive a removed reply target from a late page', () => {
  const cache=new MessagePages();cache.acceptSnapshot(snapshot(), 'stream');
  const changed=snapshot([50,51],4);changed.history!.changes=[{id:'9',conversationId:'chat',removed:true}];cache.acceptSnapshot(changed,'stream');
  const stale=page([10,11],2,'earlier','later');stale.relatedMessages=[message(9)];cache.acceptPage(stale,'replace');
  assert.deepEqual(cache.relatedMessages(),[]);
});
test('out-of-window edits and tombstones fence a page that was read before the change', () => {
  const cache=new MessagePages();cache.acceptSnapshot(snapshot(),'stream');
  const change=snapshot([50,51],3);change.history!.changes=[{id:'10',conversationId:'chat',message:{...message(10),text:'',deletedAt:'removed'}},{id:'11',conversationId:'chat',message:message(11,'new text')}];
  cache.acceptSnapshot(change,'stream');assert.deepEqual(cache.messages().map(message=>message.id),['50','51']);
  cache.acceptPage(page([10,11],2,'earlier','later'),'replace');
  assert.equal(cache.messages()[0].deletedAt,'removed');assert.equal(cache.messages()[1].text,'new text');
});
test('bounded change fence overflow rejects pages older than the evicted change',()=>{
  const cache=new MessagePages(1);cache.acceptSnapshot(snapshot(),'stream');
  const change=snapshot([50,51],3);change.history!.changes=[{id:'10',conversationId:'chat',message:message(10,'edited')},{id:'11',conversationId:'chat',removed:true}];cache.acceptSnapshot(change,'stream');
  assert.equal(cache.acceptPage(page([10,11],2),'before'),false);
  assert.equal(cache.acceptPage(page([10],3),'before'),true);
});
test('oversized pending updates advance the fence without retaining unbounded bodies',()=>{
  const cache=new MessagePages(500,100);cache.acceptSnapshot(snapshot(),'stream');
  const change=snapshot([50,51],3);change.history!.changes=[{id:'10',conversationId:'chat',message:message(10,'x'.repeat(1000))}];cache.acceptSnapshot(change,'stream');
  assert.deepEqual(cache.messages().map(message=>message.id),['50','51']);assert.equal(cache.acceptPage(page([10],2),'before'),false);assert.equal(cache.acceptPage(page([10],3),'before'),true);
});
