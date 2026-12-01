/** Disposable local integration fixture. Build first; no credentials or live data. */
import express from "express";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createMewaServer } from "../server/app.js";

for (const key of Object.keys(process.env)) if (/^(SMTP_|MEWA_)/.test(key)) delete process.env[key];
process.env.NODE_ENV = "test";
const directory = mkdtempSync(join(tmpdir(), "mewa-details-qa-"));
const provider = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const input = JSON.parse(Buffer.concat(chunks).toString());
    const system = input.messages.find((m: { role: string }) => m.role === "system")?.content ?? "";
    const user = input.messages.filter((m: { role: string }) => m.role === "user").at(-1)?.content ?? "";
    const tool = input.messages.findLast((m: { role: string }) => m.role === "tool");
    const tools = input.tools?.map((t: { function: { name: string } }) => t.function.name) ?? [];
    let name = "", args = {};
    if (!tool && user.includes("记住") && tools.includes("update_memory")) {
      name = "update_memory";
      args = { content: "我喜欢先看结论，再看详细步骤。", revision: Number(system.match(/记忆版本：(\d+)/)?.[1] ?? 1) };
    } else if (!tool && user.includes("提醒") && !user.includes("执行我已确认") && tools.includes("create_schedule")) {
      name = "create_schedule";
      args = { title: "起身活动", prompt: "提醒我起身活动，放松肩颈。", schedule: { kind: "once", runAt: new Date(Date.now() + 90_000).toISOString(), timezone: "Asia/Shanghai" } };
    } else if (!tool && user.includes("眨眼") && tools.includes("display_expression")) {
      name = "display_expression"; args = { state: "wink" };
    }
    await new Promise(done => setTimeout(done, Number(process.env.QA_REPLY_DELAY_MS) || 500));
    const content = tool ? (JSON.parse(tool.content).proposed ? "已提出提醒安排，请在伙伴详情的审批页确认。" : "已记录，我们继续聊。") : user.includes("执行我已确认") ? "该起身活动一下了，放松肩颈，喝口水。" : "你好，我在这里。";
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ finish_reason: name ? "tool_calls" : "stop", message: name ? { role: "assistant", content: null, tool_calls: [{ id: `qa-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] } : { role: "assistant", content } }] }));
  } catch { res.writeHead(400).end(); }
});
const server = createMewaServer({ dataFile: join(directory, "db.json"), auth: false, provider: { baseUrl: "http://127.0.0.1:4181/v1", apiKey: "local-fixture", model: "local-fixture" } });
server.app.use(express.static(resolve("dist"), { index: false }));
server.app.get("/{*path}", (_req, res) => res.sendFile("index.html", { root: resolve("dist") }));
await new Promise<void>(done => provider.listen(4181, "127.0.0.1", done));
await new Promise<void>(done => server.httpServer.listen(4180, "127.0.0.1", done));
console.log("Disposable QA: http://127.0.0.1:4180/ — say 记住 / 提醒 / 眨眼 to exercise actual tools against a local stub.");
console.log(`Fixture data: ${directory}`);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await server.close();
  provider.closeAllConnections();
  await new Promise<void>(done => provider.close(() => done()));
  rmSync(directory, { recursive: true, force: true });
  process.exit(0);
}
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
