/**
 * Isolated Node 24 API/worker resource benchmark. Requires loopback test PG.
 * MEWA_TEST_DATABASE_URL=... MEWA_TEST_REDIS_URL=redis://127.0.0.1:56379 \
 *   /path/to/node24 --import tsx scripts/benchmark-ecs-processes.ts
 * MEWA_PERF_EVIDENCE_MIB=1400, MEWA_PERF_DURATION_SECONDS=35,
 * MEWA_PERF_REQUESTS_PER_SECOND=20, MEWA_PERF_USERS=16,
 * MEWA_PERF_REPORT_PATH=/tmp/mewa-performance-20261028/process-100x.json.
 * Bodies are generated and verified one bounded row at a time. The fixture
 * builder never runs in either measured server process. No external model I/O.
 */
import assert from "node:assert/strict";
import { fork, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { Pool } from "pg";
import type { Database } from "../server/seed.js";
import { createPostgresDatabaseStore } from "../server/database-store.js";
import { toolResultBody, externalResultMetadata } from "../server/tool-result-bodies.js";
import { writeToolResultBodies } from "../server/tool-result-body-repository.js";

type Role = "api" | "worker";
type User = { cookie: string; agentId: string; humanConversationId: string };
type ChildConfig = { connectionString: string; secret: string; credentialKey: string; jobsSchema: string; role: Role };
const executeFile = promisify(execFile);
const script = fileURLToPath(import.meta.url);

function diagnostic(error: unknown, secrets: readonly string[] = [], depth = 0): Record<string, unknown> {
  const item = error as { name?: unknown; message?: unknown; code?: unknown; stack?: unknown; cause?: unknown } | undefined;
  const redact = (value: string) => secrets.reduce((text, secret) => secret ? text.replaceAll(secret, '[redacted]') : text, value)
    .replace(/(?:postgres(?:ql)?|rediss?|https?):\/\/[^\s)"']+/gi, '[redacted URL]').slice(0, 2000);
  return { name: typeof item?.name === 'string' ? redact(item.name) : 'Error', message: redact(typeof item?.message === 'string' ? item.message : String(error)),
    ...(typeof item?.code === 'string' && /^[A-Z_0-9]{1,40}$/.test(item.code) ? { code: item.code } : {}),
    ...(typeof item?.stack === 'string' ? { frames: item.stack.split('\n').filter(line => /^\s+at /.test(line)).slice(0, 5).map(redact) } : {}),
    ...(depth < 2 && item?.cause ? { cause: diagnostic(item.cause, secrets, depth + 1) } : {}) };
}

async function sourceManifest() {
  const listed = (await executeFile('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])).stdout.split('\0');
  const paths = [...new Set([...listed.filter(path => /\.(?:ts|tsx|mjs|json)$/.test(path) && !path.endsWith('.test.ts') && (/^(?:server|src)\//.test(path) || /^scripts\/(?:benchmark-ecs-(?:processes|load-worker)\.ts|build-state-worker\.mjs)$/.test(path) || !path.includes('/'))), 'server/postgres-state-worker.mjs'])].sort();
  const files = Object.fromEntries(await Promise.all(paths.map(async path => [path, createHash('sha256').update(await readFile(path)).digest('hex')])));
  return { at: new Date().toISOString(), git_head: (await executeFile('git', ['rev-parse', 'HEAD'])).stdout.trim(), files,
    sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex') };
}

async function childMain() {
  let starting: Promise<void> | undefined, closing: Promise<void> | undefined;
  let server: Awaited<ReturnType<typeof import("../server/async-postgres-app.js")["createAsyncMewaServerWithPostgres"]>> | undefined;
  let platform: Awaited<ReturnType<typeof import("../server/agent-platform.js")["createAgentPlatform"]>>;
  let role: Role | undefined;
  let modelRequests = 0;
  let confidential: string[] = [];
  const send = (value: unknown) => { if (process.connected) process.send?.(value); };
  const close = () => closing ??= (async () => {
    await starting?.catch(() => {});
    const result = await Promise.allSettled([server?.close(), platform?.close()]);
    if (result.some(item => item.status === "rejected")) process.exitCode = 1;
    if (process.connected) process.disconnect();
  })();
  process.on("message", (message: { kind: string; id?: number; config?: ChildConfig }) => {
    if (message.kind === "start" && !starting) starting = (async () => {
      const config = message.config!; role = config.role;
      confidential = [config.secret, config.credentialKey, config.connectionString];
      Object.assign(process.env, { MEWA_DATABASE_URL: config.connectionString, MEWA_CREDENTIAL_KEY: config.credentialKey,
        MEWA_TASK_QUEUE_SCHEMA: config.jobsSchema, MEWA_MANAGED_STATE: "true", MEWA_AGENT_EMBEDDED_WORKER: "false",
        MEWA_BROWSER_ENABLED: "false", MEWA_AGENT_CODE_ENABLED: "false", MEWA_AGENT_WEB_ENABLED: "false", MEWA_COMMERCE_ENABLED: "false" });
      const { createAsyncMewaServerWithPostgres } = await import("../server/async-postgres-app.js");
      const { createAgentPlatform } = await import("../server/agent-platform.js");
      const { createManagedRunner } = await import("../server/managed-runner.js");
      const provider = { onRequest: () => { modelRequests++; } };
      platform = await createAgentPlatform({ env: process.env, provider });
      assert.ok(platform);
      server = await createAsyncMewaServerWithPostgres({ platform, connectionString: config.connectionString, runtimeRole: role, provider,
        onUnavailable: () => send({ kind: "unavailable", role }),
        auth: { secret: config.secret, sendCode: async () => { throw new Error("Benchmark never sends OTP"); }, sendSmsCode: async () => { throw new Error("Benchmark never sends SMS"); } } });
      if (role === "worker") server.attachBackgroundRunner({ waitUntil: work => { void work.catch(() => {}); }, run: createManagedRunner(server, platform) });
      await new Promise<void>(resolve => server!.httpServer.listen(0, "127.0.0.1", resolve));
      if (role === "worker") await server.runBackground(Infinity);
      const address = server.httpServer.address(); assert(address && typeof address !== "string");
      send({ kind: "ready", role, pid: process.pid, node: process.version, base: `http://127.0.0.1:${address.port}`, platform: true, compiledStateWorker: process.env.NODE_ENV === "production" });
    })().catch(error => { send({ kind: "startup_failed", role, diagnostic: diagnostic(error, confidential) }); process.exitCode = 1; void close(); });
    else if (message.kind === "metrics" && server) send({ kind: "metrics", id: message.id, role, pid: process.pid,
      at: new Date().toISOString(), rss: process.memoryUsage.rss(), modelRequests, performance: server.performanceMetrics(), leader: server.backgroundLeadership() });
    else if (message.kind === "close") void close();
  });
  process.once("disconnect", () => { void close(); });
  process.once("SIGTERM", () => { void close(); });
}

function integer(name: string, fallback: number, min: number, max: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  return value;
}
function loopback(value: string | undefined, name: string): URL {
  if (!value) throw new Error(`${name} must explicitly identify a disposable loopback service`);
  const url = new URL(value);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error(`${name} must use loopback`);
  return url;
}

async function parentMain() {
  assert.match(process.version, /^v24\./, "Run this benchmark with the production Node 24 binary");
  const database = loopback(process.env.MEWA_TEST_DATABASE_URL, "MEWA_TEST_DATABASE_URL");
  const redis = process.env.MEWA_TEST_REDIS_URL ? loopback(process.env.MEWA_TEST_REDIS_URL, "MEWA_TEST_REDIS_URL").href : "";
  const mib = integer("MEWA_PERF_EVIDENCE_MIB", 1400, 1, 14000), duration = integer("MEWA_PERF_DURATION_SECONDS", 35, 1, 7200);
  const rate = integer("MEWA_PERF_REQUESTS_PER_SECOND", 20, 1, 1000), concurrency = integer("MEWA_PERF_CONCURRENCY", 16, 1, 1000);
  const userCount = integer("MEWA_PERF_USERS", 16, 2, 100);
  const reportPath = process.env.MEWA_PERF_REPORT_PATH ?? "/tmp/mewa-performance-20261028/process-100x.json";
  const schema = `perf_process_${randomUUID().replaceAll("-", "")}`, secret = randomBytes(32).toString("hex");
  const jobsSchema = `${schema}_jobs`, credentialKey = randomBytes(32).toString("base64");
  const connection = new URL(database); connection.searchParams.set("options", `-c search_path=${schema}`);
  const admin = new Pool({ connectionString: database.href, max: 1 }), sql = new Pool({ connectionString: connection.href, max: 2 });
  let store: Awaited<ReturnType<typeof createPostgresDatabaseStore>> | undefined;
  let loadWorker: Worker | undefined, createdSchema = false, schemasRemoved = false, failure: unknown, report: Record<string, any> | undefined;
  let sampling = false, sampler: ReturnType<typeof setInterval> | undefined;
  const resources: Array<{ child: ChildProcess; exited: Promise<void>; role: Role }> = [];
  const pendingSamples = new Set<Promise<void>>(), samples: unknown[] = [], childFailures: string[] = [];
  let failLoad: ((error: Error) => void) | undefined;
  let interrupted = false;
  const interrupt = () => { interrupted = true; void loadWorker?.terminate().catch(() => {}); };
  const assertContinuing = () => { if (interrupted) throw new Error("Benchmark interrupted"); };
  process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt);
  const metricRequests = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  let requestId = 0;
  const safeClose = async (resource: typeof resources[number]) => {
    const { child, exited } = resource;
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (child.connected) child.send({ kind: "close" }); else child.kill("SIGTERM");
    const wait = (milliseconds: number) => new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), milliseconds);
      void exited.then(() => { clearTimeout(timer); resolve(true); });
    });
    if (!await wait(10_000)) {
      child.kill("SIGTERM");
      if (!await wait(3_000)) { child.kill("SIGKILL"); await exited; }
    }
  };
  const start = async (role: Role) => {
    assertContinuing();
    const inherited = Object.fromEntries(["PATH", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "MEWA_STATE_POOL_MAX", "MEWA_READ_POOL_MAX", "MEWA_FILE_POOL_MAX", "MEWA_PLATFORM_POOL_MAX"]
      .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]]));
    const child = fork(script, ["--child"], { execPath: process.execPath, execArgv: ["--import", "tsx"], stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: { ...inherited, NODE_ENV: "production", MEWA_RUNTIME_ROLE: role, MEWA_REDIS_URL: redis, MEWA_REDIS_NAMESPACE: schema,
        MEWA_SERVERLESS: "false", MEWA_DEMO_MODE: "false", MEWA_PUBLIC_URL: "", VERCEL: "" } });
    child.stdout!.resume();
    let stderr = '';
    child.stderr!.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8000); });
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    child.once('exit', (code, signal) => {
      if (code !== 0 || signal) console.error(JSON.stringify({ event: 'mewa.process_benchmark.child_exit', role, code, signal,
        diagnostic: diagnostic(new Error(stderr || 'Child exited without an IPC diagnostic'), [secret, credentialKey, connection.href, redis]) }));
      failLoad?.(new Error(`${role} exited during the load`));
    });
    resources.push({ child, exited, role });
    child.on("message", (message: any) => {
      if (message.kind === "unavailable" || message.kind === "startup_failed") {
        childFailures.push(`${role}:${message.kind}`);
        console.error(JSON.stringify({ event: "mewa.process_benchmark.child_failed", role, stage: message.kind, diagnostic: message.diagnostic }));
        failLoad?.(new Error(`${role} became unavailable during the load`));
      }
      const request = message.kind === "metrics" && metricRequests.get(message.id);
      if (request) { clearTimeout(request.timer); metricRequests.delete(message.id); request.resolve(message); }
    });
    const ready = await new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`${role} startup timeout`)), 30_000);
      const receive = (message: any) => {
        if (message.kind === "ready") { clearTimeout(timeout); child.off("message", receive); resolve(message); }
        else if (message.kind === "startup_failed") { clearTimeout(timeout); reject(new Error(`${role} startup failed`)); }
      };
      child.on("message", receive);
      child.once("error", () => { clearTimeout(timeout); reject(new Error(`${role} process failed`)); });
      void exited.then(() => { clearTimeout(timeout); reject(new Error(`${role} exited before startup completed`)); });
      child.send({ kind: "start", config: { connectionString: connection.href, secret, credentialKey, jobsSchema, role } satisfies ChildConfig });
    });
    return { ...ready, child };
  };
  const metrics = (child: ChildProcess) => new Promise<any>((resolve, reject) => {
    const id = ++requestId;
    const timer = setTimeout(() => { metricRequests.delete(id); reject(new Error("Process metrics timeout")); }, 5000);
    metricRequests.set(id, { resolve, reject, timer });
    if (!child.connected) { clearTimeout(timer); metricRequests.delete(id); reject(new Error("Process disconnected")); }
    else child.send({ kind: "metrics", id });
  });
  const connections = async (pid: number) => {
    // Count only this process's established sockets to the test PG listener.
    // Match backend states when no Docker/NAT proxy rewrites source ports.
    const port = Number(database.port || 5432);
    let output: string;
    try { output = (await executeFile("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), `-iTCP:${port}`, "-sTCP:ESTABLISHED", "-F", "n"], { timeout: 3000 })).stdout; }
    catch (error) { if ((error as { code?: unknown }).code === 1) return { count: 0, matched_backend_states: {} }; throw new Error("Process socket attribution unavailable"); }
    const ports = [...new Set([...output.matchAll(new RegExp(`:(\\d+)->[^\\n]*:${port}(?:\\s|$)`, "gm"))].map(match => Number(match[1])))];
    if (!ports.length) return { count: 0, matched_backend_states: {} };
    const result = await sql.query("SELECT state,count(*)::integer AS count FROM pg_stat_activity WHERE datname=current_database() AND client_port=ANY($1::integer[]) GROUP BY state", [ports]);
    return { count: ports.length, matched_backend_count: result.rows.reduce((sum, row) => sum + row.count, 0),
      matched_backend_states: Object.fromEntries(result.rows.map(row => [row.state, row.count])) };
  };
  try {
    assert.equal((await admin.query("SHOW server_encoding")).rows[0].server_encoding, "UTF8", "Unicode evidence requires a UTF8 test database");
    const postgresVersion = (await admin.query("SHOW server_version")).rows[0].server_version as string;
    await executeFile(process.execPath, ["scripts/build-state-worker.mjs"], { cwd: process.cwd(), timeout: 30_000 });
    const workerSha256 = createHash("sha256").update(await readFile("server/postgres-state-worker.mjs")).digest("hex");
    await admin.query(`CREATE SCHEMA ${schema}`); createdSchema = true;
    store = await createPostgresDatabaseStore({ connectionString: connection.href });
    const users: User[] = [], now = Date.now(), at = new Date(now).toISOString();
    const db: Database = { version: 1, revision: 1, principals: [], conversations: [], messages: [], friendsByActor: {}, requests: {}, pendingAgentReplies: {},
      auth: { accounts: {}, sessions: {}, challenges: {}, limits: {} }, agentWork: { items: [] }, agentIdeas: { items: [] }, agentWakes: { events: [], policies: {} }, agentResultArtifacts: {} };
    for (let i = 0; i < userCount; i++) {
      const ownerId = `perf-person-${i}`, agentId = `perf-agent-${i}`, chatId = `perf-agent-chat-${i}`, humanConversationId = `perf-human-chat-${i}`;
      db.principals.push({ id: ownerId, kind: "human", name: `Synthetic person ${i}`, avatar: "/avatars/onboard-1.svg", bio: "Synthetic benchmark", online: true },
        { id: agentId, kind: "agent", name: `Synthetic agent ${i}`, ownerId, avatar: "/avatars/corn.png", bio: "Synthetic benchmark", online: false });
      db.conversations.push({ id: chatId, kind: "direct", name: "Synthetic companion", ownerId, memberIds: [ownerId, agentId], createdAt: at },
        { id: humanConversationId, kind: "direct", name: "Synthetic humans", memberIds: [ownerId, `perf-person-${(i + 1) % userCount}`], createdAt: at });
      db.friendsByActor[ownerId] = [`perf-person-${(i + 1) % userCount}`];
      const email = `perf-${i}@example.test`, token = randomBytes(32).toString("hex");
      db.auth!.accounts[email] = { id: ownerId, email, onboarded: true, createdAt: now };
      db.auth!.sessions[createHmac("sha256", secret).update(`session:${token}`).digest("hex")] = { actorId: ownerId, expiresAt: now + 86_400_000 };
      users.push({ cookie: `mewa_session=${token}`, agentId, humanConversationId });
      db.agentWakes!.policies[agentId] = { enabled: false, timezone: "Asia/Shanghai", quietStart: 23, quietEnd: 8, nextReviewAt: now + 86_400_000, notifiedCount: 0 };
      for (let j = 0; j < 20; j++) {
        const id = `${i}-${j}`, sourceMessageId = `perf-source-${id}`;
        db.messages.push({ id: sourceMessageId, conversationId: chatId, senderId: ownerId, text: `Synthetic source ${id}`, createdAt: at, reactions: {} });
        db.agentWork!.items.push({ id: `perf-work-${id}`, ownerId, agentId, conversationId: chatId, sourceKey: sourceMessageId, sourceMessageId, title: `Synthetic goal ${id}`, instruction: "Paused fixture", status: "paused", revision: 1, createdAt: at, updatedAt: at, step: 1, attempts: 0, taskHistory: [] });
        db.agentIdeas!.items.push({ id: `perf-idea-${id}`, ownerId, agentId, conversationId: chatId, topicKey: id, title: `Synthetic idea ${id}`, summary: "Synthetic list item", reason: "Fixture", nextStep: "No external action", evidence: "Synthetic source", category: "work", sourceMessageIds: [sourceMessageId], assessment: { relevance: 3, value: 2, novelty: 2, confidence: 3, timing: 1 }, status: "suggested", revision: 1, createdAt: at, updatedAt: at, expiresAt: new Date(now + 86_400_000).toISOString(), delivery: "ideas", runId: `perf-run-${id}` });
      }
    }
    const totalBytes = mib * 1024 * 1024, chunkBytes = 2 * 1024 * 1024, expectedDigest = createHash("sha256");
    let writtenBytes = 0, bodyCount = 0;
    const builderStarted = Date.now();
    const client = await sql.connect();
    try {
      while (writtenBytes < totalBytes) {
        assertContinuing();
        const bytes = Math.min(chunkBytes, totalBytes - writtenBytes), prefix = "独立证据😀\n";
        const text = prefix + randomBytes(Math.ceil((bytes - Buffer.byteLength(prefix)) * 3 / 4)).toString("base64").slice(0, bytes - Buffer.byteLength(prefix));
        const owner = bodyCount % userCount, id = `perf-body-${String(bodyCount).padStart(6, "0")}`;
        const item = { id, ownerId: `perf-person-${owner}`, agentId: `perf-agent-${owner}`, conversationId: `perf-agent-chat-${owner}`, runId: `perf-run-${id}`, toolName: "research", toolId: id, contentVersion: "v1", createdAt: at, sources: [], text };
        const body = toolResultBody(item, text);
        await writeToolResultBodies(client, [body]);
        db.agentResultArtifacts![id] = externalResultMetadata(item, body);
        expectedDigest.update(`${id}:${body.body.sha256}:${body.body.byteLength}\n`);
        writtenBytes += body.body.byteLength; bodyCount++;
        if (bodyCount % 100 === 0) console.log(JSON.stringify({ event: "mewa.process_benchmark.fixture", body_count: bodyCount, bytes: writtenBytes }));
      }
    } finally { client.release(); }
    await store.importDatabase(db); await store.close(); store = undefined;
    const fixtureBuildSeconds = (Date.now() - builderStarted) / 1000;
    const expectedHash = expectedDigest.digest("hex");
    const manifest = await sourceManifest();
    const manifestPath = `${reportPath}.source-manifest.json`;
    await mkdir(dirname(manifestPath), { recursive: true }); await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(JSON.stringify({ event: 'mewa.process_benchmark.source', path: manifestPath, sha256: manifest.sha256, compiled_worker_sha256: workerSha256 }));
    const api = await start("api"), worker = await start("worker");
    const startedManifest = await sourceManifest();
    await writeFile(`${reportPath}.started-source-manifest.json`, `${JSON.stringify(startedManifest, null, 2)}\n`);
    assert.equal(startedManifest.sha256, manifest.sha256, 'Source files changed during child startup; repeat with a stable runtime source');
    assertContinuing();
    for (const user of users) for (const resource of ["ideas", "work?overview=true", "status"]) {
      const response = await fetch(`${api.base}/api/agents/${user.agentId}/${resource}`, { headers: { Cookie: user.cookie } }); assert.equal(response.status, 200);
    }
    const sample = async () => {
      if (sampling) return; sampling = true;
      try {
        for (const node of [api, worker]) {
          const metric = await metrics(node.child), pg = await connections(node.pid);
          samples.push({ role: node.role, pid: node.pid, at: metric.at, rss_bytes: metric.rss, event_loop: metric.performance.eventLoop,
            timing_counts: Object.fromEntries(Object.entries(metric.performance.timings).map(([name, value]: [string, any]) => [name, value.count])),
            postgres: pg, leader: metric.leader, model_requests: metric.modelRequests, details: metric.performance.details });
        }
      } finally { sampling = false; }
    };
    await sample();
    sampler = setInterval(() => { const work = sample(); pendingSamples.add(work); void work.catch(() => childFailures.push("sample_failed")).finally(() => pendingSamples.delete(work)); }, 1000);
    loadWorker = new Worker(new URL("./benchmark-ecs-load-worker.ts", import.meta.url), { execArgv: ["--import", "tsx"], workerData: { base: api.base, users, durationSeconds: duration, requestsPerSecond: rate, concurrency, phase: "processes" } });
    const result = await new Promise<any>((resolve, reject) => {
      failLoad = reject;
      loadWorker!.on("message", message => {
        if (message.event === "mewa.benchmark.progress") console.log(JSON.stringify({ ...message,
          durability: "acknowledgement counters only; every message ID and full evidence are verified after the complete load",
          processes: ["api", "worker"].flatMap(role => {
            const latest = samples.findLast((sample: any) => sample.role === role) as any;
            return latest ? [{ role, at: latest.at, rss_bytes: latest.rss_bytes, postgres_connections: latest.postgres.count,
              event_loop: latest.event_loop, timing_counts: latest.timing_counts, leader: latest.leader, model_requests: latest.model_requests }] : [];
          }) }));
        else resolve(message);
      });
      loadWorker!.once("error", reject); loadWorker!.once("exit", code => { if (code) reject(new Error("Load worker failed")); });
    }).finally(() => { failLoad = undefined; });
    clearInterval(sampler); sampler = undefined; await Promise.allSettled([...pendingSamples]); await sample();
    const durable = Number((await sql.query("SELECT count(*) FROM mewa_messages WHERE id=ANY($1::text[])", [result.acknowledged_message_ids])).rows[0].count);
    assert.equal(new Set(result.acknowledged_message_ids).size, result.acknowledged_messages); assert.equal(durable, result.acknowledged_messages);
    const actualDigest = createHash("sha256"); let verifiedBytes = 0, verifiedBodies = 0;
    for (const [id, metadata] of Object.entries(db.agentResultArtifacts!)) {
      assertContinuing();
      const row = (await sql.query("SELECT text,sha256,byte_length FROM mewa_tool_result_bodies WHERE id=$1 AND content_version=$2", [id, metadata.contentVersion])).rows[0];
      assert.ok(row); const hash = createHash("sha256").update(row.text).digest("hex"), bytes = Buffer.byteLength(row.text);
      assert.equal(hash, metadata.body!.sha256); assert.equal(hash, row.sha256); assert.equal(bytes, Number(row.byte_length));
      actualDigest.update(`${id}:${hash}:${bytes}\n`); verifiedBytes += bytes; verifiedBodies++;
    }
    assert.equal(actualDigest.digest("hex"), expectedHash); assert.equal(verifiedBytes, totalBytes); assert.equal(verifiedBodies, bodyCount);
    assert.equal(Number((await sql.query("SELECT count(*) FROM mewa_state_entries WHERE collection='agentResultArtifacts' AND payload ? 'text'")).rows[0].count), 0);
    assert.deepEqual(childFailures, []);
    assert.ok(samples.every((sample: any) => sample.model_requests === 0), "synthetic load must never invoke a model");
    const { acknowledged_message_ids: _ids, ...visible } = result;
    const perProcess = [api, worker].map(node => {
      const rows = samples.filter((row: any) => row.role === node.role) as any[];
      return { role: node.role, pid: node.pid, node: node.node, platform: node.platform, compiled_state_worker: node.compiledStateWorker, samples: rows.length,
        rss_min_bytes: Math.min(...rows.map(row => row.rss_bytes)), rss_max_bytes: Math.max(...rows.map(row => row.rss_bytes)), rss_end_bytes: rows.at(-1).rss_bytes,
        pg_connections_max: Math.max(...rows.map(row => row.postgres.count)), event_loop_window_p99_max_ms: Math.max(...rows.map(row => row.event_loop.p99Ms)),
        timing_counts_before: rows[0].timing_counts, timing_counts_after: rows.at(-1).timing_counts };
    });
    report = { benchmark: "isolated full-platform API and managed worker OS processes with streamed external tool evidence", node: process.version, postgres: postgresVersion, compiled_worker_sha256: workerSha256,
      source_manifest: { path: manifestPath, sha256: manifest.sha256, unchanged_during_startup: true },
      scope: "local short synthetic process-resource sample; not ECS capacity or 30-minute/two-hour acceptance", evidence_mib: mib, fixture_body_chunk_bytes: chunkBytes,
      platform: "createAgentPlatform + createAsyncMewaServerWithPostgres + worker createManagedRunner, matching resident entry assembly; browser/code/web/payments and model I/O disabled",
      child_environment: "explicit PATH/temp/locale/timezone/pool-size whitelist plus generated test configuration; no inherited application credentials or provider settings",
      fixture_build_seconds: fixtureBuildSeconds, users: userCount, requests_per_second: rate, duration_seconds: duration,
      model_requests: 0, redis: redis ? "explicit loopback test namespace" : "disabled", body_integrity: { count: verifiedBodies, bytes: verifiedBytes, sha256: expectedHash, all_bodies_read_back: true },
      postgres_connection_measurement: "per-process established TCP sockets to the explicit PG listener; backend-state matching may be unavailable through Docker NAT",
      durable_acknowledgements: durable, http: visible, processes: perProcess, samples };
  } catch (error) { failure = error; }
  finally {
    if (sampler) clearInterval(sampler);
    await Promise.allSettled([...pendingSamples]);
    for (const request of metricRequests.values()) { clearTimeout(request.timer); request.reject(new Error("Benchmark closing")); } metricRequests.clear();
    const closed = await Promise.allSettled([loadWorker?.terminate(), ...resources.map(safeClose), store?.close()]);
    if (closed.some(result => result.status === "rejected")) failure ??= new Error("Benchmark resource cleanup failed");
    if (resources.some(resource => resource.child.exitCode !== 0 || resource.child.signalCode)) failure ??= new Error("Benchmark child did not close cleanly");
    const dropped = await Promise.allSettled([createdSchema ? (async () => {
      await admin.query(`DROP SCHEMA IF EXISTS ${jobsSchema},${schema} CASCADE`);
      schemasRemoved = Number((await admin.query("SELECT count(*) FROM pg_namespace WHERE nspname=ANY($1::text[])", [[schema, jobsSchema]])).rows[0].count) === 0;
      assert.equal(schemasRemoved, true);
    })() : Promise.resolve()]);
    if (dropped.some(result => result.status === "rejected")) failure ??= new Error("Benchmark fixture cleanup failed");
    const ended = await Promise.allSettled([sql.end(), admin.end()]);
    if (ended.some(result => result.status === "rejected")) failure ??= new Error("Benchmark pool cleanup failed");
    if (report) report.cleanup = { children: resources.map(resource => ({ role: resource.role, pid: resource.child.pid, exit_code: resource.child.exitCode, signal: resource.child.signalCode })),
      schema_removed: schemasRemoved, jobs_schema_removed: schemasRemoved };
    process.off("SIGINT", interrupt); process.off("SIGTERM", interrupt);
    if (interrupted) failure ??= new Error("Benchmark interrupted");
  }
  if (failure) {
    console.error(JSON.stringify({ event: "mewa.process_benchmark.failed", diagnostic: diagnostic(failure, [secret, credentialKey, connection.href, database.href, redis]),
      interrupted, cleanup: { schemas_removed: schemasRemoved, children: resources.map(resource => ({ role: resource.role, pid: resource.child.pid, exit_code: resource.child.exitCode, signal: resource.child.signalCode })) } }));
    process.exitCode = 1;
  } else if (report) {
    await mkdir(dirname(reportPath), { recursive: true }); await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify({ event: "mewa.process_benchmark.complete", report: reportPath, body_integrity: report.body_integrity,
      durable_acknowledgements: report.durable_acknowledgements, failures: report.http.failures, processes: report.processes, cleanup: report.cleanup }));
  }
}

if (process.argv.includes("--child")) await childMain();
else await parentMain();
