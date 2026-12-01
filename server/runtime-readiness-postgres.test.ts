import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createAsyncMewaServerWithPostgres } from "./async-postgres-app.js";

const databaseUrl = process.env.MEWA_TEST_DATABASE_URL;
test("readiness reports blocked dependencies promptly while liveness and worker isolation remain available", { skip: !databaseUrl, timeout: 20_000 }, async t => {
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const schema = `readiness_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(databaseUrl!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const sql = new Pool({ connectionString: connection.href, max: 2 });
  const server = await createAsyncMewaServerWithPostgres({ connectionString: connection.href, auth: false, provider: {}, runtimeRole: "worker" });
  const blocker = await sql.connect();
  t.after(async () => {
    await blocker.query("ROLLBACK"); blocker.release();
    await server.close(); await sql.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  });
  await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address(); assert(address && typeof address !== "string");
  const api = (path: string) => fetch(`http://127.0.0.1:${address.port}/api/${path}`);
  assert.equal((await api("ready")).status, 200);
  assert.equal((await api("bootstrap?actorId=me")).status, 404);
  await new Promise(resolve => setTimeout(resolve, 300));
  await blocker.query("BEGIN"); await blocker.query("LOCK TABLE mewa_state_revision IN ACCESS EXCLUSIVE MODE");
  const start = performance.now();
  const results = await Promise.all([api("ready"), api("ready"), api("ready")]);
  for (const result of results) {
    assert.equal(result.status, 503);
    assert.deepEqual(await result.json(), { ok: false, check: "readiness", role: "worker" });
  }
  assert.ok(performance.now() - start < 2_500, "readiness has its own bounded response deadline");
  assert.equal((await api("health")).status, 200);
  const waiting = await sql.query("SELECT count(*)::integer AS n FROM pg_stat_activity WHERE application_name='mewa-committed-reader' AND wait_event_type='Lock' AND query='SELECT revision FROM mewa_state_revision WHERE singleton' AND query LIKE 'SELECT revision%'");
  assert.equal(waiting.rows[0].n, 1, "concurrent probes share one bounded query");
  await blocker.query("ROLLBACK");
  assert.equal((await api("ready")).status, 200);
});
