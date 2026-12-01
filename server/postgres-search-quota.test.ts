import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createAgentRuntime } from "./agent-runtime.js";
import { createPostgresSearchQuota } from "./postgres-search-quota.js";

const url = process.env.MEWA_TEST_DATABASE_URL;

async function fixture(t: TestContext) {
  const admin = new Pool({ connectionString: url! });
  const schema = `search_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const clients: { close(): Promise<void> }[] = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  return { admin, schema, connectionString: connection.href, track<T extends { close(): Promise<void> }>(client: T) { clients.push(client); return client; } };
}

test("PostgreSQL shares finite search capacity across independent instances and the Shanghai month boundary", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const clients = Array.from({ length: 6 }, () => f.track(createPostgresSearchQuota({ connectionString: f.connectionString })));
  const date = new Date("2026-10-31T15:59:59Z");
  const attempts = await Promise.allSettled(clients.map(client => client.reserve(2, date)));
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 2);
  assert.equal(attempts.filter(result => result.status === "rejected" && result.reason.code === "SEARCH_QUOTA_EXHAUSTED").length, 4);
  const restarted = f.track(createPostgresSearchQuota({ connectionString: f.connectionString }));
  await assert.rejects(restarted.reserve(2, date), { code: "SEARCH_QUOTA_EXHAUSTED" });
  await restarted.reserve(2, new Date("2026-10-31T16:00:00Z"));
  const rows = await f.admin.query(`SELECT month,request_count FROM ${f.schema}.mewa_search_usage ORDER BY month`);
  assert.deepEqual(rows.rows, [{ month: "2026-10", request_count: 2 }, { month: "2026-11", request_count: 1 }]);
  await assert.rejects(restarted.reserve(1, date), { code: "SEARCH_QUOTA_EXHAUSTED" }, "lowering a configured limit must not refund old requests");
  for (const limit of [-1, 501, Number.NaN, 1.5]) await assert.rejects(restarted.reserve(limit, date), { code: "SEARCH_QUOTA_CONFIG" });
  await assert.rejects(restarted.reserve(0, date), { code: "SEARCH_QUOTA_EXHAUSTED" });
  assert.deepEqual((await f.admin.query(`SELECT month,request_count FROM ${f.schema}.mewa_search_usage ORDER BY month`)).rows, rows.rows);
});

test("runtime dispatch waits for shared PG reservation, retains ambiguous attempts and does not fall back to local quota", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const env = { MEWA_DATABASE_URL: f.connectionString, MEWA_DOUBAO_SEARCH_API_KEY: "test-only-provider-key", MEWA_AGENT_SEARCH_PROVIDER: "doubao", MEWA_DOUBAO_SEARCH_MONTHLY_LIMIT: "1", MEWA_DOUBAO_SEARCH_USAGE_DIR: "/invalid/local/path/never-used", NODE_ENV: "production" };
  let calls = 0;
  const make = (publicAddress = "8.8.8.8") => f.track(createAgentRuntime({ env, now: () => new Date("2026-10-12T00:00:00Z"), lookup: async () => [{ address: publicAddress, family: 4 }], request: async () => {
    calls++;
    assert.equal((await f.admin.query(`SELECT request_count FROM ${f.schema}.mewa_search_usage`)).rows[0].request_count, 1, "quota must be durable before request dispatch");
    throw new Error("ambiguous transport failure");
  } }));
  assert.equal((await make("127.0.0.1").execute("web_search", { query: "test" })).code, "UNSAFE_URL");
  assert.equal(calls, 0);
  assert.equal((await make().execute("web_search", { query: "test" })).code, "TOOL_FAILED");
  assert.equal((await make().execute("web_search", { query: "test" })).code, "SEARCH_QUOTA_EXHAUSTED");
  assert.equal(calls, 1);
  const offline = f.track(createAgentRuntime({ env: { ...env, MEWA_DATABASE_URL: undefined }, lookup: async () => [{ address: "8.8.8.8", family: 4 }], request: async () => { calls++; throw new Error("must not dispatch"); } }));
  assert.equal((await offline.execute("web_search", { query: "test" })).code, "SEARCH_QUOTA_UNAVAILABLE");
  assert.equal(calls, 1);
});

test("a PostgreSQL reservation failure blocks paid dispatch and keeps prior usage intact", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const quota = f.track(createPostgresSearchQuota({ connectionString: f.connectionString }));
  await quota.reserve(2, new Date("2026-10-12T00:00:00Z"));
  await f.admin.query(`CREATE FUNCTION ${f.schema}.reject_quota_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture rejects quota writes'; END $$`);
  await f.admin.query(`CREATE TRIGGER reject_quota_update BEFORE INSERT OR UPDATE ON ${f.schema}.mewa_search_usage FOR EACH ROW EXECUTE FUNCTION ${f.schema}.reject_quota_update()`);
  let calls = 0;
  const runtime = f.track(createAgentRuntime({ env: { MEWA_DATABASE_URL: f.connectionString, MEWA_DOUBAO_SEARCH_API_KEY: "test-only-provider-key", MEWA_AGENT_SEARCH_PROVIDER: "doubao", MEWA_DOUBAO_SEARCH_MONTHLY_LIMIT: "2" }, now: () => new Date("2026-10-12T00:00:00Z"), lookup: async () => [{ address: "8.8.8.8", family: 4 }], request: async () => { calls++; throw new Error("must not dispatch"); } }));
  assert.equal((await runtime.execute("web_search", { query: "test" })).code, "SEARCH_QUOTA_UNAVAILABLE");
  assert.equal(calls, 0);
  assert.equal((await f.admin.query(`SELECT request_count FROM ${f.schema}.mewa_search_usage`)).rows[0].request_count, 1);
});
