/**
 * Disposable browser QA only. Run after `npm run build`:
 *   node --import tsx scripts/qa-owned-agents.ts
 * Both services bind to loopback. No production mail, credentials, or data are used.
 */
import express from "express";
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMewaServer } from "../server/app.js";

// Even if launched from an environment that previously loaded .env, this QA
// process must never inherit live mail, provider, data, or proxy configuration.
for (const key of Object.keys(process.env)) {
  if (/^(?:SMTP_|MEWA_)/.test(key)) delete process.env[key];
}
process.env.NODE_ENV = "test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "dist");
if (!existsSync(join(distDir, "index.html"))) {
  throw new Error("Build the local app with npm run build before starting this QA launcher.");
}

const directory = mkdtempSync(join(tmpdir(), "mewa-owned-agents-qa-"));
const mailboxPath = join(directory, "mailbox.json");
const mailbox: Record<string, { code: string; sentAt: string }> = {};
writeFileSync(mailboxPath, "{}\n", { mode: 0o600 });
const replyTimers = new Set<ReturnType<typeof setTimeout>>();

const provider = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1_000_000) { res.writeHead(413).end(); return; }
      chunks.push(Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: { role: string; content: string }[];
      tools?: unknown[];
    };
    const system = body.messages?.find(message => message.role === "system")?.content ?? "";
    const name = system.match(/你是 AI 伙伴「([^」]+)」/)?.[1] ?? "伙伴";
    const latest = body.messages?.filter(message => message.role === "user").at(-1)?.content ?? "";
    const expressionRequested = latest.includes("[qa:expression]") && !body.messages?.some(message => message.role === "tool");
    const timer = setTimeout(() => {
      replyTimers.delete(timer);
      if (res.destroyed) return;
      if (latest.includes("[qa:fail]")) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Deliberate local QA provider failure" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      if (expressionRequested) {
        res.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: {
          role: "assistant", content: null,
          tool_calls: [{ id: "qa-expression-once", type: "function", function: {
            name: "display_expression", arguments: JSON.stringify({ state: "burst" }),
          } }],
        } }] }));
        return;
      }
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: {
        role: "assistant",
        content: `[${name}] [${name}] 你好，我在这里。我们一起聊聊你的新想法吧。`,
      } }] }));
    }, 8_000);
    replyTimers.add(timer);
    res.on("close", () => { clearTimeout(timer); replyTimers.delete(timer); });
  } catch {
    if (!res.headersSent) res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Invalid local QA request" }));
  }
});

const server = createMewaServer({
  dataFile: join(directory, "db.json"),
  provider: {
    baseUrl: "http://127.0.0.1:4181/v1",
    apiKey: "local-qa-stub-only",
    model: "local-qa-delayed-reply",
    timeoutMs: 30_000,
  },
  auth: {
    cookieName: "mewa_qa_session",
    secret: randomBytes(48).toString("hex"),
    sendCode: async (email, code) => {
      if (!/^[^@\s]+@example\.test$/.test(email)) throw new Error("QA_TEST_MAILBOX_ONLY");
      mailbox[email] = { code, sentAt: new Date().toISOString() };
      writeFileSync(`${mailboxPath}.tmp`, `${JSON.stringify(mailbox, null, 2)}\n`, { mode: 0o600 });
      renameSync(`${mailboxPath}.tmp`, mailboxPath);
    },
  },
});
server.app.use(express.static(distDir, { index: false }));
server.app.get("/{*path}", (_req, res) => res.sendFile(join(distDir, "index.html")));

let stopping = false;
async function stop(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  for (const timer of replyTimers) clearTimeout(timer);
  replyTimers.clear();
  provider.closeAllConnections();
  const results = await Promise.allSettled([
    server.close(),
    new Promise<void>((done, reject) => provider.listening
      ? provider.close(error => error ? reject(error) : done())
      : done()),
  ]);
  rmSync(directory, { recursive: true, force: true });
  if (results.some(result => result.status === "rejected")) exitCode = 1;
  process.exit(exitCode);
}
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
const listen = (listener: Server, port: number) => new Promise<void>((done, reject) => {
  listener.once("error", reject);
  listener.listen(port, "127.0.0.1", () => { listener.off("error", reject); done(); });
});
try {
  await listen(provider, 4181);
  await listen(server.httpServer, 4180);
  console.log(`Local QA app: http://127.0.0.1:4180/`);
  console.log(`Test mailbox JSON (example.test addresses only): ${mailboxPath}`);
  console.log("Replies take 8 seconds; send [qa:fail] for errors or [qa:expression] for a one-shot tool expression, then return to thinking.");
} catch (cause) {
  console.error(cause instanceof Error ? cause.message : "Local QA startup failed");
  await stop(1);
}
