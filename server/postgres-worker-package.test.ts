import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFile, mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import { build } from "esbuild";

const run = promisify(execFile);
const url = process.env.MEWA_TEST_DATABASE_URL;
test("production PostgreSQL worker runs as compiled ESM with no TypeScript source or loader", { skip: !url, timeout: 15000 }, async t => {
  const admin = new Pool({ connectionString: url });
  const schema = `package_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(url!); scoped.searchParams.set("options", `-c search_path=${schema}`);
  const directory = await mkdtemp(join(tmpdir(), "mewa-packaged-worker-"));
  t.after(async () => { await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); await rm(directory, { recursive: true, force: true }); });
  await run(process.execPath, ["scripts/build-state-worker.mjs"], { cwd: process.cwd() });
  await mkdir(join(directory, "server"));
  await copyFile("server/postgres-state-worker.mjs", join(directory, "server/postgres-state-worker.mjs"));
  // This isolated package has no worker TS source and starts plain Node.js.
  await symlink(resolve("node_modules"), join(directory, "node_modules"), "dir");
  await build({ entryPoints: ["server/postgres-state-bridge.ts"], outfile: join(directory, "bridge.mjs"), bundle: true, platform: "node", target: "node24", format: "esm", external: ["pg", "ali-oss", "@alicloud/credentials"], logLevel: "silent" });
  const source = `import assert from 'node:assert/strict';
    import { createPostgresStateBridge } from './bridge.mjs';
    const database = { version: 1, revision: 1, principals: [], conversations: [], messages: [], friendsByActor: {}, requests: {} };
    let bridge = await createPostgresStateBridge(process.env.MEWA_TEST_DATABASE_URL);
    try {
      await bridge.acquire();
      assert.equal(bridge.load(), null);
      assert.equal(bridge.save(database,null),true);
      assert.deepEqual(bridge.load(),database);
      await bridge.release();
      assert.throws(() => bridge.save({...database,revision:2},1),/active coordinator lease/);
      await bridge.close();
      bridge = await createPostgresStateBridge(process.env.MEWA_TEST_DATABASE_URL);
      assert.deepEqual(bridge.load(),database);
    } finally { await bridge.close(); }
    console.log('compiled worker durable roundtrip and restart passed');`;
  const child = await run(process.execPath, ["--input-type=module", "--eval", source], {
    cwd: directory, env: { ...process.env, NODE_OPTIONS: "", NODE_ENV: "production", VERCEL: "1", MEWA_TEST_DATABASE_URL: scoped.href }, timeout: 10000,
  });
  assert.match(child.stdout, /compiled worker durable roundtrip and restart passed/);
  assert.equal(child.stderr, "");
});
