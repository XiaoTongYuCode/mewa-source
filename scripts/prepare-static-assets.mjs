import { readdir, mkdir, readFile, writeFile, link, unlink, lstat, chmod } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

const [release, destination] = process.argv.slice(2);
if (!release || !destination) throw new Error("Usage: prepare-static-assets.mjs RELEASE_DIRECTORY STATIC_DIRECTORY");
const source = resolve(release, "dist/assets"), target = resolve(destination, "assets");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
let copied = 0, reused = 0;
async function copyDirectory(from, to) {
  await mkdir(to, { recursive: true, mode: 0o755 });
  if (!(await lstat(to)).isDirectory()) throw new Error("Static destination must be a real directory");
  // Publication often uses umask 077 for receipts/secrets. Public assets must
  // remain readable by the independent Caddy account under that same umask.
  await chmod(to, 0o755);
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(entry.name) || entry.isSymbolicLink()) throw new Error("Static assets must be regular build files");
    const input = join(from, entry.name), output = join(to, entry.name);
    if (entry.isDirectory()) { await copyDirectory(input, output); continue; }
    if (!entry.isFile()) throw new Error("Invalid static asset type");
    const bytes = await readFile(input), temporary = join(to, `.mewa-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o444 });
      await chmod(temporary, 0o444);
      try { await link(temporary, output); copied++; }
      catch (error) {
        if (error.code !== "EEXIST" || !(await lstat(output)).isFile() || digest(await readFile(output)) !== digest(bytes)) throw new Error("Existing hashed asset has different bytes; refusing to replace it");
        await chmod(output, 0o444);
        reused++;
      }
    } finally { await unlink(temporary).catch(() => {}); }
  }
}
const publicRoot = resolve(destination);
await mkdir(publicRoot, { recursive: true, mode: 0o755 });
if (!(await lstat(publicRoot)).isDirectory()) throw new Error("Static destination must be a real directory");
await chmod(publicRoot, 0o755);
await copyDirectory(source, target);
console.log(JSON.stringify({ prepared: true, copied, reused }));
