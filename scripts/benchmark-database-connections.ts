import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createAgentPlatform } from "../server/agent-platform.js";
import { createAsyncMewaServerWithPostgres } from "../server/async-postgres-app.js";
import { createManagedRunner } from "../server/managed-runner.js";

// Explicit local-only diagnostic. A separate database makes pg_stat_activity
// counts attributable even while other test schemas are active on this server.
const supplied = process.env.MEWA_TEST_DATABASE_URL;
if (!supplied) throw new Error("MEWA_TEST_DATABASE_URL is required");
const connection = new URL(supplied);
if (!["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname)) throw new Error("Connection budget diagnostic requires a disposable loopback PostgreSQL server");
const admin = new Pool({ connectionString: supplied, max: 1 });
const testServerMaxConnections = Number((await admin.query("SHOW max_connections")).rows[0].max_connections);
const database = `mewa_pool_${randomUUID().replaceAll("-", "")}`;
await admin.query(`CREATE DATABASE ${database} TEMPLATE template0 ENCODING 'UTF8'`);
connection.pathname = `/${database}`;
const services: Array<Awaited<ReturnType<typeof createAsyncMewaServerWithPostgres>>> = [];
const platforms: Array<NonNullable<Awaited<ReturnType<typeof createAgentPlatform>>>> = [];
process.env.MEWA_REDIS_URL = "";
process.env.MEWA_STATE_POOL_MAX = "2"; process.env.MEWA_READ_POOL_MAX = "2"; process.env.MEWA_FILE_POOL_MAX = "2";
const maxima: Record<string, number> = {};
let peak = 0, activePeak = 0, sampling: ReturnType<typeof setInterval> | undefined, polling = false;
async function sample() {
  const result = await admin.query<{ application_name: string; count: number; active: number }>(`SELECT application_name,count(*)::integer AS count,
    count(*) FILTER (WHERE state='active')::integer AS active FROM pg_stat_activity WHERE datname=$1 GROUP BY application_name`, [database]);
  let total = 0, active = 0;
  for (const row of result.rows) { maxima[row.application_name] = Math.max(maxima[row.application_name] ?? 0, row.count); total += row.count; active += row.active; }
  peak = Math.max(peak, total); activePeak = Math.max(activePeak, active);
  return { total, active, byPool: Object.fromEntries(result.rows.map(row => [row.application_name, row.count])) };
}
try {
  for (const role of ["api", "worker"] as const) {
    const platform = (await createAgentPlatform({ env: { MEWA_DATABASE_URL: connection.href, MEWA_CREDENTIAL_KEY: randomBytes(32).toString("base64"),
      MEWA_MANAGED_STATE: "true", MEWA_AGENT_EMBEDDED_WORKER: "false", MEWA_RUNTIME_ROLE: role, MEWA_PLATFORM_POOL_MAX: "4" }, provider: {} }))!;
    platforms.push(platform);
    const server = await createAsyncMewaServerWithPostgres({ connectionString: connection.href, runtimeRole: role, platform, auth: false, provider: {} }); services.push(server);
    if (role === "worker") server.attachBackgroundRunner({ waitUntil() {}, run: createManagedRunner(server, platform) });
    await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  }
  await services[1].runBackground(Date.now() + 5_000);
  const idle = await sample();
  sampling = setInterval(() => { if (!polling) { polling = true; void sample().finally(() => { polling = false; }); } }, 5);
  const listener = services[0].httpServer.address(); assert(listener && typeof listener !== "string");
  const base = `http://127.0.0.1:${listener.port}/api`;
  await Promise.all([
    ...Array.from({ length: 24 }, (_, index) => fetch(base + "/messages", { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({ actorId: "me", conversationId: "direct-xia", requestId: `pool-budget-${index}`, text: `Budget fixture ${index}` }) }).then(response => { assert.equal(response.status, 201); return response.arrayBuffer(); })),
    ...Array.from({ length: 24 }, () => fetch(base + "/bootstrap?actorId=me", { signal: AbortSignal.timeout(8_000) }).then(response => { assert.equal(response.status, 200); return response.arrayBuffer(); })),
    ...platforms.flatMap(platform => Array.from({ length: 12 }, () => platform.pool.query("SELECT pg_sleep(0.03)"))),
  ]);
  await services[1].runBackground(Date.now() + 5_000);
  const settled = await sample();
  console.log(JSON.stringify({ diagnostic: "isolated-api-worker-connection-budget", testServerMaxConnections, productionConnectionBudget: 40, configuredCeilings: { api: 12, worker: 14, total: 26, includesOptionalOutbox: true },
    workload: { concurrentMessages: 24, concurrentReads: 24, boundedPlatformQueriesPerRole: 12 }, redisEnabled: false, idle, settled, observedPeakConnections: peak, observedPeakActive: activePeak, maximumConnectionsByPool: maxima }, null, 2));
} finally {
  if (sampling) clearInterval(sampling);
  while (polling) await new Promise(resolve => setTimeout(resolve, 5));
  for (const server of services.reverse()) { server.httpServer.closeAllConnections(); await server.close(); }
  for (const platform of platforms) await platform.close();
  await admin.query(`DROP DATABASE ${database} WITH (FORCE)`); await admin.end();
}
