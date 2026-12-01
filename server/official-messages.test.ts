import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { WebSocket } from 'ws';
import { createMewaServerWithPostgres } from './postgres-app.js';
import { createBillingService } from './billing.js';
import { createPostgresFileStoreFactory } from './postgres-files.js';
import { createOfficialMessages, officialWelcomeText } from './official-messages.js';
import { OFFICIAL_ID } from '../src/official-types.js';
import { PLANS } from '../src/billing-types.js';
import type { CommerceAccount } from '../src/commerce-types.js';
import type { Bootstrap } from '../src/types.js';
import type { Database } from './seed.js';
import sharp from 'sharp';

function unitFixture() {
  const db: Database = { version: 1, principals: ['alice', 'bob'].map(id => ({ id, name: id, kind: 'human', avatar: '', bio: '', online: false })), conversations: [], messages: [], requests: {}, friendsByActor: {}, auth: { accounts: Object.fromEntries(['alice', 'bob'].map(id => [id, { id, email: `${id}@example.test`, onboarded: true, createdAt: Date.now(), registrationTrial: true }])), sessions: {}, challenges: {}, limits: {} } };
  let saved = structuredClone(db), fail = false;
  const service = createOfficialMessages(db, () => { if (fail) { for (const key of Object.keys(db)) delete (db as any)[key]; Object.assign(db, structuredClone(saved)); throw new Error('disk unavailable'); } saved = structuredClone(db); });
  return { db, service, fail: () => { fail = true; }, recover: () => { fail = false; } };
}
const grant: CommerceAccount = { enabled: true, paymentAvailable: false, registrationTrial: true, plan: 'pro', rights: { ...PLANS.pro, credits: 23.45 }, expiresAt: '2026-11-03T04:00:00.000Z', period: { id: 'registration:alice', start: '2026-10-27T04:00:00.000Z', end: '2026-11-03T04:00:00.000Z', plan: 'pro' }, balance: { granted: 23.45, available: 23.45, reserved: 0, spent: 0 }, queuedPeriods: [] };

test('welcome uses the durable grant snapshot, once only, and retries after persistence failure', () => {
  const f = unitFixture();
  const expected = `嗨，欢迎来到 Mewa 👋

给您准备了一份见面礼：7 天 Pro，已经到账啦
这次有 23.45 积分，可以用到 2026年11月3日 12:00

先和你的 AI 伙伴认识一下吧🎉 想做的事、冒出来的点子，都可以交给 TA 一起琢磨

有问题或想提建议，可以直接在这里给我留言，您的每一个反馈对我们都十分重要～`;
  assert.equal(officialWelcomeText(grant), expected);
  const differentGrant = { ...grant, rights: { ...grant.rights, credits: 9876.54 }, period: { ...grant.period, end: '2026-11-01T04:00:00.000Z' } };
  assert.equal(officialWelcomeText(differentGrant), expected.replace('7 天 Pro', '5 天 Pro').replace('23.45 积分', '9,876.54 积分').replace('2026年11月3日 12:00', '2026年11月1日 12:00'));
  for (const account of [{ ...grant, registrationTrial: false }, { ...grant, enabled: false }, { ...grant, plan: 'free' as const }, { ...grant, period: { ...grant.period, id: 'registration:bob' } }]) f.service.welcome('alice', account);
  assert.equal(f.db.messages.length, 0);
  f.fail(); assert.throws(() => f.service.welcome('alice', grant), /disk unavailable/);
  assert.equal(f.db.messages.length, 0); assert.equal(f.db.officialMessages, undefined);
  f.recover(); f.service.welcome('alice', grant); f.service.welcome('alice', grant);
  assert.equal(f.db.messages.length, 1); assert.equal(f.db.messages[0].senderId, OFFICIAL_ID);
  assert.deepEqual(f.db.messages[0].recipientIds, ['alice']); assert.deepEqual(f.db.messages[0].readBy, {});
  assert.equal(f.db.officialMessages!.welcomes.alice.periodId, grant.period.id);
  f.db.messages[0].text = 'Previously delivered welcome stays unchanged';
  f.service.welcome('alice', differentGrant);
  assert.equal(f.db.messages[0].text, 'Previously delivered welcome stays unchanged');
  assert.equal(f.db.messages.length, 1);
});

test('bulk sends are atomic, deduplicate IDs and retries, reject stale audience and request changes', () => {
  const f = unitFixture(), input = { requestId: 'request-one', audience: 'selected', recipientIds: ['bob', 'alice', 'alice'], text: '嗨，来看看新功能' };
  f.fail(); assert.throws(() => f.service.send(input), /disk unavailable/); assert.equal(f.db.messages.length, 0);
  f.recover(); const result = f.service.send(input); assert.equal(result.count, 2);
  assert.deepEqual(f.service.send({ ...input, recipientIds: ['alice', 'bob'] }), result); assert.equal(f.db.messages.length, 2);
  assert.throws(() => f.service.send({ ...input, text: 'different' }), { code: 'OFFICIAL_REQUEST_CONFLICT' });
  assert.throws(() => f.service.send({ ...input, requestId: 'request-two', recipientIds: ['alice', 'unknown'] })); assert.equal(f.db.messages.length, 2);
  const all = f.service.listRecipients('', 1);
  assert.throws(() => f.service.send({ requestId: 'request-all', audience: 'all', audienceVersion: 'stale', text: '群发' }), { code: 'OFFICIAL_AUDIENCE_CHANGED' });
  const broadcast = { requestId: 'request-all', audience: 'all', audienceVersion: all.audienceVersion, text: '群发' };
  assert.equal(f.service.send(broadcast).count, 2); assert.equal(f.service.send(broadcast).count, 2); assert.equal(f.db.messages.length, 4);
  assert.equal(f.service.inbox('alice', 1).threads.length, 1);
});

const url = process.env.MEWA_TEST_DATABASE_URL;
test('official admin message projections never expose a payer notice or its internal owner marker', () => {
  const f = unitFixture(); f.service.welcome('alice', grant);
  Object.assign(f.db.messages[0], { billingNotice: { type: 'credit_insufficient', resetAt: '2026-11-01T04:15:00.000Z' }, billingNoticeOwnerId: 'alice' });
  for (const message of [f.service.inbox(undefined, undefined).threads[0].lastMessage!, ...f.service.thread('alice').messages]) {
    assert(!('billingNotice' in message)); assert(!('billingNoticeOwnerId' in message));
  }
  assert.equal(f.db.messages[0].billingNoticeOwnerId, 'alice');
});
async function fixture(t: TestContext) {
  const admin = new Pool({ connectionString: url }), schema = `official_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(url!); scoped.searchParams.set('options', `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: scoped.href });
  const deliveries = new Map<string, string>(); let adminCode = '';
  const nodes: Awaited<ReturnType<typeof createMewaServerWithPostgres>>[] = [];
  const fileStores: Awaited<ReturnType<typeof createPostgresFileStoreFactory>>[] = [];
  t.after(async () => { for (const node of nodes) await node.close(); for (const files of fileStores) await files.close(); await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const start = async (options: { asynchronous?: boolean; afterAttachmentRead?: () => Promise<void> } = {}) => {
    const billing = createBillingService(pool, { MEWA_ADMIN_EMAIL: 'admin@example.test', MEWA_AUTH_SECRET: 'official-tests-only-at-least-32-characters', MEWA_COMMERCE_ENABLED: 'true' }, { paymentGateway: null, sendAdminCode: async (_email, code) => { adminCode = code; } });
    await billing.initialize();
    const files = options.afterAttachmentRead ? await createPostgresFileStoreFactory({ connectionString: scoped.href }) : undefined;
    if (files) fileStores.push(files);
    const node = await createMewaServerWithPostgres({ connectionString: scoped.href, asynchronous: options.asynchronous, billing, provider: {}, auth: { secret: 'official-tests-only-at-least-32-characters', sendCode: async (email, code) => { deliveries.set(email, code); } },
      ...(files ? { fileStoreFactory: (scope, limits) => {
        const store = files(scope, limits);
        return { ...store, read: async id => {
          const file = await store.read(id);
          if (scope === 'attachments') await options.afterAttachmentRead!();
          return file;
        } };
      } } : {}),
    });
    nodes.push(node);
    await new Promise<void>(resolve => node.httpServer.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(node.httpServer.address() as { port: number }).port}`;
    return { node, base, billing };
  };
  const api = async (base: string, path: string, body?: unknown, cookie = '', method = body === undefined ? 'GET' : 'POST', origin = base) => {
    const response = await fetch(`${base}/api${path}`, { method, headers: { Origin: origin, Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (base: string, name: string, bootstrap = true) => {
    const email = `${name}@example.test`, issued = await api(base, '/auth/code', { email }); assert.equal(issued.status, 200);
    const verified = await api(base, '/auth/verify', { challengeId: issued.data.challengeId, code: deliveries.get(email) }); assert.equal(verified.status, 200);
    const cookie = verified.headers.getSetCookie().find(v => v.startsWith('mewa_session='))!.split(';')[0];
    assert.equal((await api(base, '/auth/onboard', { name, avatar: '/avatars/onboard-1.svg', agent: { name: '小芽', avatar: '/avatars/corn.png' } }, cookie)).status, 200);
    const snapshot = bootstrap ? await api(base, '/bootstrap', undefined, cookie) : { status: 200, data: undefined }; assert.equal(snapshot.status, 200);
    return { cookie, id: verified.data.user.id as string, data: snapshot.data as Bootstrap };
  };
  const loginAdmin = async (base: string) => {
    await pool.query('DELETE FROM mewa_admin_mail_limit');
    const issued = await api(base, '/billing-admin/code', {}); assert.equal(issued.status, 200);
    const verified = await api(base, '/billing-admin/verify', { code: adminCode }, issued.headers.getSetCookie()[0].split(';')[0]); assert.equal(verified.status, 200);
    return verified.headers.getSetCookie().find(v => v.startsWith('mewa_billing_admin='))!.split(';')[0];
  };
  return { pool, start, api, login, loginAdmin };
}

test('administrator avatar reads use only the admin session and expose current user avatars across admin views', { skip: !url, timeout: 30_000 }, async t => {
  const f = await fixture(t), node = await f.start();
  const alice = await f.login(node.base, 'alice');
  const adminCookie = await f.loginAdmin(node.base);
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#4488aa' } }).png().toBuffer();
  const uploaded = await f.api(node.base, '/auth/avatar', { image: `data:image/png;base64,${image.toString('base64')}` }, alice.cookie);
  assert.equal(uploaded.status, 200);
  const avatar = uploaded.data.avatar;
  const path = `/api/billing-admin/official/avatars/${alice.id}`;
  for (const cookie of ['', alice.cookie]) assert.equal((await fetch(node.base + path, { headers: { Cookie: cookie } })).status, 401);
  assert.equal((await fetch(node.base + avatar, { headers: { Cookie: adminCookie } })).status, 401);
  const response = await fetch(node.base + path, { headers: { Cookie: adminCookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/webp');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert((await response.arrayBuffer()).byteLength > 0);
  assert.equal((await fetch(node.base + path.replace(alice.id, 'missing'), { headers: { Cookie: adminCookie } })).status, 404);
  const list = (await f.api(node.base, '/billing-admin/accounts', undefined, adminCookie)).data;
  assert.equal(list.accounts.find((p: any) => p.id === alice.id).avatar, avatar);
  const detail = (await f.api(node.base, `/billing-admin/accounts/${alice.id}`, undefined, adminCookie)).data;
  assert.equal(detail.account.avatar, avatar);
  const recipients = (await f.api(node.base, '/billing-admin/official/recipients', undefined, adminCookie)).data;
  assert.equal(recipients.recipients.find((p: any) => p.id === alice.id).avatar, avatar);
  const reset = (await f.api(node.base, '/billing-admin/usage-reset', undefined, adminCookie)).data;
  assert.equal(reset.accounts.find((p: any) => p.id === alice.id).avatar, avatar);
  await f.api(node.base, '/billing-admin/logout', {}, adminCookie);
  assert.equal((await fetch(node.base + path, { headers: { Cookie: adminCookie } })).status, 401);
});

test('an official attachment withdrawn on another API during file I/O is denied without Redis', { skip: !url, timeout: 30_000 }, async t => {
  const previousRedisUrl = process.env.MEWA_REDIS_URL; delete process.env.MEWA_REDIS_URL;
  t.after(() => { if (previousRedisUrl === undefined) delete process.env.MEWA_REDIS_URL; else process.env.MEWA_REDIS_URL = previousRedisUrl; });
  let hold = false, entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; }), released = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(t);
  const a = await f.start({ asynchronous: true, afterAttachmentRead: async () => { if (hold) { entered(); await released; } } });
  const b = await f.start({ asynchronous: true });
  const user = await f.login(b.base, 'withdrawal'), adminCookie = await f.loginAdmin(a.base);
  const chat = user.data.conversations.find(conversation => conversation.memberIds.includes(OFFICIAL_ID))!;
  const sent = await f.api(b.base, '/messages', { requestId: randomUUID(), conversationId: chat.id, text: '附件', attachment: { name: 'feedback.txt', type: 'file', url: 'data:text/plain;base64,aGVsbG8=' } }, user.cookie);
  assert.equal(sent.status, 201);
  const path = sent.data.attachment.url.replace('/api/attachments/', '/api/billing-admin/official/attachments/');
  const download = () => fetch(a.base + path, { headers: { Cookie: adminCookie }, signal: AbortSignal.timeout(8_000) });
  const allowed = await download(); assert.equal(allowed.status, 200); assert.equal(await allowed.text(), 'hello');
  hold = true;
  const pending = download();
  try {
    await Promise.race([reading, pending.then(response => { throw new Error(`Download returned ${response.status} before the file-read gate`); })]);
    const removed = await f.api(b.base, `/messages/${sent.data.id}`, {}, user.cookie, 'DELETE');
    assert.equal(removed.status, 200);
    assert((await f.pool.query("SELECT payload->>'deletedAt' AS deleted_at FROM mewa_messages WHERE id=$1", [sent.data.id])).rows[0].deleted_at,
      'the withdrawal must be committed before the real PostgreSQL file read completes');
  } finally { release(); }
  const denied = await pending;
  assert.equal(denied.status, 404); assert.equal((await denied.json()).code, 'ATTACHMENT_NOT_FOUND');
});

test('PostgreSQL official messaging: real trial, auth, multi-node idempotency, replies, reads and websocket delivery', { skip: !url, timeout: 60000 }, async t => {
  const f = await fixture(t), a = await f.start(), b = await f.start();
  const alice = await f.login(a.base, 'alice'), bob = await f.login(a.base, 'bob'), adminCookie = await f.loginAdmin(a.base);
  const official = alice.data.principals.find(p => p.id === OFFICIAL_ID)!;
  assert.equal(official.official, true); assert.match(official.avatar, /favicon.svg/);
  const chat = alice.data.conversations.find(c => c.memberIds.includes(OFFICIAL_ID))!;
  assert(chat); const welcome = alice.data.messages.find(m => m.conversationId === chat.id)!;
  assert(welcome.text.includes('7 天 Pro'));
  const creditRows = await f.pool.query("SELECT * FROM mewa_credit_periods WHERE id=$1", [`registration:${alice.id}`]);
  assert.equal(creditRows.rowCount, 1); assert.equal(creditRows.rows[0].plan, 'pro');
  assert(welcome.text.includes(new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(creditRows.rows[0].snapshot.credits)));
  const refreshed = await Promise.all([f.api(a.base, '/bootstrap', undefined, alice.cookie), f.api(b.base, '/bootstrap', undefined, alice.cookie)]);
  for (const result of refreshed) assert.equal(result.data.messages.filter((m: any) => m.senderId === OFFICIAL_ID).length, 1);
  assert.equal((await f.api(a.base, '/billing-admin/official/inbox', undefined, alice.cookie)).status, 401);
  assert.equal((await f.api(a.base, '/billing-admin/official/send', { requestId: randomUUID(), audience: 'all', text: 'fake' }, alice.cookie)).status, 401);
  assert.equal((await f.api(a.base, '/billing-admin/official/send', {}, adminCookie, 'POST', 'https://evil.test')).status, 403);
  assert.equal((await f.api(a.base, `/principals/${OFFICIAL_ID}`, { name: 'fake', official: true }, alice.cookie, 'PATCH')).status, 403);
  assert.equal((await f.api(a.base, `/principals/${alice.id}`, { name: 'Alice', official: true }, alice.cookie, 'PATCH')).data.official, undefined);
  assert.equal((await f.api(a.base, '/conversations', { kind: 'group', memberIds: [OFFICIAL_ID], name: 'fake' }, alice.cookie)).status, 403);
  assert.equal((await f.api(a.base, '/conversations', { kind: 'direct', memberIds: [OFFICIAL_ID] }, alice.cookie)).data.id, chat.id);
  assert.equal((await f.api(a.base, '/messages', { conversationId: chat.id, text: '窥探' }, bob.cookie)).status, 403);
  const socket = new WebSocket(`${a.base.replace('http:', 'ws:')}/ws`, { headers: { Cookie: alice.cookie, Origin: a.base } });
  t.after(() => socket.close());
  const events: Bootstrap[] = []; socket.on('message', data => { const event = JSON.parse(String(data)); if (event.type === 'snapshot') events.push(event.data); });
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  const single = { requestId: randomUUID(), audience: 'selected', recipientIds: [alice.id], text: '单发验证' };
  const sent = await f.api(a.base, '/billing-admin/official/send', single, adminCookie); assert.equal(sent.status, 200); assert.equal(sent.data.count, 1);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert(events.some(event => event.messages.some(m => m.text === single.text)));
  const multi = { ...single, requestId: randomUUID(), recipientIds: [alice.id, bob.id, alice.id], text: '多选验证' };
  const duplicates = await Promise.all([f.api(a.base, '/billing-admin/official/send', multi, adminCookie), f.api(b.base, '/billing-admin/official/send', multi, adminCookie)]);
  assert.equal(duplicates[0].data.count, 2); assert.deepEqual(duplicates[0].data, duplicates[1].data);
  assert.equal((await f.pool.query("SELECT count(*)::int n FROM mewa_messages WHERE text='多选验证'")).rows[0].n, 2);
  const audience = (await f.api(a.base, '/billing-admin/official/recipients', undefined, adminCookie)).data;
  const all = await f.api(a.base, '/billing-admin/official/send', { requestId: randomUUID(), audience: 'all', audienceVersion: audience.audienceVersion, text: '全量验证' }, adminCookie); assert.equal(all.data.count, 2);
  const userReply = await f.api(a.base, '/messages', { actorId: OFFICIAL_ID, senderId: OFFICIAL_ID, conversationId: chat.id, requestId: randomUUID(), text: '谢谢，积分到期后会怎样？' }, alice.cookie);
  assert.equal(userReply.status, 201); assert.equal(userReply.data.senderId, alice.id); assert.deepEqual(userReply.data.readBy, {});
  const inbox = await f.api(b.base, '/billing-admin/official/inbox', undefined, adminCookie); assert.equal(inbox.data.unread, 1);
  const detail = await f.api(b.base, `/billing-admin/official/conversations/${alice.id}`, undefined, adminCookie); assert(detail.data.messages.some((m: any) => m.id === userReply.data.id));
  assert.equal((await f.api(b.base, `/billing-admin/official/conversations/${alice.id}/read`, { throughMessageId: userReply.data.id }, adminCookie)).data.updatedCount, 1);
  assert.equal((await f.api(a.base, '/billing-admin/official/inbox', undefined, adminCookie)).data.unread, 0);
  const replyResult = await f.api(a.base, '/billing-admin/official/send', { ...single, requestId: randomUUID(), text: '到期后会回到 Free，聊天记录会保留' }, adminCookie); assert.equal(replyResult.data.count, 1);
  const messages = (await f.api(b.base, '/bootstrap', undefined, alice.cookie)).data.messages;
  const reply = messages.find((m: any) => m.text === '到期后会回到 Free，聊天记录会保留'); assert(reply && !reply.readBy[alice.id]);
  assert.equal((await f.api(a.base, `/conversations/${chat.id}/read`, { throughMessageId: reply.id }, alice.cookie)).data.updatedCount, 5);
  const afterRead = await f.api(b.base, `/billing-admin/official/conversations/${alice.id}`, undefined, adminCookie);
  assert(afterRead.data.messages.find((m: any) => m.id === reply.id).readBy[alice.id]);
  socket.close();
  await a.node.close(); await b.node.close();
  const restarted = await f.start();
  assert.deepEqual((await f.api(restarted.base, '/billing-admin/official/send', multi, adminCookie)).data, duplicates[0].data);
  assert.equal((await f.api(restarted.base, '/bootstrap', undefined, alice.cookie)).data.messages.filter((m: any) => m.id === welcome.id).length, 1);
  const eve = await f.login(restarted.base, 'eve', false);
  const realAccount = restarted.billing.commerce.account;
  restarted.billing.commerce.account = async () => { throw new Error('simulated entitlement transaction failure'); };
  assert.equal((await f.api(restarted.base, '/bootstrap', undefined, eve.cookie)).status, 500);
  assert.equal((await f.pool.query(`SELECT count(*)::int n FROM mewa_conversations WHERE payload->>'name'=$1 AND id IN (SELECT conversation_id FROM mewa_conversation_members WHERE principal_id=$2)`, ['Mewa 官方', eve.id])).rows[0].n, 0);
  restarted.billing.commerce.account = realAccount;
  const another = await f.start();
  const firstWelcomes = await Promise.all([f.api(restarted.base, '/bootstrap', undefined, eve.cookie), f.api(another.base, '/bootstrap', undefined, eve.cookie)]);
  for (const result of firstWelcomes) assert.equal(result.data.messages.filter((m: any) => m.senderId === OFFICIAL_ID).length, 1);
  assert.equal((await f.api(restarted.base, '/billing-admin/official/send', { requestId: randomUUID(), audience: 'all', audienceVersion: audience.audienceVersion, text: 'stale' }, adminCookie)).status, 409);
  const file = await f.api(restarted.base, '/messages', { requestId: randomUUID(), conversationId: chat.id, text: '附件', attachment: { name: 'feedback.txt', type: 'file', url: 'data:text/plain;base64,aGVsbG8=' } }, alice.cookie);
  assert.equal(file.status, 201);
  const adminFileUrl = file.data.attachment.url.replace('/api/attachments/', '/api/billing-admin/official/attachments/');
  const downloaded = await fetch(restarted.base + adminFileUrl, { headers: { Cookie: adminCookie } }); assert.equal(downloaded.status, 200); assert.equal(await downloaded.text(), 'hello');
  assert.equal((await fetch(restarted.base + adminFileUrl, { headers: { Cookie: alice.cookie } })).status, 401);
  assert(!(await f.api(restarted.base, '/bootstrap', undefined, bob.cookie)).data.messages.some((m: any) => m.id === file.data.id));
  await f.api(restarted.base, '/billing-admin/logout', {}, adminCookie);
  assert.equal((await f.api(restarted.base, '/billing-admin/official/send', single, adminCookie)).status, 401);
});
