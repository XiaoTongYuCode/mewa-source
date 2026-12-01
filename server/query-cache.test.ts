import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { createQueryCache, QueryCacheBusyError, QueryCacheRevisionError } from "./query-cache.js";
import { createRedisRuntime } from "./redis.js";

const redisUrl = process.env.MEWA_TEST_REDIS_URL;
const namespace = () => `mewa:test:${randomUUID()}`;
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(accept => { resolve = accept; }); return { promise, resolve }; };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("disabled Redis coalesces same-scope reads, isolates principals and protects origin concurrency", async () => {
  const redis = createRedisRuntime({ namespace: namespace() });
  const cache = createQueryCache(redis, { maxConcurrentLoads: 1, maxQueuedLoads: 1 });
  const started = deferred<void>();
  const complete = deferred<void>();
  let calls = 0;
  const query = { scope: "user:a", key: "ideas:first", load: async () => { calls += 1; started.resolve(); await complete.promise; return { revision: 3, value: ["a"] }; } };
  const first = cache.getOrLoad(query);
  await started.promise;
  const duplicate = cache.getOrLoad(query);
  const second = cache.getOrLoad({ ...query, scope: "user:b", load: async () => ({ revision: 4, value: ["b"] }) });
  await assert.rejects(cache.getOrLoad({ ...query, scope: "user:c" }), QueryCacheBusyError);
  complete.resolve();
  assert.deepEqual(await first, { revision: 3, value: ["a"] });
  assert.deepEqual(await duplicate, await first);
  assert.deepEqual(await second, { revision: 4, value: ["b"] });
  assert.equal(calls, 1);
  assert.equal(cache.metrics().maxActiveLoads, 1);
  assert.equal(cache.metrics().coalesced, 1);
  await redis.close();
});

test("origin queue has a deadline and minimumRevision never silently returns older data", async () => {
  const redis = createRedisRuntime({ namespace: namespace() });
  const cache = createQueryCache(redis, { maxConcurrentLoads: 1, maxQueuedLoads: 1, queueTimeoutMs: 15 });
  const complete = deferred<void>();
  const started = deferred<void>();
  const first = cache.getOrLoad({ scope: "a", key: "list", load: async () => { started.resolve(); await complete.promise; return { revision: 1, value: [] }; } });
  await started.promise;
  await assert.rejects(cache.getOrLoad({ scope: "b", key: "list", load: async () => ({ revision: 1, value: [] }) }), QueryCacheBusyError);
  complete.resolve();
  await first;
  await assert.rejects(cache.getOrLoad({ scope: "a", key: "list", minimumRevision: 2, load: async () => ({ revision: 1, value: [] }) }), QueryCacheRevisionError);
  await redis.close();
});

test("Redis connection failures have bounded latency, circuit breaking, and origin fallback", async () => {
  const redis = createRedisRuntime({ namespace: namespace(), url: "redis://127.0.0.1:1", timeoutMs: 30, failureThreshold: 1 });
  const cache = createQueryCache(redis);
  const began = performance.now();
  assert.deepEqual(await cache.getOrLoad({ scope: "a", key: "list", load: async () => ({ revision: 7, value: ["available"] }) }), { revision: 7, value: ["available"] });
  assert.ok(performance.now() - began < 1_000);
  assert.equal(redis.metrics().circuitOpen, true);
  await cache.invalidate("a", 8);
  assert.equal(redis.metrics().connections, 1);
  assert.ok(redis.metrics().bypasses >= 1);
  await redis.close();
});

test("real Redis: bounded DTO cache, principal/filter isolation, minimum revision and expiry", { skip: !redisUrl }, async t => {
  const redis = createRedisRuntime({ namespace: namespace(), url: redisUrl, timeoutMs: 1_000 });
  t.after(() => redis.close());
  const cache = createQueryCache(redis, { ttlMs: 80, maxValueBytes: 128 });
  let loads = 0;
  const query = { scope: "user:a", key: "list:active:first", load: async () => ({ revision: ++loads, value: ["one"] }) };
  assert.equal((await cache.getOrLoad(query)).revision, 1);
  assert.equal((await cache.getOrLoad(query)).revision, 1);
  assert.equal(loads, 1);
  assert.equal((await cache.getOrLoad({ ...query, minimumRevision: 2 })).revision, 2);
  await cache.getOrLoad({ ...query, scope: "user:b" });
  await cache.getOrLoad({ ...query, key: "list:archived:first" });
  assert.equal(loads, 4);
  await pause(100);
  await cache.getOrLoad(query);
  assert.equal(loads, 5);
  const large = { ...query, key: "large", load: async () => ({ revision: 6, value: "x".repeat(129) }) };
  await cache.getOrLoad(large);
  await cache.getOrLoad(large);
  assert.equal(cache.metrics().oversized, 2);
  assert.equal(cache.metrics().hits, 1);
});

test("real Redis: late fill cannot undo committed invalidation, duplicate or out-of-order events", { skip: !redisUrl }, async t => {
  const redis = createRedisRuntime({ namespace: namespace(), url: redisUrl, timeoutMs: 1_000 });
  t.after(() => redis.close());
  const cache = createQueryCache(redis);
  const started = deferred<void>();
  const complete = deferred<void>();
  const query = { scope: "user:a", key: "goals:first", load: async () => { started.resolve(); await complete.promise; return { revision: 1, value: ["old"] }; } };
  const old = cache.getOrLoad(query);
  await started.promise;
  assert.equal(await cache.invalidate(query.scope, 3), true);
  assert.equal(await cache.invalidate(query.scope, 3), true);
  assert.equal(await cache.invalidate(query.scope, 2), true);
  complete.resolve();
  await old;
  assert.equal(cache.metrics().rejectedFills, 1);
  let loads = 0;
  const fresh = { ...query, load: async () => { loads += 1; return { revision: 3, value: ["new"] }; } };
  assert.deepEqual((await cache.getOrLoad(fresh)).value, ["new"]);
  assert.deepEqual((await cache.getOrLoad(fresh)).value, ["new"]);
  assert.equal(loads, 1);
});

test("real Redis: watermark eviction changes generation and fences an old in-flight fill", { skip: !redisUrl }, async t => {
  const redis = createRedisRuntime({ namespace: namespace(), url: redisUrl, timeoutMs: 1_000 });
  t.after(() => redis.close());
  const cache = createQueryCache(redis);
  const complete = deferred<void>();
  const started = deferred<void>();
  const scope = "user:a";
  const old = cache.getOrLoad({ scope, key: "list", load: async () => { started.resolve(); await complete.promise; return { revision: 1, value: ["old"] }; } });
  await started.promise;
  await cache.invalidate(scope, 5);
  // Simulate eviction/restart removing the fence while a query is already in flight.
  const watermark = `${redis.namespace}:query:{${createHash("sha256").update(scope).digest("hex")}}:watermark`;
  await redis.run(client => client.del(watermark));
  const secondProcess = createQueryCache(redis);
  const fresh = { scope, key: "list", load: async () => ({ revision: 5, value: ["new"] }) };
  await secondProcess.getOrLoad(fresh);
  complete.resolve();
  await old;
  assert.equal(cache.metrics().rejectedFills, 1);
  assert.deepEqual(await secondProcess.getOrLoad(fresh), { revision: 5, value: ["new"] });
});

test("real Redis: lag bypass, operation deadline and recovery after circuit cooldown", { skip: !redisUrl }, async t => {
  const redis = createRedisRuntime({ namespace: namespace(), url: redisUrl, timeoutMs: 50, failureThreshold: 1, cooldownMs: 30 });
  t.after(() => redis.close());
  let healthy = true;
  const cache = createQueryCache(redis, { canUseCache: () => healthy });
  let loads = 0;
  const query = { scope: "a", key: "list", load: async () => ({ revision: ++loads, value: [] }) };
  await cache.getOrLoad(query);
  healthy = false;
  await cache.getOrLoad(query);
  assert.equal(loads, 2);
  assert.equal(cache.metrics().cacheBypasses, 1);
  assert.equal(await redis.run(() => new Promise<never>(() => {})), undefined);
  assert.equal(redis.metrics().timeouts, 1);
  assert.equal(redis.metrics().circuitOpen, true);
  await pause(40);
  assert.equal(await redis.run(client => client.ping()), "PONG");
  assert.equal(redis.metrics().circuitOpen, false);
  assert.equal(redis.metrics().connections, 2);
});

test("real Redis: JSON empty values are hits, server metrics are allowlisted, disconnect reconnects and close is final", { skip: !redisUrl }, async t => {
  const redis = createRedisRuntime({ namespace: namespace(), url: redisUrl, timeoutMs: 1_000 });
  t.after(() => redis.close());
  const cache = createQueryCache(redis);
  let loads = 0;
  const values = [null, false, 0, "", []];
  for (const [index, value] of values.entries()) {
    const query = { scope: "a", key: String(index), load: async () => { loads += 1; return { revision: 1, value }; } };
    assert.deepEqual((await cache.getOrLoad(query)).value, value);
    assert.deepEqual((await cache.getOrLoad(query)).value, value);
  }
  assert.equal(loads, values.length);
  assert.equal(cache.metrics().hits, values.length);
  const metrics = await redis.serverMetrics();
  assert.ok(metrics && metrics.used_memory > 0);
  assert.equal(typeof metrics?.evicted_keys, "number");
  assert.equal(metrics?.redis_version, undefined);
  await redis.run(async client => { client.destroy(); return true; });
  assert.equal(await redis.run(client => client.ping()), "PONG");
  const connections = redis.metrics().connections;
  await redis.close();
  assert.equal(await redis.run(client => client.ping()), undefined);
  assert.equal(redis.metrics().connections, connections);
  assert.ok(redis.metrics().durationBuckets.some(bucket => bucket.count > 0));
});
