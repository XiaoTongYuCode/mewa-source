import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import test from "node:test";
import { Pool } from "pg";

const url = process.env.MEWA_TEST_DATABASE_URL;
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type Health = { role?: string; backgroundLeader?: boolean };
type Probe = { kind: "response"; status: number; health: Health } | { kind: "transport"; code: string };

// This is a process lifecycle test, not a cold-transpilation latency SLO. Give
// cold imports 20s under parallel CI load, then observe three 1s worker ticks.
async function waitForRole(options: { role: string; leader: boolean; probe(): Promise<Probe>; checkExit(): void; logs(): string;
  now?: () => number; pause?: (ms: number) => Promise<void>; startupMs?: number; leadershipMs?: number }) {
  const now = options.now ?? Date.now, pause = options.pause ?? delay;
  const started = now(); let phase: "listener" | "leadership" = "listener", phaseStarted = started;
  let deadline = started + (options.startupMs ?? 20_000), listenerMs: number | undefined, last: Probe | undefined;
  const detail = () => JSON.stringify({ phase, elapsedMs: now() - started, phaseElapsedMs: now() - phaseStarted, listenerMs, lastProbe: last }) + "\n" + options.logs();
  for (;;) {
    options.checkExit(); last = await options.probe();
    if (last.kind === "response") {
      assert.equal(last.status, 200, detail());
      assert.equal(last.health.role, options.role, detail());
      assert.ok(now() < deadline, detail());
      if (!options.leader || last.health.backgroundLeader === true) return last.health;
      if (phase === "listener") {
        listenerMs = now() - started; phase = "leadership"; phaseStarted = now();
        deadline = phaseStarted + (options.leadershipMs ?? 3_000);
      }
    }
    assert.ok(now() < deadline, detail()); await pause(50);
  }
}

test("role readiness separates bounded listener startup from worker election and retains failure evidence", async () => {
  let now = 0;
  const options = { role: "worker", leader: true, now: () => now, pause: async (ms: number) => { now += ms; },
    startupMs: 1_000, leadershipMs: 300, checkExit() {}, logs: () => "synthetic listener log" };
  const result = await waitForRole({ ...options, async probe(): Promise<Probe> {
    return now < 900 ? { kind: "transport", code: "ECONNREFUSED" } : { kind: "response", status: 200, health: { role: "worker", backgroundLeader: now >= 1_100 } };
  } });
  assert.equal(result.backgroundLeader, true);
  assert.equal(now, 1_100, "a bounded 900ms startup plus 200ms election must not fail a shared 1000ms deadline");
  now = 0;
  await assert.rejects(waitForRole({ ...options, async probe() { return { kind: "transport", code: "ECONNREFUSED" }; } }), /"phase":"listener".*"elapsedMs":1000.*ECONNREFUSED/);
  now = 0;
  await assert.rejects(waitForRole({ ...options, async probe() { return { kind: "response", status: 200, health: { role: "worker", backgroundLeader: false } }; } }), /"phase":"leadership".*"elapsedMs":300.*backgroundLeader/);
  now = 0;
  await assert.rejects(waitForRole({ ...options, async probe() { return { kind: "response", status: 503, health: { role: "worker" } }; } }), /"status":503/);
  assert.equal(now, 0, "an actual unhealthy HTTP response cannot be swallowed as startup retry");
});

async function port() {
  const listener = createServer(); await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address(); assert(address && typeof address !== "string");
  await new Promise<void>(resolve => listener.close(() => resolve())); return address.port;
}

test("explicit resident entries separate roles and SIGTERM releases worker leadership before restart", { skip: !url, timeout: 90_000 }, async t => {
  const admin = new Pool({ connectionString: url });
  const schema = `process_role_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const apiPort = await port(), workerPort = await port();
  const children: ReturnType<typeof start>[] = [];
  function start(entry: "api" | "background-worker") {
    const child = spawn(process.execPath, ["--import", "tsx", `server/${entry}.ts`], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], env: {
      PATH: process.env.PATH, NODE_ENV: "test", MEWA_DEMO_MODE: "true", MEWA_DATABASE_URL: connection.href,
      MEWA_CREDENTIAL_KEY: randomBytes(32).toString("base64"), MEWA_TASK_QUEUE_SCHEMA: `${schema}_jobs`,
      MEWA_RUNTIME_ROLE: "combined", HOST: "127.0.0.1", PORT: String(apiPort), MEWA_WORKER_PORT: String(workerPort),
      MEWA_AI_API_KEY: "", MEWA_BROWSER_ENABLED: "false", MEWA_AGENT_WEB_ENABLED: "false", MEWA_REDIS_URL: "",
    } });
    let logs = ""; child.stdout.on("data", part => { logs = (logs + part).slice(-4000); }); child.stderr.on("data", part => { logs = (logs + part).slice(-4000); });
    const exited = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", code => resolve(code)); });
    return { child, exited, logs: () => logs, async stop() {
      if (child.exitCode !== null || child.signalCode) return exited;
      child.kill("SIGTERM");
      const kill = setTimeout(() => child.kill("SIGKILL"), 8_000); kill.unref();
      try { return await exited; } finally { clearTimeout(kill); }
    } };
  }
  t.after(async () => {
    for (const child of children.reverse()) await child.stop();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema}_jobs CASCADE`); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  });
  async function ready(target: ReturnType<typeof start>, targetPort: number, leader = false) {
    return waitForRole({ role: leader ? "worker" : "api", leader, logs: target.logs,
      checkExit() { assert.equal(target.child.exitCode, null, target.logs()); assert.equal(target.child.signalCode, null, target.logs()); },
      async probe(): Promise<Probe> {
        try {
          const response = await fetch(`http://127.0.0.1:${targetPort}/api/health`, { signal: AbortSignal.timeout(500) });
          if (response.status !== 200) { await response.body?.cancel().catch(() => {}); return { kind: "response", status: response.status, health: {} }; }
          const health = await response.json().catch(() => ({})) as Health;
          return { kind: "response", status: response.status, health: { role: health.role, backgroundLeader: health.backgroundLeader } };
        } catch (error) {
          return { kind: "transport", code: String((error as { cause?: { code?: string }; name?: string }).cause?.code ?? (error as Error).name) };
        }
      },
    });
  }
  const api = start("api"); children.push(api);
  assert.equal((await ready(api, apiPort)).role, "api", "entry overrides a stale combined value in the shared environment");
  const worker = start("background-worker"); children.push(worker);
  assert.equal((await ready(worker, workerPort, true)).role, "worker");
  assert.equal(await worker.stop(), 0, worker.logs());
  assert.equal((await ready(api, apiPort)).backgroundLeader, false);
  const held = await admin.query(`SELECT count(*)::integer AS count FROM pg_locks WHERE locktype='advisory' AND granted
    AND classid=(hashtext($1)::bigint & 4294967295)::oid AND objid=(hashtext('mewa-background-leadership')::bigint & 4294967295)::oid`, [schema]);
  assert.equal(held.rows[0].count, 0, "clean worker exit releases its dedicated leadership session");
  const replacement = start("background-worker"); children.push(replacement);
  assert.equal((await ready(replacement, workerPort, true)).backgroundLeader, true);
  assert.equal(await replacement.stop(), 0, replacement.logs());
  assert.equal(await api.stop(), 0, api.logs());
});
