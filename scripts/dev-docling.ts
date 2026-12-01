import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const python = resolve(root, "services/docling/.venv/bin/python");
const models = resolve(root, ".data/docling-models");
const key = process.env.MEWA_DOCLING_API_KEY;
const url = new URL(process.env.MEWA_DOCLING_URL || "http://127.0.0.1:8080");

if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
  || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
  throw new Error("dev:docling requires a loopback HTTP MEWA_DOCLING_URL");
}
if (!key || key.length < 24) throw new Error("MEWA_DOCLING_API_KEY must contain at least 24 characters");
if (!existsSync(python)) throw new Error("Install services/docling/.venv first; see docs/document-parser.md");
if (!existsSync(models)) throw new Error("Download .data/docling-models first; see docs/document-parser.md");

// The parser receives its own service key, without SMTP, model or Google credentials.
const env = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => value !== undefined
  && ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL"].includes(name))) as Record<string, string>;
Object.assign(env, {
  MEWA_DOCLING_API_KEY: key,
  DOCLING_ARTIFACTS_PATH: models,
  HF_HUB_OFFLINE: "1",
  HF_HUB_DISABLE_TELEMETRY: "1",
  DOCLING_TIMEOUT_SECONDS: "180",
});
const child = spawn(python, ["-m", "uvicorn", "app:app", "--host",
  url.hostname === "[::1]" ? "::1" : "127.0.0.1", "--port", url.port || "80", "--no-access-log"], {
  cwd: resolve(root, "services/docling"), env, stdio: "inherit",
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
child.on("error", () => { console.error("Could not start the local Docling Python process"); process.exitCode = 1; });
child.on("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
