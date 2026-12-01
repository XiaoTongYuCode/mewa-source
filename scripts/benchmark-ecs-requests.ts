/**
 * Local synthetic HTTP benchmark. Requires an explicitly supplied disposable DB.
 * MEWA_TEST_DATABASE_URL=... npx tsx scripts/benchmark-ecs-requests.ts
 * Dimensions: MEWA_PERF_EVIDENCE_MIB (14), MEWA_PERF_DURATION_SECONDS (15 per phase),
 * MEWA_PERF_REQUESTS_PER_SECOND (20), MEWA_PERF_CONCURRENCY (16), MEWA_PERF_USERS (16),
 * MEWA_PERF_PG_WRITE_DELAY_MS (100), MEWA_PERF_COORDINATOR (sync or async). Optional MEWA_TEST_REDIS_URL, isolated namespace.
 * Starts its own loopback-only HTTP server; never accepts an external target URL.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { Pool } from "pg";
import type { Database } from "../server/seed.js";
import { createPostgresDatabaseStore } from "../server/database-store.js";

const databaseUrl = process.env.MEWA_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("Set MEWA_TEST_DATABASE_URL to an isolated PostgreSQL instance");
const number = (name: string, fallback: number, min: number, max: number) => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  return value;
};
const coordinatorMode = process.env.MEWA_PERF_COORDINATOR ?? "sync";
if (!["sync", "async"].includes(coordinatorMode)) throw new Error("MEWA_PERF_COORDINATOR must be sync or async");
const evidenceMiB = number("MEWA_PERF_EVIDENCE_MIB", 14, 0.01, 1400);
const durationSeconds = number("MEWA_PERF_DURATION_SECONDS", 15, 1, 86400);
const requestsPerSecond = number("MEWA_PERF_REQUESTS_PER_SECOND", 20, 1, 10000);
const concurrency = Math.floor(number("MEWA_PERF_CONCURRENCY", 16, 1, 1000));
const userCount = Math.floor(number("MEWA_PERF_USERS", 16, 2, 100));
const writeDelayMs = number("MEWA_PERF_PG_WRITE_DELAY_MS", 100, 0, 10000);
const schema = `perf_http_${randomUUID().replaceAll("-", "")}`;
// Explicit test-only dependencies: never inherit production Redis or provider settings.
process.env.MEWA_REDIS_URL = process.env.MEWA_TEST_REDIS_URL ?? "";
process.env.MEWA_REDIS_NAMESPACE = schema;
process.env.MEWA_SERVERLESS = "false";
process.env.MEWA_DEMO_MODE = "false";
process.env.MEWA_PUBLIC_URL = "";
process.env.NODE_ENV = "test";
process.env.MEWA_RUNTIME_ROLE = "combined";
delete process.env.VERCEL;
const { createMewaServerWithPostgres } = await import("../server/postgres-app.js");
const admin = new Pool({ connectionString: databaseUrl });
const connection = new URL(databaseUrl);
connection.searchParams.set("options", `-c search_path=${schema} -c work_mem=4MB`);
const sql = new Pool({ connectionString: connection.href });
const authSecret = randomBytes(32).toString("hex");
const users: { cookie: string; agentId: string; humanConversationId: string }[] = [];
let server: Awaited<ReturnType<typeof createMewaServerWithPostgres>> | undefined;
let store: Awaited<ReturnType<typeof createPostgresDatabaseStore>> | undefined;

function makeDatabase(): Database {
  const now = Date.now(), at = new Date(now).toISOString();
  const db: Database = { version: 1, revision: 1, principals: [], conversations: [], messages: [], friendsByActor: {}, requests: {}, pendingAgentReplies: {},
    auth: { accounts: {}, sessions: {}, challenges: {}, limits: {} }, agentWork: { items: [] }, agentIdeas: { items: [] }, agentWakes: { events: [], policies: {} }, agentResultArtifacts: {} };
  for (let i = 0; i < userCount; i++) {
    const ownerId = `perf-person-${i}`, agentId = `perf-agent-${i}`, chatId = `perf-agent-chat-${i}`, humanConversationId = `perf-human-chat-${i}`;
    db.principals.push({ id: ownerId, kind: "human", name: `Synthetic person ${i}`, avatar: "/avatars/onboard-1.svg", bio: "Synthetic benchmark", online: true },
      { id: agentId, kind: "agent", name: `Synthetic agent ${i}`, ownerId, avatar: "/avatars/corn.png", bio: "Synthetic benchmark", online: false });
    db.conversations.push({ id: chatId, kind: "direct", name: "Synthetic companion", ownerId, memberIds: [ownerId, agentId], createdAt: at },
      { id: humanConversationId, kind: "direct", name: "Synthetic humans only", memberIds: [ownerId, `perf-person-${(i + 1) % userCount}`], createdAt: at });
    db.friendsByActor[ownerId] = [`perf-person-${(i + 1) % userCount}`];
    const email = `perf-${i}@example.test`, token = randomBytes(32).toString("hex");
    db.auth!.accounts[email] = { id: ownerId, email, onboarded: true, createdAt: now };
    db.auth!.sessions[createHmac("sha256", authSecret).update(`session:${token}`).digest("hex")] = { actorId: ownerId, expiresAt: now + 7 * 86400000 };
    users.push({ cookie: `mewa_session=${token}`, agentId, humanConversationId });
    db.agentWakes!.policies[agentId] = { enabled: false, timezone: "Asia/Shanghai", quietStart: 23, quietEnd: 8, nextReviewAt: now + 86400000, notifiedCount: 0 };
    for (let j = 0; j < 20; j++) {
      const id = `${i}-${j}`, sourceMessageId = `perf-source-${id}`;
      db.messages.push({ id: sourceMessageId, conversationId: chatId, senderId: ownerId, text: `Synthetic source ${id}`, createdAt: at, reactions: {} });
      db.agentWork!.items.push({ id: `perf-work-${id}`, ownerId, agentId, conversationId: chatId, sourceKey: sourceMessageId, sourceMessageId, title: `Synthetic goal ${id}`, instruction: "No external action; paused benchmark fixture", status: "paused", revision: 1, createdAt: at, updatedAt: at, step: 1, attempts: 0, taskHistory: [] });
      db.agentIdeas!.items.push({ id: `perf-idea-${id}`, ownerId, agentId, conversationId: chatId, topicKey: id, title: `Synthetic idea ${id}`, summary: "Synthetic list item", reason: "Benchmark fixture", nextStep: "No external action", evidence: "Synthetic source", category: "work", sourceMessageIds: [sourceMessageId], assessment: { relevance: 3, value: 2, novelty: 2, confidence: 3, timing: 1 }, status: "suggested", revision: 1, createdAt: at, updatedAt: at, expiresAt: new Date(now + 86400000).toISOString(), delivery: "ideas", runId: `perf-run-${id}` });
    }
  }
  const bodyBytes = Math.ceil(evidenceMiB * 1024 * 1024 / 762);
  for (let i = 0; i < 762; i++) {
    let text = "";
    for (let j = 0; text.length < bodyBytes; j++) text += createHash("sha256").update(`${i}:${j}`).digest("base64");
    const owner = i % userCount, id = `perf-evidence-${i}`;
    db.agentResultArtifacts![id] = { id, ownerId: `perf-person-${owner}`, agentId: `perf-agent-${owner}`, conversationId: `perf-agent-chat-${owner}`, runId: `perf-run-${i}`, toolName: "research", toolId: `perf-tool-${i}`, text: text.slice(0, bodyBytes), contentVersion: "v1", createdAt: at, sources: [] };
  }
  return db;
}

type LoadResult = { acknowledged_messages: number; acknowledged_message_ids: string[]; [key: string]: unknown };
async function load(base: string, phase: string): Promise<LoadResult> {
  const worker = new Worker(new URL("./benchmark-ecs-load-worker.ts", import.meta.url), { execArgv: ["--import", "tsx"], workerData: { base, phase, users, durationSeconds, requestsPerSecond, concurrency } });
  try {
    return await new Promise((resolve, reject) => {
      worker.on("message", (message: LoadResult & { event?: string }) => {
        if (message.event === "mewa.benchmark.progress") console.log(JSON.stringify(message));
        else resolve(message);
      }); worker.once("error", reject);
      worker.once("exit", code => { if (code !== 0) reject(new Error(`Load generator exited with code ${code}`)); });
    });
  } finally { await worker.terminate(); }
}

try {
  await admin.query(`CREATE SCHEMA ${schema}`);
  store = await createPostgresDatabaseStore({ connectionString: connection.href });
  let db: Database | undefined = makeDatabase();
  const artifactBytes = Object.values(db.agentResultArtifacts!).reduce((sum, item) => sum + Buffer.byteLength(item.text!), 0);
  const artifactDigest = createHash("md5").update(Object.entries(db.agentResultArtifacts!).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${key}:${createHash("md5").update(item.text!).digest("hex")}`).join(",")).digest("hex");
  await store.importDatabase(db);
  await store.close(); store = undefined;
  db = undefined; // The load fixture must not pin all original evidence for the entire run.
  let providerRequests = 0;
  server = await createMewaServerWithPostgres({ connectionString: connection.href, asynchronous: coordinatorMode === "async", provider: { onRequest: () => { providerRequests++; } },
    auth: { secret: authSecret, sendCode: async () => { throw new Error("Benchmark never sends OTP"); }, sendSmsCode: async () => { throw new Error("Benchmark never sends SMS"); } } });
  await new Promise<void>(resolve => server!.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address(); assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  for (const user of users) for (const resource of ["ideas", "work?overview=true", "status"]) {
    const response = await fetch(`${base}/api/agents/${user.agentId}/${resource}`, { headers: { Cookie: user.cookie } });
    assert.equal(response.status, 200);
    const data = await response.json() as { items?: unknown[] };
    if (resource !== "status") assert.equal(data.items?.length, 20, "warmup returns actual scoped synthetic list items");
  }
  const reports: unknown[] = [];
  for (const delay of [0, ...(writeDelayMs ? [writeDelayMs] : [])]) {
    if (delay) await sql.query(`CREATE FUNCTION perf_delay_message() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.text LIKE 'perf human message %' THEN PERFORM pg_sleep(${delay / 1000}); END IF; RETURN NEW; END $$;
      CREATE TRIGGER perf_delay_message BEFORE INSERT ON mewa_messages FOR EACH ROW EXECUTE FUNCTION perf_delay_message()`);
    const before = Number((await sql.query("SELECT count(*) FROM mewa_messages WHERE text LIKE 'perf human message %'")).rows[0].count);
    const loop = monitorEventLoopDelay({ resolution: 10 }); loop.enable();
    const utilization = performance.eventLoopUtilization();
    const result = await load(base, delay ? `delayed-${delay}` : "normal");
    const eventLoopUtilization = performance.eventLoopUtilization(utilization); loop.disable();
    await server.readFresh();
    const after = Number((await sql.query("SELECT count(*) FROM mewa_messages WHERE text LIKE 'perf human message %'")).rows[0].count);
    const durableAcknowledgements = Number((await sql.query("SELECT count(*) FROM mewa_messages WHERE id=ANY($1::text[])", [result.acknowledged_message_ids])).rows[0].count);
    assert.equal(durableAcknowledgements, result.acknowledged_messages, "every success response identifies a committed message");
    assert.equal(new Set(result.acknowledged_message_ids).size, result.acknowledged_messages, "successful distinct request IDs never return duplicate messages");
    const { acknowledged_message_ids: _ids, ...visibleResult } = result;
    reports.push({ ...visibleResult, pg_added_message_write_delay_ms: delay, committed_without_success_response: after - before - result.acknowledged_messages,
      event_loop: { p50_ms: loop.percentile(50) / 1e6, p95_ms: loop.percentile(95) / 1e6, p99_ms: loop.percentile(99) / 1e6, max_ms: loop.max / 1e6, utilization: eventLoopUtilization.utilization },
      memory_rss_bytes: process.memoryUsage.rss(), durable_messages: after - before, server_metrics: server.performanceMetrics() });
    if (delay) await sql.query("DROP TRIGGER perf_delay_message ON mewa_messages; DROP FUNCTION perf_delay_message()");
  }
  assert.equal(providerRequests, 0, "human-only load must not invoke a model");
  const evidence = await sql.query(`SELECT count(*)::integer AS count, sum(octet_length(coalesce(e.payload->>'text',b.text)))::bigint AS bytes,
    md5(string_agg(e.key || ':' || md5(coalesce(e.payload->>'text',b.text)),',' ORDER BY e.key)) AS digest
    FROM mewa_state_entries e LEFT JOIN mewa_tool_result_bodies b ON b.id=e.payload->>'id' AND b.content_version=e.payload->>'contentVersion'
    WHERE e.collection='agentResultArtifacts'`);
  assert.equal(evidence.rows[0].count, 762); assert.equal(Number(evidence.rows[0].bytes), artifactBytes); assert.equal(evidence.rows[0].digest, artifactDigest);
  const report = { benchmark: "isolated HTTP fixed-arrival multi-user reads and human-only durable messages", node: process.version,
    coordinator: coordinatorMode, evidence_mib: evidenceMiB, artifact_bytes: artifactBytes, users: userCount, requests_per_second: requestsPerSecond, concurrency, duration_seconds_per_phase: durationSeconds,
    mix: "20% ideas, 20% goal overview, 20% status, 20% liveness, 20% human message POST", generator: "separate worker thread; fixed arrival rate; excess concurrency counted as admission failures",
    redis: process.env.MEWA_TEST_REDIS_URL ? "explicit isolated test Redis namespace" : "disabled", model_requests: providerRequests,
    evidence_preserved: true, scope: "short local synthetic sample; not ECS SLO or steady-state/soak acceptance", phases: reports };
  if (process.env.MEWA_PERF_REPORT_PATH) await writeFile(process.env.MEWA_PERF_REPORT_PATH, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
} finally {
  await server?.close(); await store?.close(); await sql.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end();
}
