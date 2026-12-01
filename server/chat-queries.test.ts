import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createSeed } from './seed.js';
import { createPostgresDatabaseStore } from './database-store.js';
import { messagePage, createPostgresChatQueries, conversationSummaries, searchConversations } from './chat-queries.js';
import { MessageHistoryPublisher } from './message-history-publisher.js';
import { BILLING_NOTICE_FALLBACK, createBillingNotice } from './billing-notice.js';

const resetAt = '2026-11-01T04:15:00.000Z';
function addBillingGroup(database: ReturnType<typeof createSeed>) {
  database.conversations.push({ id: 'billing-group', name: 'Group', kind: 'group', memberIds: ['me', 'xia', 'corn'], createdAt: '2026-10-28T00:00:00.000Z' });
  database.messages.push(...[0, 1].map(index => ({ id: `billing-${index}`, conversationId: 'billing-group', senderId: 'corn', text: BILLING_NOTICE_FALLBACK, createdAt: `2026-10-28T00:0${index}:00.000Z`, reactions: {}, ...(index ? { replyToId: 'billing-0' } : {}), ...createBillingNotice({ code: 'CREDIT_INSUFFICIENT', details: { resetAt } }, 'me') })));
}

function data() {
  const database = createSeed(); database.revision = 1;
  database.messages = Array.from({ length: 153 }, (_, index) => ({ id: `msg-${String(index).padStart(4, '0')}`, conversationId: 'direct-xia', senderId: index % 2 ? 'xia' : 'me', text: `body ${index}`, createdAt: new Date(Date.UTC(2026, 9, 28, 0, 0, Math.floor(index / 3))).toISOString(), recipientIds: index % 2 ? ['me'] : ['xia'], reactions: {} }));
  database.messages.push({ ...database.messages[0], id: 'other-private', conversationId: 'direct-corn', text: 'not allowed as a cross-chat reply target' });
  database.messages[3].attachment = { type: 'file', name: 'filename-needle.txt', url: '/attachment' };
  database.messages[150].replyToId = 'other-private'; database.messages[151].replyToId = 'msg-0000';
  database.principals.find(person => person.id === 'xia')!.soul = 'not public';
  return database;
}

test('message pages have stable tie-breaking cursors, bounded rows, one-level scoped replies and owner-bound cursors', () => {
  const db = data(), first = messagePage(db, 'me', 'direct-xia');
  assert.equal(first.items.length, 50); assert.equal(first.items[0].id, 'msg-0103'); assert.equal(first.items.at(-1)!.id, 'msg-0152');
  assert.deepEqual(first.relatedMessages.map(message => message.id), ['msg-0000']);
  assert.equal(first.principals.find(person => person.id === 'xia')!.soul, undefined);
  const second = messagePage(db, 'me', 'direct-xia', { before: first.nextCursor });
  assert.equal(second.items[0].id, 'msg-0053'); assert.equal(second.items.at(-1)!.id, 'msg-0102');
  const forward = messagePage(db, 'me', 'direct-xia', { after: second.nextAfterCursor });
  assert.deepEqual(forward.items, first.items);
  assert.throws(() => messagePage(db, 'xia', 'direct-xia', { before: first.nextCursor }), { code: 'MESSAGE_CURSOR_INVALID' });
  assert.throws(() => messagePage(db, 'me', 'direct-corn', { before: first.nextCursor }), { code: 'MESSAGE_CURSOR_INVALID' });
  assert.throws(() => messagePage(db, 'chen', 'direct-xia'), { code: 'CONVERSATION_NOT_FOUND' });
  assert.throws(() => messagePage(db, 'me', 'direct-xia', { limit: 101 }), { code: 'MESSAGE_CURSOR_INVALID' });
});

test('deletion tombstones remain pageable but never expose removed text or attachments; search uses a distinct cursor scope', () => {
  const db = data(); db.messages[120] = { ...db.messages[120], deletedAt: new Date().toISOString(), attachment: { type: 'file', name: 'private', url: '/private' } };
  const page = messagePage(db, 'me', 'direct-xia');
  const tombstone = page.items.find(message => message.id === 'msg-0120')!;
  assert.equal(tombstone.text, ''); assert.equal(tombstone.attachment, undefined);
  assert(!messagePage(db, 'me', 'direct-xia', { q: 'body 120' }).items.length);
  assert.throws(() => messagePage(db, 'me', 'direct-xia', { q: 'body', before: page.nextCursor }), { code: 'MESSAGE_CURSOR_INVALID' });
  const around = messagePage(db, 'me', 'direct-xia', { around: 'msg-0070' });
  assert(around.items.some(message => message.id === 'msg-0070')); assert(around.nextCursor); assert(around.nextAfterCursor);
});

test('conversation summaries retain authoritative unread counts without carrying old bodies', () => {
  const db = data(); db.messages[101].readBy = { me: 'read' }; db.messages[103].deletedAt = 'deleted';
  db.messages[152].attachment={type:'file',name:'large attachment',url:'data:text/plain;base64,'+'a'.repeat(100_000)};
  db.messages[152].text='x'.repeat(10_000);
  const summary = conversationSummaries(db, 'me').find(item => item.conversationId === 'direct-xia')!;
  assert(JSON.stringify(summary).length<1500);assert.equal(summary.lastMessage?.attachment?.url,'');
  assert.equal(summary.unreadCount, 74); assert.deepEqual(summary.unreadSenderIds, ['xia']); assert.equal(summary.lastMessage!.id, 'msg-0152');
});

test('history publisher delivers edits/removals beyond the tail and resets on bounded log gaps', () => {
  const db = data(), publisher = new MessageHistoryPublisher(1, 2);
  const previous = structuredClone(db.messages);
  db.messages[0].text = 'edited'; publisher.record(previous, db.messages, 2);
  db.messages[0].text = 'mutated after record';
  assert.equal(publisher.since(1, 'direct-xia').changes[0].message!.text, 'edited');
  assert.deepEqual(publisher.since(1, 'direct-corn').changes, []);
  const last = structuredClone(db.messages); db.messages.splice(1, 1); publisher.record(last, db.messages, 3);
  assert(publisher.since(2, 'direct-xia').changes[0].removed);
  const recent = structuredClone(db.messages); db.messages[2].text = 'another edit'; publisher.record(recent, db.messages, 4);
  assert.equal(publisher.since(1, 'direct-xia').reset, true);
  assert.equal(publisher.since(undefined, 'direct-xia').reset, true);
  assert.equal(publisher.since(3, 'direct-xia').reset, false);
});

test('group pages, related replies, summaries and history increments expose billing only to the payer', () => {
  const db = data(), previous = structuredClone(db.messages), publisher = new MessageHistoryPublisher(1);
  addBillingGroup(db); publisher.record(previous, db.messages, 2);
  for (const actor of ['me', 'xia']) {
    const page = messagePage(db, actor, 'billing-group', { limit: 1 });
    const summary = conversationSummaries(db, actor).find(item => item.conversationId === 'billing-group')!;
    const updates = publisher.since(1, 'billing-group', actor);
    assert.equal(page.relatedMessages.length, 1); assert.equal(updates.changes.length, 2);
    for (const item of [...page.items, ...page.relatedMessages, summary.lastMessage!, ...updates.changes.map(change => change.message!)]) {
      assert(!('billingNoticeOwnerId' in item));
      assert.deepEqual(item.billingNotice, actor === 'me' ? { type: 'credit_insufficient', resetAt } : undefined);
    }
    assert.deepEqual(messagePage(db, actor, 'billing-group', { q: resetAt }).items, []);
    assert.deepEqual(searchConversations(db, actor, resetAt).conversationIds, []);
  }
  assert.equal(publisher.since(1, 'billing-group').changes[0].message!.billingNotice, undefined);
  assert.equal(db.messages.at(-1)!.billingNoticeOwnerId, 'me', 'projection must not destroy persisted ownership');
});

const url = process.env.MEWA_TEST_DATABASE_URL;
test('real PostgreSQL message repository enforces ACL and returns bounded bidirectional pages from one snapshot', { skip: !url }, async t => {
  const admin = new Pool({ connectionString: url }), schema = `chat_query_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!); connection.searchParams.set('options', `-c search_path=${schema}`);
  const store = await createPostgresDatabaseStore({ connectionString: connection.href }); const db = data(); addBillingGroup(db); await store.importDatabase(db);
  const queries = await createPostgresChatQueries({ connectionString: connection.href });
  t.after(async () => { await queries.close(); await store.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const first = await queries.messages('me', 'direct-xia');
  assert.deepEqual(first, messagePage(db, 'me', 'direct-xia'));
  const second = await queries.messages('me', 'direct-xia', { before: first.nextCursor });
  assert.deepEqual(second, messagePage(db, 'me', 'direct-xia', { before: first.nextCursor }));
  assert.deepEqual((await queries.messages('me', 'direct-xia', { after: second.nextAfterCursor })).items, first.items);
  const around = await queries.messages('me', 'direct-xia', { around: 'msg-0070' });
  assert(around.items.some(message => message.id === 'msg-0070')); assert.equal(around.items.length, 50); assert(around.nextCursor); assert(around.nextAfterCursor);
  assert.equal((await queries.messages('me', 'direct-xia', { q: 'body 120' })).items[0].id, 'msg-0120');
  assert.deepEqual(await queries.searchConversations('me','filename-needle'),searchConversations(db,'me','filename-needle'));
  assert.deepEqual((await queries.searchConversations('chen','filename-needle')).conversationIds,[]);
  assert.deepEqual((await queries.searchConversations('me','filename-needle','direct-corn')).conversationIds,[]);
  assert.deepEqual(await queries.messages('me', 'direct-xia', { q: 'filename-needle' }), messagePage(db,'me','direct-xia',{q:'filename-needle'}));
  await assert.rejects(queries.messages('chen', 'direct-xia'), { code: 'CONVERSATION_NOT_FOUND' });
  await assert.rejects(queries.messages('me', 'direct-xia', { around: 'other-private' }), { code: 'MESSAGE_NOT_FOUND' });
  db.messages[3].attachment!.name='new-filename-needle.txt';db.revision=2;await store.save(db,1);
  assert.equal((await queries.messages('me','direct-xia',{q:'new-filename-needle'})).items[0].id,'msg-0003');
  assert.deepEqual((await queries.messages('me','direct-xia',{q:'%'})).items,[], 'search metacharacters stay literal');
  for (const actor of ['me', 'xia']) {
    const actual = await queries.messages(actor, 'billing-group', { limit: 1 });
    assert.deepEqual(actual, messagePage(db, actor, 'billing-group', { limit: 1 }));
    for (const item of [...actual.items, ...actual.relatedMessages]) {
      assert(!('billingNoticeOwnerId' in item));
      assert.deepEqual(item.billingNotice, actor === 'me' ? { type: 'credit_insufficient', resetAt } : undefined);
    }
    assert.deepEqual((await queries.messages(actor, 'billing-group', { q: resetAt })).items, []);
    assert.deepEqual((await queries.searchConversations(actor, resetAt)).conversationIds, []);
  }
});

test('conversation search returns only authorized IDs and explicitly reports truncation',()=>{
 const db=data(),parent=db.conversations.find(chat=>chat.id==='direct-xia')!;
 db.conversations.push(...Array.from({length:105},(_,i)=>({...parent,id:`thread-${String(i).padStart(3,'0')}`,name:'matching title',ownerId:'me',thread:{parentId:parent.id,purpose:'task' as const,requestId:String(i),requestSignature:String(i)}})));
 const result=searchConversations(db,'me','matching',parent.id);assert.equal(result.conversationIds.length,100);assert.equal(result.truncated,true);assert(!result.conversationIds.includes(parent.id));
 assert.deepEqual(searchConversations(db,'chen','matching',parent.id).conversationIds,[]);assert.throws(()=>searchConversations(db,'me',' '),{code:'MESSAGE_CURSOR_INVALID'});
});
