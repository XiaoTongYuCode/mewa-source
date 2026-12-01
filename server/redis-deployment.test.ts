import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import test from "node:test";
import { createClient } from "redis";
import { createRedisRuntime } from "./redis.js";
import { createQueryCache } from "./query-cache.js";
import { createStateFanout } from "./state-fanout.js";

test("dedicated Redis template authenticates cache and fanout while denying anonymous and foreign key access", { skip: !process.env.MEWA_TEST_REDIS_SERVER, timeout: 15_000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), "mewa-redis-acl-"));
  const acl = join(folder, "users.acl"), environment = join(folder, "runtime.env");
  const probe = createServer(); await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address(); assert(address && typeof address !== "string");
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const namespace = "mewa:deployment-test:v1";
  const output = execFileSync("python3", ["deploy/configure-mewa-redis.py", "--acl-file", acl, "--env-file", environment, "--namespace", namespace, "--endpoint", `redis://127.0.0.1:${address.port}/0`], { encoding: "utf8" });
  const values = Object.fromEntries((await readFile(environment, "utf8")).trim().split("\n").map(line => line.split("=", 2)));
  const credentials = new URL(values.MEWA_REDIS_URL);
  assert.equal(output.includes(credentials.password), false);
  assert.equal((await stat(environment)).mode & 0o777, 0o600);
  assert.equal((await stat(acl)).mode & 0o777, 0o600);
  assert.ok((await readFile(acl, "utf8")).includes(`#${createHash("sha256").update(credentials.password).digest("hex")}`));
  assert.throws(() => execFileSync("python3", ["deploy/configure-mewa-redis.py", "--acl-file", acl, "--env-file", environment], { stdio: "ignore" }));
  const config = join(folder, "redis.conf");
  await writeFile(config, (await readFile(resolve("deploy/redis.conf"), "utf8")).replace("dir /tmp", `dir ${folder}`).replace("aclfile /etc/mewa/redis/users.acl", `aclfile ${acl}`));
  const child = spawn(process.env.MEWA_TEST_REDIS_SERVER!, [config, "--port", String(address.port)], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<void>(done => child.once("exit", () => done()));
  let ready = false;
  child.stdout.on("data", part => { if (String(part).includes("Ready to accept connections")) ready = true; });
  child.stderr.resume();
  const redis = createRedisRuntime({ namespace, url: values.MEWA_REDIS_URL, timeoutMs: 1_000 });
  const states: unknown[] = [];
  const fanout = createStateFanout({ redis, url: values.MEWA_REDIS_URL, timeoutMs: 1_000, onTransient: value => states.push(value), onRevision() {} });
  t.after(async () => {
    await fanout.close(); await redis.close(); child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 3_000); kill.unref();
    await exited; clearTimeout(kill); await rm(folder, { recursive: true, force: true });
  });
  const deadline = Date.now() + 5_000;
  while (!ready) { assert.equal(child.exitCode, null, "Redis template could not start"); assert.ok(Date.now() < deadline); await new Promise(done => setTimeout(done, 10)); }
  const cache = createQueryCache(redis); let loads = 0;
  const query = { scope: "owner:fixture", key: "first", load: async () => ({ revision: 1, value: ++loads }) };
  assert.equal((await cache.getOrLoad(query)).value, 1); assert.equal((await cache.getOrLoad(query)).value, 1);
  await fanout.start(); assert.equal(fanout.metrics().connected, true);
  assert.equal(await fanout.publishTransient({ epoch: "1", sequence: 1, state: { active: true } }), true);
  await fanout.refreshLatest(); assert.deepEqual(states, [{ active: true }]);
  assert.equal(await redis.run(client => client.set("another-service:secret", "rejected")), undefined);
  const anonymous = createClient({ url: `redis://127.0.0.1:${address.port}`, socket: { reconnectStrategy: false } });
  anonymous.on("error", () => {});
  try { await assert.rejects(async () => { await anonymous.connect(); await anonymous.ping(); }, /NOAUTH/); }
  finally { if (anonymous.isOpen) anonymous.destroy(); }
});
