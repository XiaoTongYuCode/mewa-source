import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { appendStateOutbox, createStateOutboxDispatcher, redisStatePublisher, STATE_OUTBOX_SCHEMA } from "./state-outbox.js";
import { createRedisRuntime } from "./redis.js";

const databaseUrl = process.env.MEWA_TEST_DATABASE_URL, redisUrl = process.env.MEWA_TEST_REDIS_URL;
async function fixture(t: TestContext) {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = `outbox_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(databaseUrl!); url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: url.href });
  await pool.query(STATE_OUTBOX_SCHEMA);
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const append = async (revision: number) => {
    const client = await pool.connect();
    try { await client.query("BEGIN"); await appendStateOutbox(client, revision, ["state"]); await client.query("COMMIT"); }
    finally { client.release(); }
  };
  return { pool, append };
}

test("outbox is atomic with business state and is invisible before commit", { skip: !databaseUrl }, async t => {
  const { pool } = await fixture(t), client = await pool.connect();
  try {
    await client.query("BEGIN"); await appendStateOutbox(client, 1, ["messages"]);
    assert.equal((await pool.query("SELECT count(*) FROM mewa_state_outbox")).rows[0].count, "0");
    await client.query("ROLLBACK");
    assert.equal((await pool.query("SELECT count(*) FROM mewa_state_outbox")).rows[0].count, "0");
    await client.query("BEGIN"); await appendStateOutbox(client, 1, ["messages"]); await client.query("COMMIT");
    assert.deepEqual((await pool.query("SELECT revision,domains FROM mewa_state_outbox")).rows, [{ revision: "1", domains: ["messages"] }]);
  } finally { client.release(); }
});

test("independent dispatchers claim separate batches and never hold PG locks during publication", { skip: !databaseUrl }, async t => {
  const { pool, append } = await fixture(t);
  for (let revision = 1; revision <= 4; revision++) await append(revision);
  let release!: () => void, arrived!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; }), entered = new Promise<void>(resolve => { arrived = resolve; });
  const published: number[] = [];
  const first = createStateOutboxDispatcher({ pool, batchSize: 2, publish: async event => { arrived(); await paused; published.push(event.revision); return true; } });
  const second = createStateOutboxDispatcher({ pool, batchSize: 2, publish: async event => { published.push(event.revision); return true; } });
  const pending = first.tick(); await entered;
  try { assert.equal(await second.tick(), 2); assert.equal(published.length, 2); }
  finally { release(); }
  assert.equal(await pending, 2);
  assert.deepEqual(published.sort(), [1, 2, 3, 4]);
  assert.equal((await pool.query("SELECT count(*) FROM mewa_state_outbox WHERE delivered_at IS NULL")).rows[0].count, "0");
  await first.close(); await second.close();
});

test("unavailable publisher retries durably and expired claims recover after a crash", { skip: !databaseUrl }, async t => {
  const { pool, append } = await fixture(t); await append(1); await append(2);
  const failing = createStateOutboxDispatcher({ pool, publish: async () => false });
  assert.equal(await failing.tick(), 0);
  assert.equal(failing.metrics().pending, 2); assert.equal(failing.metrics().retried, 2);
  await pool.query("UPDATE mewa_state_outbox SET next_attempt_at=now()-interval '1 second',lease_token=$1,lease_until=now()-interval '1 second'", [randomUUID()]);
  const received: number[] = [];
  const recovered = createStateOutboxDispatcher({ pool, publish: async event => { received.push(event.revision); return true; } });
  assert.equal(await recovered.tick(), 2); assert.deepEqual(received.sort(), [1, 2]);
  assert.equal(await recovered.tick(), 0);
  await failing.close(); await recovered.close();
});

test("Redis notifications keep a monotonic version through duplicate and reordered outbox deliveries", { skip: !redisUrl }, async t => {
  const redis = createRedisRuntime({ url: redisUrl, namespace: `outbox-test:${randomUUID()}` });
  t.after(async () => { await redis.run(client => client.del(`${redis.namespace}:state:revision`)); await redis.close(); });
  const publish = redisStatePublisher(redis);
  for (const revision of [12, 12, 10, 15, 14]) assert.equal(await publish({ version: 1, revision, domains: ["state"] }), true);
  assert.equal(await redis.run(client => client.get(`${redis.namespace}:state:revision`)), "15");
});
