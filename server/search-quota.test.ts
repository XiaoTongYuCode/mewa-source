import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

test("independent workers atomically share the persistent monthly search budget", async t => {
  const directory = mkdtempSync(join(tmpdir(), "mewa-quota-processes-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const module = pathToFileURL(join(import.meta.dirname, "search-quota.ts")).href;
  const source = `import { reserveSearchRequest } from ${JSON.stringify(module)}; try { reserveSearchRequest(process.argv[1], 2, new Date('2026-10-12T00:00:00Z')); process.stdout.write('reserved'); } catch (error) { process.stdout.write(error.code || 'unexpected'); }`;
  const workers = Array.from({ length: 6 }, () => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source, directory], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(output) : reject(new Error(`quota worker exited ${code}`)));
  }));
  const results = await Promise.all(workers);
  assert.equal(results.filter(result => result === "reserved").length, 2);
  assert.equal(results.filter(result => result === "SEARCH_QUOTA_EXHAUSTED").length, 4);
  assert.equal(readdirSync(join(directory, "2026-10")).length, 2);
});
