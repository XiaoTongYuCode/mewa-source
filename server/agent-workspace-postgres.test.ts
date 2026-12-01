import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { Pool } from "pg";
import { createAsyncMewaServerWithPostgres } from "./async-postgres-app.js";

const url = process.env.MEWA_TEST_DATABASE_URL;
const tool = (name: string, args: unknown, id = `${name}-fixture`) => ({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
const answer = (content: string) => ({ choices: [{ finish_reason: "stop", message: { content } }] });
type GatewayRequest = { tools: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: string; tool_call_id?: string }> };

async function fixture(t: TestContext, respond?: (body: GatewayRequest) => unknown) {
  const admin = new Pool({ connectionString: url });
  const schema = `workspace_async_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const observer = new Pool({ connectionString: connection.href, statement_timeout: 1_000 });
  let requests = 0;
  const failures: string[] = [];
  const gateway = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const part of req) raw += part;
      requests++;
      // If the application holds its mutation lease while awaiting this HTTP
      // response, this independent transaction times out and fails the test.
      const client = await observer.connect();
      try {
        await client.query("SELECT pg_advisory_lock(hashtext(current_schema()),hashtext('mewa-application-state'))");
        await client.query("SELECT pg_advisory_unlock(hashtext(current_schema()),hashtext('mewa-application-state'))");
      } finally { client.release(); }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(respond ? respond(JSON.parse(raw)) : answer("Requested task completed.")));
    } catch (error) { failures.push(error instanceof Error ? error.message : "gateway failure"); res.statusCode = 500; res.end("{}"); }
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const providerAddress = gateway.address(); assert(providerAddress && typeof providerAddress !== "string");
  let server: Awaited<ReturnType<typeof createAsyncMewaServerWithPostgres>> | undefined;
  let base = "";
  t.after(async () => {
    server?.httpServer.closeAllConnections();
    await server?.close(); gateway.closeAllConnections(); await new Promise<void>(resolve => gateway.close(() => resolve()));
    await observer.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  });
  const start = async () => {
    server = await createAsyncMewaServerWithPostgres({ connectionString: connection.href, auth: false,
      provider: respond ? { baseUrl: `http://127.0.0.1:${providerAddress.port}/v1`, apiKey: "isolated-fixture", model: "workspace-commands-fixture" } : {},
    });
    await new Promise<void>(resolve => server!.httpServer.listen(0, "127.0.0.1", resolve));
    const address = server.httpServer.address(); assert(address && typeof address !== "string"); base = `http://127.0.0.1:${address.port}/api`;
  };
  await start();
  const api = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(base + path, { method, signal: AbortSignal.timeout(8_000), headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() };
  };
  return { api, server: () => server!, requests: () => requests, failures,
    restart: async () => { await server!.close(); server = undefined; await start(); },
  };
}

test("async PostgreSQL workspace mutations and scheduler claims survive restart", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const first = await f.api("/agents/corn/workspace"); assert.equal(first.status, 200);
  const saved = await f.api("/agents/corn/identity", { revision: first.data.identity.revision, memory: "Durable async workspace preference" }, "PATCH");
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const schedule = await f.api("/agents/corn/schedules", { title: "Async reminder", prompt: "Check source documents.", schedule: { kind: "interval", minutes: 5, timezone: "Asia/Shanghai" } });
  assert.equal(schedule.status, 201, JSON.stringify(schedule.data));
  await f.restart();
  const restored = await f.api("/agents/corn/workspace");
  assert.equal(restored.data.identity.memory, "Durable async workspace preference");
  assert.equal(restored.data.schedules.length, 1);
  const item = restored.data.schedules[0];
  assert.equal((await f.api(`/agents/corn/schedules/${item.id}/run`, { revision: item.revision })).status, 202);
  assert.ok((await f.api("/agents/corn/work?actorId=me")).data.items.some((work: { scheduleId: string }) => work.scheduleId === item.id));
});

test("async PostgreSQL provider file tool and reply completion hold no lease across HTTP", { skip: !url, timeout: 20_000 }, async t => {
  const f = await fixture(t, body => body.messages.some(message => message.role === "tool")
    ? answer("第一课代码已经保存，可以运行它开始练习。")
    : tool("write_file", { name: "lesson.py", content: "print(3)\n", revision: 0 }));
  const sent = await f.api("/messages", { actorId: "me", conversationId: "direct-corn", text: "给我第一课 Python 练习代码，保存为 lesson.py", requestId: randomUUID() });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  await f.server().runBackground(Date.now() + 10_000);
  const workspace = await f.api("/agents/corn/workspace");
  assert.equal(workspace.status, 200, JSON.stringify(workspace.data));
  assert.ok(workspace.data.files.some((file: { name: string }) => file.name === "lesson.py"), `gateway calls=${f.requests()}, failures=${f.failures.join(",")}`);
  assert.ok(f.server().snapshot("me").messages.some(message => message.replyToId === sent.data.id && message.text.includes("代码已经保存")));
  assert.deepEqual(f.failures, []);
});

test("async PostgreSQL idea refresh persists reviewed choices through command boundaries", { skip: !url, timeout: 20_000 }, async t => {
  let sourceId = "";
  const f = await fixture(t, body => {
    if (body.tools.some(item => item.function.name === "submit_idea_review")) return tool("submit_idea_review", { verdict: "idea", reason: "有真实聊天依据，留作可选下一步", message: "", sourceUrls: [] });
    if (!body.messages[0].content.includes("安静整理主人的点子页")) return tool("finish_without_reply", { reason: "本次没有其他需要继续的工作" });
    const results = body.messages.filter(message => message.role === "tool");
    if (!results.length) {
      const history = JSON.parse(body.messages[1].content).history as Array<{ role: string; id: string }>;
      sourceId = history.find(message => message.role === "owner")!.id;
      return tool("list_ideas", {});
    }
    if (results.length === 1) return tool("save_idea", { topicKey: "async-choice", title: "把聊过的安排整理成可选清单", summary: "整理已有私聊里的下一步", reason: "已有私聊依据", nextStep: "按我的聊天整理清单", evidence: "本人私聊消息", category: "life", sourceMessageIds: [sourceId], assessment: { relevance: 3, value: 2, novelty: 2, confidence: 3, timing: 1 }, notify: false });
    return tool("finish_without_reply", { reason: "已保存可选建议" });
  });
  const refreshed = await f.api("/agents/corn/ideas/refresh", { actorId: "me", requestId: randomUUID() });
  assert.equal(refreshed.status, 202, JSON.stringify(refreshed.data));
  await f.server().runBackground(Date.now() + 10_000);
  const ideas = await f.api("/agents/corn/ideas?actorId=me");
  assert.equal(ideas.status, 200);
  assert.equal(ideas.data.items.length, 1, `gateway calls=${f.requests()}, failures=${f.failures.join(",")}`);
  assert.equal((await f.api("/agents/corn/ideas?actorId=xia")).status, 403);
  assert.deepEqual(f.failures, []);
});
