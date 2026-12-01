import assert from 'node:assert/strict';
import test from 'node:test';
import { pollWhenVisible } from './query-cache-polling';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function environment() {
  const document = Object.assign(new EventTarget(), { hidden: false });
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let serial = 0, online = true;
  const window = Object.assign(new EventTarget(), {
    setTimeout: ((callback: () => void, delay: number) => { const id = ++serial; timers.set(id, { callback, delay }); return id; }) as Window['setTimeout'],
    clearTimeout: (id?: number) => { if (id !== undefined) timers.delete(id); },
  });
  return { document, window, online: () => online, timers, offline: () => { online = false; window.dispatchEvent(new Event('offline')); },
    reconnect: () => { online = true; window.dispatchEvent(new Event('online')); } };
}

test('visible polling starts once, coalesces focus events and schedules only after completion', async () => {
  const env = environment();
  let calls = 0, complete!: () => void;
  const stop = pollWhenVisible(() => { calls++; return new Promise<void>(resolve => { complete = resolve; }); }, 5000, env);
  env.window.dispatchEvent(new Event('focus'));
  env.document.dispatchEvent(new Event('visibilitychange'));
  await tick();
  assert.equal(calls, 1);
  assert.equal(env.timers.size, 0);
  complete();
  await tick();
  assert.equal(env.timers.size, 1);
  assert.equal([...env.timers.values()][0].delay, 5000);
  stop();
  assert.equal(env.timers.size, 0);
  env.window.dispatchEvent(new Event('focus'));
  await tick();
  assert.equal(calls, 1);
});

test('hidden and offline pages have no polling timers and resume immediately in the foreground', async () => {
  const env = environment();
  env.document.hidden = true;
  let calls = 0, interval = 15_000;
  const stop = pollWhenVisible(() => { calls++; }, () => interval, env);
  await tick();
  assert.equal(calls, 0);
  assert.equal(env.timers.size, 0);
  env.document.hidden = false;
  env.document.dispatchEvent(new Event('visibilitychange'));
  await tick();
  assert.equal(calls, 1);
  assert.equal([...env.timers.values()][0].delay, 15_000);
  env.offline();
  assert.equal(env.timers.size, 0);
  interval = 4000;
  env.reconnect();
  await tick();
  assert.equal(calls, 2);
  assert.equal([...env.timers.values()][0].delay, 4000);
  env.document.hidden = true;
  env.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(env.timers.size, 0);
  stop();
});

test('unmount before the initial microtask prevents an obsolete mount from starting work', async () => {
  const env = environment();
  let calls = 0;
  const stop = pollWhenVisible(() => { calls++; }, 5000, env);
  stop();
  await tick();
  assert.equal(calls, 0);
  assert.equal(env.timers.size, 0);
});
