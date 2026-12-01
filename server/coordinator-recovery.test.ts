import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { get, request } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { Pool } from "pg";
import { createMewaServerWithPostgres, type CoordinatorFailure } from "./postgres-app.js";

const url = process.env.MEWA_TEST_DATABASE_URL;
const run = promisify(execFile);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
async function fixture(t: TestContext, options: Partial<Parameters<typeof createMewaServerWithPostgres>[0]> = {}) {
  const admin = new Pool({ connectionString: url });
  const schema = `recovery_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(url!); scoped.searchParams.set("options", `-c search_path=${schema}`);
  const failures: CoordinatorFailure[] = [];
  const server = await createMewaServerWithPostgres({ connectionString: scoped.href, provider: {},
    auth: { secret: "coordinator-recovery-test-secret-long-enough", sendCode: async () => {} },
    onUnavailable: reason => { failures.push(reason); }, ...options });
  await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address(); assert(address && typeof address !== "string");
  t.after(async () => {
    await server.close().catch(() => {});
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  });
  const base = `http://127.0.0.1:${address.port}`;
  const bounded = () => server.attachBackgroundRunner({ waitUntil() {}, run: async () => {}, deadline: () => Date.now() + 250 });
  return { server, base, failures, bounded };
}

test("a disconnected queued HTTP request is never dispatched and cannot poison the coordinator", { skip: !url, timeout: 15_000 }, async t => {
  const f = await fixture(t); f.bounded();
  const entered = deferred(), release = deferred();
  const work = f.server.runExclusive(async () => { entered.resolve(); await release.promise; }, false);
  await entered.promise;
  const arrival = once(f.server.httpServer, "request");
  const client = get(`${f.base}/api/auth/session`); client.on("error", () => {});
  const [, response] = await arrival;
  const closed = once(response, "close"); client.destroy(); await closed;
  release.resolve(); await work;
  await pause(350);
  assert.equal((await fetch(`${f.base}/api/health`)).status, 200);
  assert.deepEqual(f.failures, []);
});

test("disconnecting an asynchronous mutation retains its lease until the handler finishes", { skip: !url, timeout: 15_000 }, async t => {
  const entered = deferred(), release = deferred();
  const f = await fixture(t, { auth: { secret: "coordinator-abort-mutation-test-secret", sendCode: async () => { entered.resolve(); await release.promise; } } });
  f.bounded();
  const arrival = once(f.server.httpServer, "request");
  const client = request(`${f.base}/api/auth/code`, { method: "POST", headers: { "Content-Type": "application/json" } });
  client.on("error", () => {}); client.end(JSON.stringify({ email: "abort@example.test" }));
  const [, response] = await arrival; await entered.promise;
  const closed = once(response, "close"); client.destroy(); await closed;
  let refreshed = false;
  const refreshing = f.server.readFresh().then(() => { refreshed = true; });
  try {
    await pause(50);
    assert.equal(refreshed, false, "socket close alone cannot release a mutation's lease");
  } finally { release.resolve(); }
  await refreshing;
  await pause(350);
  assert.deepEqual(f.failures, []);
  assert.equal((await fetch(`${f.base}/api/health`)).status, 200);
});

test("aborted public file transfers release the coordinator without a fatal request timeout", { skip: !url, timeout: 20_000 }, async t => {
  await run(process.execPath, ["scripts/build-state-worker.mjs"]);
  const directory = await mkdtemp(join(tmpdir(), "mewa-public-abort-"));
  await mkdir(join(directory, "welcome"));
  await writeFile(join(directory, "welcome/index.html"), "public page".repeat(1_000_000));
  await writeFile(join(directory, "index.html"), "application shell".repeat(1_000_000));
  await writeFile(join(directory, "large.bin"), Buffer.alloc(16 * 1024 * 1024, 65));
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  t.after(async () => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; await rm(directory, { recursive: true, force: true }); });
  const f = await fixture(t, { distDir: directory }); f.bounded();
  for (const path of ["/", "/large.bin", "/chat"]) {
    await new Promise<void>((resolve, reject) => {
      const client = get(`${f.base}${path}`, response => {
        assert.equal(response.statusCode, 200);
        response.once("data", () => { response.destroy(); client.destroy(); resolve(); });
        response.on("error", () => {});
      });
      client.on("error", reject);
    });
    await pause(350);
    assert.equal((await fetch(`${f.base}/api/health`)).status, 200);
  }
  assert.deepEqual(f.failures, []);
});

test("a real request deadline signals supervisor recovery once and refuses stale state", { skip: !url, timeout: 15_000 }, async t => {
  const release = deferred();
  const f = await fixture(t, { auth: { secret: "coordinator-timeout-test-secret-long", sendCode: () => release.promise } });
  f.bounded();
  try {
    const response = await fetch(`${f.base}/api/auth/code`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "timeout@example.test" }) });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, "DATABASE_COORDINATOR_UNAVAILABLE");
    assert.deepEqual(f.failures, ["request_deadline"]);
    assert.equal((await fetch(`${f.base}/api/health`)).status, 503);
    assert.deepEqual(f.failures, ["request_deadline"]);
  } finally { release.resolve(); await pause(50); }
});

test("a lost state worker is detected without waiting for incoming traffic", { skip: !url, timeout: 15_000 }, async t => {
  let worker: Worker | undefined;
  const original = Worker.prototype.postMessage;
  const mocked = t.mock.method(Worker.prototype, "postMessage", function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
    worker = this;
    return original.apply(this, args);
  });
  const f = await fixture(t);
  mocked.mock.restore();
  assert(worker); await worker.terminate();
  const deadline = Date.now() + 3000;
  while (!f.failures.length && Date.now() < deadline) await pause(20);
  assert.deepEqual(f.failures, ["state_worker_unavailable"]);
  assert.equal((await fetch(`${f.base}/api/health`)).status, 503);
});

test("resident recovery exits nonzero even if a broken executor remains alive", { timeout: 5000 }, async () => {
  await assert.rejects(run(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import { restartUnavailableCoordinator } from './server/resident-recovery.ts';
    setInterval(() => {}, 1000);
    restartUnavailableCoordinator('unsafe_background_shutdown');
  `]), (error: unknown) => {
    const result = error as { code: number; stderr: string; killed: boolean };
    assert.equal(result.code, 1); assert.equal(result.killed, false);
    assert.match(result.stderr, /unsafe_background_shutdown/);
    return true;
  });
});
