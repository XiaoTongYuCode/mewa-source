import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, stat, chmod, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execute = promisify(execFile), script = fileURLToPath(new URL("./prepare-static-assets.mjs", import.meta.url));
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "mewa-static-publish-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const release = join(directory, "release"), destination = join(directory, "static");
  await mkdir(join(release, "dist/assets"), { recursive: true });
  await writeFile(join(release, "dist/assets/app-hash.js"), "console.log('release')");
  const publish = () => execute(process.execPath, ["--input-type=module", "-e",
    "process.umask(0o077); const script=process.argv[1]; await import('node:url').then(({pathToFileURL})=>import(pathToFileURL(script).href));",
    script, release, destination]);
  return { directory, release, destination, publish };
}

test("static publication stays readable by Caddy under a private operator umask", async t => {
  const { destination, publish } = await fixture(t), asset = join(destination, "assets/app-hash.js");
  assert.deepEqual(JSON.parse((await publish()).stdout), { prepared: true, copied: 1, reused: 0 });
  assert.equal((await stat(destination)).mode & 0o777, 0o755);
  assert.equal((await stat(join(destination, "assets"))).mode & 0o777, 0o755);
  assert.equal((await stat(asset)).mode & 0o777, 0o444);
  await chmod(asset, 0o400);
  assert.deepEqual(JSON.parse((await publish()).stdout), { prepared: true, copied: 0, reused: 1 });
  assert.equal((await stat(asset)).mode & 0o777, 0o444);
});

test("static publication refuses conflicting hash bytes and symlink destinations", async t => {
  const { directory, release, destination, publish } = await fixture(t);
  await publish();
  await writeFile(join(release, "dist/assets/app-hash.js"), "conflicting bytes");
  await assert.rejects(publish(), /different bytes/);
  assert.equal(await readFile(join(destination, "assets/app-hash.js"), "utf8"), "console.log('release')");
  await rm(destination, { recursive: true });
  const external = join(directory, "external"); await mkdir(external);
  await symlink(external, destination);
  await assert.rejects(publish(), /real directory/);
});
