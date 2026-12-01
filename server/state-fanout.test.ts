import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createRedisRuntime } from "./redis.js";
import { createStateFanout } from "./state-fanout.js";
import { redisStatePublisher } from "./state-outbox.js";

const url = process.env.MEWA_TEST_REDIS_URL;
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, timeout = 3_000) {
  const deadline = Date.now() + timeout;
  while (!check()) { assert.ok(Date.now() < deadline, "fanout condition timed out"); await delay(10); }
}
function fixture(t: TestContext, ttlMs = 1_000) {
  const namespace = `mewa:fanout-test:${randomUUID()}`;
  const redis = createRedisRuntime({ namespace, url, timeoutMs: 500 });
  const received: unknown[] = [], revisions: number[] = [];
  const fanout = createStateFanout({ redis, url, timeoutMs: 500, ttlMs, refreshMs: 100, onTransient: value => received.push(value), onRevision: value => revisions.push(value) });
  t.after(async () => {
    await fanout.close();
    await redis.run(client => client.del([`${namespace}:{transient}:watermark`, `${namespace}:{transient}:latest`, `${namespace}:state:revision`]));
    await redis.close();
  });
  return { redis, fanout, received, revisions, namespace };
}

test("fanout disabled, unavailable and invalid endpoints remain bounded", async () => {
  for (const endpoint of [undefined, "redis://127.0.0.1:1", "invalid://fixture"]) {
    const redis = createRedisRuntime({ namespace: `mewa:test:${randomUUID()}`, url: endpoint, timeoutMs: 30 });
    const fanout = createStateFanout({ redis, url: endpoint, timeoutMs: 30, onTransient() {}, onRevision() {} });
    const before = performance.now(); await fanout.start();
    assert.equal(await fanout.publishTransient({ epoch: "1", sequence: 1, state: { running: true } }), false);
    await fanout.close(); await redis.close(); assert.ok(performance.now() - before < 1_000);
  }
});

test("late subscribers recover latest transient state and revision events coalesce monotonically", { skip: !url }, async t => {
  const f = fixture(t);
  assert.equal(await f.fanout.publishTransient({ epoch: "1", sequence: 1, state: { draft: "first" } }), true);
  await f.fanout.start();
  assert.deepEqual(f.received, [{ draft: "first" }]);
  await f.fanout.publishTransient({ epoch: "1", sequence: 2, state: { draft: "second" } });
  await until(() => f.received.length === 2);
  const publish = redisStatePublisher(f.redis);
  await publish({ version: 1, revision: 9, domains: ["messages"] });
  await publish({ version: 1, revision: 8, domains: ["messages"] });
  await until(() => f.revisions.length === 1);
  assert.deepEqual(f.revisions, [9]);
  await f.fanout.refreshLatest(); assert.equal(f.received.length, 2, "periodic recovery must not repeat the same sequence");
});

test("epoch and sequence fences reject late progress even after TTL expiry and preserve bigint ordering", { skip: !url }, async t => {
  const f = fixture(t, 150); await f.fanout.start();
  assert.equal(await f.fanout.publishTransient({ epoch: "9007199254740992", sequence: 99, state: { leader: "old" } }), true);
  assert.equal(await f.fanout.publishTransient({ epoch: "9007199254740993", sequence: 1, state: { leader: "new" } }), true);
  assert.equal(await f.fanout.publishTransient({ epoch: "9007199254740992", sequence: 100, state: { leader: "old" } }), false);
  assert.equal(await f.fanout.publishTransient({ epoch: "9007199254740993", sequence: 1, state: { leader: "duplicate" } }), false);
  await until(() => f.received.at(-1) === null);
  assert.equal(await f.fanout.publishTransient({ epoch: "9007199254740992", sequence: 101, state: { leader: "resurrected" } }), false);
  assert.equal(await f.redis.run(client => client.get(`${f.namespace}:{transient}:latest`)), null);
});

test("subscriber disconnect recovers lost Pub/Sub progress from the bounded latest key", { skip: !url }, async t => {
  const f = fixture(t, 3_000); await f.fanout.start();
  const clients = await f.redis.run(client => client.sendCommand(["CLIENT", "LIST"]));
  assert.equal(typeof clients, "string");
  const id = String(clients).split("\n").find(line => line.includes(`name=${f.namespace}:fanout `))?.match(/^id=(\d+) /)?.[1];
  assert.ok(id);
  await f.redis.run(client => client.sendCommand(["CLIENT", "KILL", "ID", id]));
  await until(() => !f.fanout.metrics().connected);
  await f.fanout.publishTransient({ epoch: "3", sequence: 1, state: { recovered: true } });
  await until(() => f.fanout.metrics().reconnects >= 2);
  await until(() => f.received.some(value => (value as { recovered?: boolean })?.recovered));
});

test("oversized, cyclic and malformed transient values never replace valid progress", { skip: !url }, async t => {
  const f = fixture(t); await f.fanout.start();
  await f.fanout.publishTransient({ epoch: "1", sequence: 1, state: { valid: true } });
  const cyclic: { self?: unknown } = {}; cyclic.self = cyclic;
  assert.equal(await f.fanout.publishTransient({ epoch: "1", sequence: 2, state: "x".repeat(512 * 1024) }), false);
  assert.equal(await f.fanout.publishTransient({ epoch: "1", sequence: 2, state: cyclic }), false);
  assert.equal(await f.fanout.publishTransient({ epoch: "01", sequence: 2, state: {} }), false);
  await f.redis.run(client => client.publish(`${f.namespace}:{transient}:events`, "{broken"));
  await until(() => f.fanout.metrics().invalid === 1);
  assert.deepEqual(f.received, [{ valid: true }]);
});
