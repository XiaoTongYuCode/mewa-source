import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryCache } from './query-cache';
import { request } from './client';
import { isStaleIdentityError } from './ui-state';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('concurrent consumers share a read and cancelling one does not cancel another', async () => {
  const cache = new QueryCache(), result = deferred<number>();
  const one = new AbortController(), two = new AbortController();
  let calls = 0, transport: AbortSignal | undefined;
  const load = (signal: AbortSignal) => { calls++; transport = signal; return result.promise; };
  const first = cache.read('alice:ideas', load, { signal: one.signal });
  const second = cache.read('alice:ideas', load, { signal: two.signal });
  await tick();
  one.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(transport?.aborted, false);
  result.resolve(42);
  assert.equal(await second, 42);
  assert.equal(calls, 1);
  assert.equal(await cache.read('alice:ideas', async () => 43), 43, 'ordinary reads do not retain response data');
});

test('cancelling the last consumer aborts the transport and a remount starts a fresh read', async () => {
  const cache = new QueryCache(), old = deferred<number>(), controller = new AbortController();
  let signal: AbortSignal | undefined;
  const pending = cache.read('ideas', value => { signal = value; return old.promise; }, { signal: controller.signal });
  await tick();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(signal?.aborted, true);
  assert.equal(await cache.read('ideas', async () => 2), 2);
  old.resolve(1);
  await tick();
});

test('write invalidation separates reads and a late fill cannot replace the new cache', async () => {
  const cache = new QueryCache(), old = deferred<number>(), fresh = deferred<number>();
  const first = cache.read('ideas', () => old.promise, { maxAgeMs: 1000 });
  cache.invalidate();
  const second = cache.read('ideas', () => fresh.promise, { maxAgeMs: 1000 });
  old.resolve(1);
  assert.equal(await first, 1);
  let unexpected = false;
  const third = cache.read('ideas', async () => { unexpected = true; return 3; }, { maxAgeMs: 1000 });
  fresh.resolve(2);
  assert.equal(await second, 2);
  assert.equal(await third, 2);
  assert.equal(unexpected, false, 'the older completion must not evict the new in-flight entry');
  assert.equal(await cache.read('ideas', async () => 4, { maxAgeMs: 1000 }), 2);
});

test('cache lifetimes are opt-in, bounded and respect the caller freshness requirement', async () => {
  let now = 0;
  const cache = new QueryCache(() => now, 2);
  await cache.read('status', async () => 1, { maxAgeMs: 1000 });
  now = 500;
  assert.equal(await cache.read('status', async () => 2, { maxAgeMs: 100 }), 2);
  await cache.read('other', async () => 3, { maxAgeMs: 1000 });
  await cache.read('third', async () => 4, { maxAgeMs: 1000 });
  assert.equal(await cache.read('status', async () => 5, { maxAgeMs: 1000 }), 5);
  now = 1600;
  assert.equal(await cache.read('status', async () => 6, { maxAgeMs: 1000 }), 6);
});

test('reset cancels detached old reads even if their transport ignores cancellation', async () => {
  const cache = new QueryCache(), old = deferred<number>();
  const first = cache.read('alice', () => old.promise, { maxAgeMs: 1000 });
  cache.invalidate();
  cache.reset();
  const rejected = assert.rejects(first, { name: 'AbortError' });
  old.resolve(1);
  await rejected;
  assert.equal(await cache.read('alice', async () => 2, { maxAgeMs: 1000 }), 2);
});

test('a failed read is evicted and can be retried', async () => {
  const cache = new QueryCache();
  await assert.rejects(cache.read('status', async () => { throw new Error('offline'); }), /offline/);
  assert.equal(await cache.read('status', async () => 1), 1);
});

test('request coalesces identical authenticated paths and isolates different actors', async t => {
  const responses = [deferred<Response>(), deferred<Response>()];
  let calls = 0;
  t.mock.method(globalThis, 'fetch', () => responses[calls++].promise);
  const first = request('/query-test?actorId=alice');
  const same = request('/query-test?actorId=alice');
  const different = request('/query-test?actorId=bob');
  await tick();
  assert.equal(calls, 2);
  responses[0].resolve(Response.json({ actor: 'alice' }));
  responses[1].resolve(Response.json({ actor: 'bob' }));
  assert.deepEqual(await first, { actor: 'alice' });
  assert.deepEqual(await same, { actor: 'alice' });
  assert.deepEqual(await different, { actor: 'bob' });
});

test('a mutation isolates subsequent reads and exposes only a valid committed revision', async t => {
  const old = deferred<Response>();
  let gets = 0, revision: number | undefined;
  t.mock.method(globalThis, 'fetch', (_path: unknown, init: RequestInit) => {
    if (init.method === 'POST') return Promise.resolve(Response.json({ ok: true }, { headers: { 'X-Mewa-Revision': '23' } }));
    return ++gets === 1 ? old.promise : Promise.resolve(Response.json({ version: 2 }));
  });
  const first = request('/query-write-test?actorId=alice');
  await tick();
  await request('/query-write-test', { actorId: 'alice' }, 'POST', { onRevision: value => { revision = value; } });
  assert.equal(revision, 23);
  assert.deepEqual(await request('/query-write-test?actorId=alice'), { version: 2 });
  old.resolve(Response.json({ version: 1 }));
  assert.deepEqual(await first, { version: 1 });
  assert.equal(gets, 2);
});

test('logout fences out old successful and unauthorized responses before they can update the new identity', async t => {
  const old = deferred<Response>(), unauthorized = deferred<Response>();
  t.mock.method(globalThis, 'fetch', (path: string | URL | Request) => String(path).includes('/auth/logout')
    ? Promise.resolve(Response.json({ ok: true })) : String(path).includes('unauthorized') ? unauthorized.promise : old.promise);
  const first = request('/query-old?actorId=alice');
  const second = request('/query-unauthorized?actorId=alice');
  const rejectedFirst = assert.rejects(first, isStaleIdentityError), rejectedSecond = assert.rejects(second, isStaleIdentityError);
  await tick();
  await request('/auth/logout', {});
  old.resolve(Response.json({ private: 'old-account' }));
  unauthorized.resolve(Response.json({ error: 'expired' }, { status: 401 }));
  await Promise.all([rejectedFirst, rejectedSecond]);
});

for (const action of ['verify', 'logout', 'onboard']) test(`${action} fences pending session discovery while concurrent session checks still share one read`, async t => {
  const old = deferred<Response>(); let reads = 0;
  t.mock.method(globalThis, 'fetch', (path: string | URL | Request) => String(path).endsWith('/auth/session')
    ? ++reads === 1 ? old.promise : Promise.resolve(Response.json({ user: { id: 'bob' } }))
    : Promise.resolve(Response.json({ ok: true })));
  const first = request('/auth/session'), same = request('/auth/session');
  const rejected = [assert.rejects(first, isStaleIdentityError), assert.rejects(same, isStaleIdentityError)];
  await tick(); assert.equal(reads, 1);
  await request(`/auth/${action}`, {});
  old.resolve(Response.json({ user: { id: 'alice' } }));
  await Promise.all(rejected);
  assert.deepEqual(await request('/auth/session'), { user: { id: 'bob' } });
  assert.equal(reads, 2);
});
