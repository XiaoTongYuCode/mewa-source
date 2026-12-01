import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import express, { type ErrorRequestHandler } from 'express';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuth } from './auth.js';
import { createAttachmentStore } from './attachments.js';
import { createFileMutationQueue } from './file-store.js';
import { HttpError } from './http-error.js';
import { createStateCommands } from './state-commands.js';
import { createInvitations } from './invitations.js';
import { createOfficialMessages, createOfficialMessagesRouter } from './official-messages.js';
import { createSeed, type Database } from './seed.js';
import { PLANS } from '../src/billing-types.js';
import type { CommerceAccount } from '../src/commerce-types.js';
import sharp from 'sharp';

function deferred() {
  let resolve!: () => void, reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}
function stateFixture(initial: Database) {
  const gates: { entered: ReturnType<typeof deferred>; ack: ReturnType<typeof deferred> }[] = [];
  const allGates: typeof gates = [];
  let stored = structuredClone(initial), held = false, writes = 0, publications = 0;
  const commands = createStateCommands({ initial, adapter: {
    async acquire() { assert.equal(held, false); held = true; return async () => { held = false; }; },
    async loadIfChanged(revision) { return revision === (stored.revision ?? 0) ? undefined : structuredClone(stored); },
    async persist(draft) {
      const gate = gates.shift();
      if (gate) { gate.entered.resolve(); await gate.ack.promise; }
      stored = structuredClone(draft); writes++;
    },
  }, onPublish: () => { publications++; } });
  return { commands, held: () => held, writes: () => writes, publications: () => publications,
    nextCommit() { const gate = { entered: deferred(), ack: deferred() }; gates.push(gate); allGates.push(gate); return gate; },
    async close() { for (const gate of allGates) gate.ack.resolve(); await commands.close(); },
  };
}
async function httpFixture(t: TestContext, app: express.Express) {
  app.use(((error, _req, res, _next) => {
    res.status(error instanceof HttpError ? error.status : 500).json({ code: error.code ?? 'INTERNAL_ERROR' });
  }) as ErrorRequestHandler);
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as import('node:net').AddressInfo).port;
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return async (path: string, body?: unknown, cookie?: string) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, headers: response.headers, data: await response.json() };
  };
}
async function authFixture(t: TestContext, delivery?: (index: number) => Promise<void>) {
  const initial: Database = { version: 1, revision: 0, principals: [], conversations: [], messages: [], requests: {}, friendsByActor: {},
    auth: { accounts: {}, sessions: {}, challenges: {}, limits: {} } };
  const f = stateFixture(initial);
  const directory = await mkdtemp(join(tmpdir(), 'mewa-auth-commands-'));
  t.after(async () => { await f.close(); await rm(directory, { recursive: true, force: true }); });
  let now = Date.UTC(2026, 9, 28, 12);
  const deliveries: { email: string; code: string }[] = [], revoked: string[] = [];
  const fileStore = createAttachmentStore({ directory });
  const savedFiles: string[] = [], discardedFiles: string[] = [];
  const auth = createAuth(f.commands.db, () => f.commands.markDirty(), {
    secret: 'state-command-auth-tests-only-32-characters', now: () => now,
    async sendCode(email, code) {
      assert.equal(f.commands.isMutating(), false);
      assert.equal(f.held(), false, 'mail delivery must not hold the state lease');
      deliveries.push({ email, code });
      await delivery?.(deliveries.length - 1);
    },
  }, key => { assert.equal(f.held(), false); revoked.push(key); }, {
    store: { ...fileStore,
      save(...args) { assert.equal(f.held(), false); assert.equal(f.commands.isMutating(), false); const result = fileStore.save(...args); savedFiles.push(result.id); return result; },
      discard(id) { assert.equal(f.held(), false); discardedFiles.push(id); return fileStore.discard(id); },
    }, mutate: createFileMutationQueue(), canView: (viewer, person) => viewer === person,
  }, f.commands);
  const app = express(); app.use(express.json()); app.use('/auth', auth.router);
  app.post('/google', async (req, res) => { await auth.loginGoogle(req, res, req.body); res.json({ ok: true }); });
  const api = await httpFixture(t, app);
  const issue = async (email = 'alice@example.test') => {
    const response = await api('/auth/code', { email });
    assert.equal(response.status, 200);
    return { challengeId: response.data.challengeId as string, code: deliveries.at(-1)!.code };
  };
  const login = async () => {
    const response = await api('/auth/verify', await issue());
    assert.equal(response.status, 200);
    return { ...response, cookie: response.headers.get('set-cookie')!.split(';', 1)[0] };
  };
  return { ...f, api, auth, deliveries, revoked, issue, login, savedFiles, discardedFiles, advance: (ms: number) => { now += ms; } };
}
const failure = () => new HttpError(503, 'Synthetic persistence failure', 'PERSIST_FAILED');

test('OTP reservation must commit before external delivery and failed reservation sends nothing', async t => {
  const f = await authFixture(t), gate = f.nextCommit();
  const pending = f.api('/auth/code', { email: 'alice@example.test' });
  await gate.entered.promise;
  assert.equal(f.deliveries.length, 0);
  assert.deepEqual(f.commands.snapshot().auth!.challenges, {});
  gate.ack.reject(failure());
  assert.equal((await pending).status, 503);
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.publications(), 0);
  assert.deepEqual(f.commands.snapshot().auth!.limits, {});
});

test('delivered acknowledgement failure leaves the reserved OTP unusable and never acknowledges success', async t => {
  const f = await authFixture(t), reserve = f.nextCommit(), delivered = f.nextCommit();
  const pending = f.api('/auth/code', { email: 'alice@example.test' });
  await reserve.entered.promise; reserve.ack.resolve();
  await delivered.entered.promise;
  assert.equal(f.deliveries.length, 1);
  assert.equal(Object.values(f.commands.snapshot().auth!.challenges)[0].delivered, false);
  delivered.ack.reject(failure());
  const response = await pending;
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(Object.values(f.commands.snapshot().auth!.challenges)[0].delivered, false);
});

test('slow OTP delivery releases the command queue and cannot overwrite a newer reservation', async t => {
  const sends = [deferred(), deferred()], started = [deferred(), deferred()];
  const f = await authFixture(t, async index => { started[index].resolve(); await sends[index].promise; });
  t.after(() => { for (const send of sends) send.resolve(); });
  const old = f.api('/auth/code', { email: 'alice@example.test' });
  await started[0].promise;
  await f.commands.mutate(() => { f.commands.db.auth!.limits.independent = [1]; f.commands.markDirty(); });
  assert.equal(f.commands.snapshot().auth!.limits.independent[0], 1);
  f.advance(61_000);
  const fresh = f.api('/auth/code', { email: 'alice@example.test' });
  await started[1].promise;
  sends[0].resolve();
  assert.equal((await old).status, 410);
  assert.equal(Object.values(f.commands.snapshot().auth!.challenges).length, 2, 'old delivery cannot remove the newer challenge');
  sends[1].resolve();
  const response = await fresh;
  assert.equal(response.status, 200);
  assert.equal((await f.api('/auth/verify', { challengeId: response.data.challengeId, code: f.deliveries[1].code })).status, 200);
});

test('invalid OTP attempts commit before their HTTP error and five failures remain terminal', async t => {
  const f = await authFixture(t), issued = await f.issue(), gate = f.nextCommit();
  const wrong = { ...issued, code: issued.code === '000000' ? '000001' : '000000' };
  let settled = false;
  const pending = f.api('/auth/verify', wrong).then(result => { settled = true; return result; });
  await gate.entered.promise;
  assert.equal(settled, false);
  assert.equal(Object.values(f.commands.snapshot().auth!.challenges)[0].attempts, 0);
  gate.ack.resolve();
  assert.equal((await pending).data.code, 'INVALID_CODE');
  assert.equal(Object.values(f.commands.snapshot().auth!.challenges)[0].attempts, 1);
  for (let attempt = 2; attempt <= 5; attempt++) assert.equal((await f.api('/auth/verify', wrong)).data.code, attempt === 5 ? 'CODE_EXPIRED' : 'INVALID_CODE');
  assert.equal((await f.api('/auth/verify', issued)).data.code, 'CODE_EXPIRED');
});

test('Google linking and session rotation publish cookies and revocations only after successful acknowledgement', async t => {
  const f = await authFixture(t), original = await f.login();
  const before = structuredClone(f.commands.snapshot().auth!);
  const claims = { sub: 'google-alice', email: 'alice@example.test', emailVerified: true, authoritativeEmail: true };
  const failed = f.nextCommit(), pending = f.api('/google', claims, original.cookie);
  await failed.entered.promise;
  assert.deepEqual(f.commands.snapshot().auth, before);
  assert.deepEqual(f.revoked, []);
  failed.ack.reject(failure());
  const rejected = await pending;
  assert.equal(rejected.status, 503); assert.equal(rejected.headers.get('set-cookie'), null);
  assert.deepEqual(f.commands.snapshot().auth, before); assert.deepEqual(f.revoked, []);
  const success = f.nextCommit(), retry = f.api('/google', claims, original.cookie);
  await success.entered.promise; assert.deepEqual(f.revoked, []);
  success.ack.resolve();
  const accepted = await retry;
  assert.equal(accepted.status, 200); assert.ok(accepted.headers.get('set-cookie'));
  assert.equal(f.revoked.length, 1);
  assert.equal((await f.api('/auth/session', undefined, original.cookie)).data.user, null);
});

test('logout failure keeps the previous cookie session live and retries revoke only after commit', async t => {
  const f = await authFixture(t), original = await f.login(), failed = f.nextCommit();
  const pending = f.api('/auth/logout', {}, original.cookie);
  await failed.entered.promise;
  assert.equal((await f.api('/auth/session', undefined, original.cookie)).data.user.id, original.data.user.id);
  assert.deepEqual(f.revoked, []);
  failed.ack.reject(failure());
  const rejected = await pending;
  assert.equal(rejected.status, 503); assert.equal(rejected.headers.get('set-cookie'), null);
  assert.equal((await f.api('/auth/session', undefined, original.cookie)).data.user.id, original.data.user.id);
  const accepted = await f.api('/auth/logout', {}, original.cookie);
  assert.equal(accepted.status, 200); assert.match(accepted.headers.get('set-cookie')!, /Expires=/);
  assert.equal(f.revoked.length, 1);
});

test('avatar storage is outside the command lease and a failed pointer commit cleans up the new upload', async t => {
  const f = await authFixture(t), original = await f.login(), failed = f.nextCommit();
  const pixels = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#aabbcc' } }).png().toBuffer();
  const pending = f.api('/auth/avatar', { image: `data:image/png;base64,${pixels.toString('base64')}` }, original.cookie);
  await failed.entered.promise;
  assert.equal(f.savedFiles.length, 1);
  assert.equal(f.commands.snapshot().principals.find(person => person.id === original.data.user.id)!.avatar, original.data.user.avatar);
  failed.ack.reject(failure());
  assert.equal((await pending).status, 503);
  assert.deepEqual(f.discardedFiles, f.savedFiles);
  assert.equal(f.commands.snapshot().principals.find(person => person.id === original.data.user.id)!.avatar, original.data.user.avatar);
});

test('session and onboarding option getters never create or repair durable state', async t => {
  const f = await authFixture(t), original = await f.login();
  const before = structuredClone(f.commands.snapshot()), writes = f.writes();
  assert.equal((await f.api('/auth/session', undefined, original.cookie)).status, 200);
  assert.equal((await f.api('/auth/options', undefined, original.cookie)).status, 200);
  assert.deepEqual(f.commands.snapshot(), before); assert.equal(f.writes(), writes);
  await f.commands.mutate(() => {
    f.commands.db.principals = f.commands.db.principals.filter(person => person.kind !== 'agent');
    f.commands.markDirty();
  });
  const missing = structuredClone(f.commands.snapshot());
  assert.equal((await f.api('/auth/options', undefined, original.cookie)).data.code, 'AGENT_PROFILE_UNAVAILABLE');
  assert.deepEqual(f.commands.snapshot(), missing, 'GET must not recreate a missing companion outside initialization');
});

function people() {
  const db = createSeed(); db.revision = 1;
  db.auth = { accounts: Object.fromEntries(['me', 'xia', 'chen'].map(id => [id, { id, email: `${id}@example.test`, onboarded: true, createdAt: Date.now() }])), sessions: {}, challenges: {}, limits: {} };
  return db;
}
test('invitation acceptance stages friendships, membership and notice together, then retries exactly once', async t => {
  const initial = people(), group = initial.conversations.find(chat => chat.kind === 'group')!;
  group.memberIds = ['me', 'xia'];
  const f = stateFixture(initial); t.after(() => f.close());
  const service = createInvitations(f.commands.db, () => f.commands.markDirty());
  const link = await f.commands.mutate(() => service.create('me', group.id));
  const token = new URL(link.path, 'https://mewa.test').searchParams.get('invite')!;
  const before = structuredClone(f.commands.snapshot()), failed = f.nextCommit();
  const pending = f.commands.mutate(() => service.accept(token, 'chen'));
  const rejected = assert.rejects(pending, { code: 'PERSIST_FAILED' });
  await failed.entered.promise; assert.deepEqual(f.commands.snapshot(), before);
  failed.ack.reject(failure()); await rejected; assert.deepEqual(f.commands.snapshot(), before);
  await Promise.all([f.commands.mutate(() => service.accept(token, 'chen')), f.commands.mutate(() => service.accept(token, 'chen'))]);
  assert.equal(f.commands.snapshot().messages.length, before.messages.length + 1);
  assert.equal(f.commands.snapshot().conversations.find(chat => chat.id === group.id)!.memberIds.filter(id => id === 'chen').length, 1);
});

test('official HTTP sends wait for acknowledgement and failed batches leave neither messages nor receipts', async t => {
  const f = stateFixture(people()); t.after(() => f.close());
  const service = createOfficialMessages(f.commands.db, () => f.commands.markDirty());
  const app = express(); app.use(express.json()); app.use('/official', createOfficialMessagesRouter(service, f.commands));
  const api = await httpFixture(t, app), input = { requestId: 'command-send-1', audience: 'selected', recipientIds: ['me', 'xia'], text: 'Synthetic message' };
  const before = structuredClone(f.commands.snapshot()), failed = f.nextCommit();
  let settled = false;
  const pending = api('/official/send', input).then(result => { settled = true; return result; });
  await failed.entered.promise; assert.equal(settled, false); assert.deepEqual(f.commands.snapshot(), before);
  failed.ack.reject(failure()); assert.equal((await pending).status, 503); assert.deepEqual(f.commands.snapshot(), before);
  const sent = await api('/official/send', input);
  assert.equal(sent.status, 200); assert.equal(sent.data.count, 2);
  assert.deepEqual((await api('/official/send', input)).data, sent.data);
  assert.equal(f.commands.snapshot().messages.length, before.messages.length + 2);
});

test('official welcome and its idempotency receipt publish together after the durable grant', async t => {
  const initial = people(); initial.auth!.accounts.me.registrationTrial = true;
  const f = stateFixture(initial); t.after(() => f.close());
  const service = createOfficialMessages(f.commands.db, () => f.commands.markDirty());
  const grant: CommerceAccount = { enabled: true, paymentAvailable: false, registrationTrial: true, plan: 'pro', rights: PLANS.pro,
    expiresAt: '2026-11-04T04:00:00.000Z', period: { id: 'registration:me', start: '2026-10-28T04:00:00.000Z', end: '2026-11-04T04:00:00.000Z', plan: 'pro' },
    balance: { granted: 100, available: 100, reserved: 0, spent: 0 }, queuedPeriods: [] };
  const before = structuredClone(f.commands.snapshot()), failed = f.nextCommit();
  const pending = f.commands.mutate(() => service.welcome('me', grant));
  const rejected = assert.rejects(pending, { code: 'PERSIST_FAILED' });
  await failed.entered.promise; assert.deepEqual(f.commands.snapshot(), before);
  failed.ack.reject(failure()); await rejected; assert.deepEqual(f.commands.snapshot(), before);
  await f.commands.mutate(() => service.welcome('me', grant));
  await f.commands.mutate(() => service.welcome('me', grant));
  assert.equal(f.commands.snapshot().messages.length, before.messages.length + 1);
  assert.equal(f.commands.snapshot().officialMessages!.welcomes.me.periodId, grant.period.id);
});
