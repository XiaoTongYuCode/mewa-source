import assert from 'node:assert/strict';
import test from 'node:test';
import { createWebsiteFaviconStore } from './website-favicon-store.js';

const settled = () => new Promise<void>(resolve => setImmediate(resolve));
interface Asset { source: string; release?: () => void }
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('subscribers and remounts of the same hostname share a single loaded icon', async () => {
  const pending = deferred<Asset>(), calls: string[] = [];
  const store = createWebsiteFaviconStore(async source => { calls.push(source); return pending.promise; });
  let first = 0, second = 0;
  const stopFirst = store.subscribe('example.com', () => { first++; });
  const stopSecond = store.subscribe('example.com', () => { second++; });
  assert.equal(calls.length, 1);
  assert.equal(store.getSnapshot('example.com').state, 'loading');
  pending.resolve({ source: 'blob:shared-icon' });
  await settled();
  assert.equal(store.getSnapshot('example.com').source, 'blob:shared-icon');
  assert.equal(store.getSnapshot('example.com').state, 'loaded');
  assert(first > 0 && second > 0);
  stopFirst(); stopSecond();
  const stopRemount = store.subscribe('example.com', () => {});
  assert.equal(calls.length, 1);
  stopRemount(); store.reset();
});

test('a failed primary uses the secondary once and caches the final fallback without repeated probes', async () => {
  const attempts: number[] = [];
  const store = createWebsiteFaviconStore(async (_source, index) => { attempts.push(index); throw new Error('unavailable'); });
  const stop = store.subscribe('unavailable.example', () => {});
  await settled();
  assert.deepEqual(attempts, [0, 1]);
  assert.deepEqual(store.getSnapshot('unavailable.example'), { source: null, sourceIndex: 2, sourceName: 'initial', state: 'fallback' });
  stop();
  const stopRemount = store.subscribe('unavailable.example', () => {});
  await settled();
  assert.deepEqual(attempts, [0, 1]);
  stopRemount(); store.reset();
});

test('render failures release each Blob, move to the secondary and ignore stale image errors', async () => {
  const released: string[] = [], attempts: number[] = [];
  const store = createWebsiteFaviconStore(async (_source, index) => {
    attempts.push(index);
    return { source: `blob:icon-${index}`, release: () => { released.push(`icon-${index}`); } };
  });
  const stop = store.subscribe('example.com', () => {});
  await settled();
  store.reportRenderError('example.com', 'blob:stale');
  assert.deepEqual(attempts, [0]);
  store.reportRenderError('example.com', 'blob:icon-0');
  await settled();
  assert.deepEqual(attempts, [0, 1]);
  assert.deepEqual(released, ['icon-0']);
  assert.equal(store.getSnapshot('example.com').sourceName, 'favicon-im');
  store.reportRenderError('example.com', 'blob:icon-0');
  assert.equal(store.getSnapshot('example.com').state, 'loaded');
  store.reportRenderError('example.com', 'blob:icon-1');
  assert.equal(store.getSnapshot('example.com').state, 'fallback');
  assert.deepEqual(released, ['icon-0', 'icon-1']);
  stop(); store.reset();
  assert.deepEqual(released, ['icon-0', 'icon-1']);
});

test('reset releases delayed obsolete assets without allowing them to replace a fresh request', async () => {
  const pending = deferred<Asset>(), released: string[] = [];
  let calls = 0;
  const store = createWebsiteFaviconStore(async () => calls++ === 0 ? pending.promise : { source: 'blob:fresh', release: () => { released.push('fresh'); } });
  const stopOld = store.subscribe('example.com', () => {});
  store.reset();
  const stopFresh = store.subscribe('example.com', () => {});
  pending.resolve({ source: 'blob:obsolete', release: () => { released.push('obsolete'); } });
  await settled();
  assert.equal(store.getSnapshot('example.com').source, 'blob:fresh');
  assert.deepEqual(released, ['obsolete']);
  stopOld(); stopFresh(); store.reset();
  assert.deepEqual(released, ['obsolete', 'fresh']);
});

test('bounded inactive cache eviction releases old assets while preserving a subscribed icon', async () => {
  const released: string[] = [];
  const store = createWebsiteFaviconStore(async source => ({ source: `blob:${source}`, release: () => { released.push(source); } }));
  const stopActive = store.subscribe('active.example', () => {});
  for (let index = 0; index < 255; index++) store.subscribe(`host-${index}.example`, () => {})();
  await settled();
  store.getSnapshot('new.example');
  assert.equal(released.length, 1);
  assert(released[0].includes('hostname=host-0.example'));
  assert.equal(store.getSnapshot('active.example').state, 'loaded');
  assert.equal(store.getSnapshot('host-0.example').state, 'loading');
  stopActive(); store.reset();
});

for (const unavailable of ['empty', 'nonimage']) test(`the browser loader uses same-origin fetch, ignores ${unavailable} responses and revokes its successful Blob on reset`, async t => {
  const calls: { url: string; init?: RequestInit }[] = [], revoked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    calls.push({ url: input, init });
    return calls.length === 1 ? unavailable === 'empty' ? new Response(null, { status: 204 }) : new Response('<html>not an icon</html>', { headers: { 'content-type': 'text/html' } })
      : new Response(new Blob(['image-bytes'], { type: 'image/png' }));
  });
  t.mock.method(URL, 'createObjectURL', (blob: Blob) => { assert.equal(blob.type, 'image/png'); return 'blob:successful-icon'; });
  t.mock.method(URL, 'revokeObjectURL', (url: string) => { revoked.push(url); });
  const store = createWebsiteFaviconStore();
  let completed!: () => void;
  const finished = new Promise<void>(resolve => { completed = resolve; });
  const stop = store.subscribe('example.com', () => { if (store.getSnapshot('example.com').state !== 'loading') completed(); });
  await finished;
  assert.deepEqual(calls.map(call => call.url), ['/api/website-favicon?provider=cravatar&hostname=example.com', '/api/website-favicon?provider=favicon-im&hostname=example.com']);
  for (const { init } of calls) {
    assert.equal(init?.credentials, 'same-origin');
    assert.equal(init?.mode, 'same-origin');
    assert.equal(init?.referrerPolicy, 'no-referrer');
    assert(init?.signal instanceof AbortSignal);
  }
  assert.equal(store.getSnapshot('example.com').source, 'blob:successful-icon');
  stop(); store.reset();
  assert.deepEqual(revoked, ['blob:successful-icon']);
});

test('a missing hostname never loads or subscribes to an external image', async () => {
  let calls = 0;
  const store = createWebsiteFaviconStore(async () => { calls++; return { source: 'unused' }; });
  store.subscribe(null, () => {})();
  assert.equal(store.getSnapshot(null).state, 'fallback');
  await settled();
  assert.equal(calls, 0);
});
