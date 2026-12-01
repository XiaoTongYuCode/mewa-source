import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Pool } from "pg";
import { createAgentPlatform } from "./agent-platform.js";
import { createMewaServerWithPostgres } from "./postgres-app.js";
import { createManagedRunner } from "./managed-runner.js";
import { browserDefinitions } from "./browser-tools.js";
import { BROWSER_TASK_TOOL } from "./browser-task.js";

const databaseUrl = process.env.MEWA_TEST_DATABASE_URL;
for (const asynchronous of [false, true]) for (const kind of ["direct", "group"] as const) test(`authenticated ${kind} chat (${asynchronous ? "async" : "legacy"}) runs one browser task then delivers evidence to its source without continuation tools`, { skip: !databaseUrl, timeout: 30_000 }, async t => {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = `browser_flow_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(databaseUrl!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const browserCalls: string[] = []; let completionReviews = 0, submissions = 0;
  const sessionId = randomUUID(); let taskTurns = 0, taskConnections = 0, taskClosed = false;
  const gatewayFailures: string[] = [];
  const gateway = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const wakeMessage = body.messages.find((message: any) => message.role === "user" && typeof message.content === "string" && message.content.startsWith("唤醒事件数据"));
      const last = body.messages.at(-1);
      const taskMessage = body.messages.find((message: any) => message.role === "user" && typeof message.content === "string" && message.content.startsWith("后台任务交接"));
      let call: { name: string; arguments: string } | undefined, content = "任务已登记，完成后反馈结果。";
      if (taskMessage) {
        assert(!taskClosed);
        if (taskTurns++ === 0) {
          const handoff = JSON.parse(taskMessage.content.slice(taskMessage.content.indexOf("{")));
          call = { name: "read_tool_result", arguments: JSON.stringify({ resultId: handoff.initialResultRef.id, limit: 6000 }) };
        } else if (taskTurns === 2) {
          assert(JSON.stringify(last).includes("FULL_BROWSER_EVIDENCE_"), `Missing browser evidence: ${JSON.stringify(last).slice(0, 1_000)}`);
          call = { name: "browser_fill", arguments: JSON.stringify({ sessionId, ref: "r-real", value: "Example" }) };
        } else content = "网页已读取并填写。";
      } else if (last.role !== "tool") {
        if (!wakeMessage) call = { name: "browser_task", arguments: JSON.stringify(submissions++ === 0 ? { instruction: "缺少网址" } : { url: "https://example.com/", instruction: "读取网页并填写 Example。" }) };
        else {
          completionReviews++;
          assert(taskClosed, "the page must close before completion delivery");
          const names = body.tools.map((tool: any) => tool.function.name);
          assert(!names.some((name: string) => name.startsWith("browser_"))); assert(!names.includes("google_mail_prepare"));
          const event = JSON.parse(wakeMessage.content.slice(wakeMessage.content.indexOf("{")));
          const result = JSON.parse(event.data.taskResult);
          assert(result.resultRef?.id, "a browser task must retain a complete, owner-scoped artifact");
          call = { name: "read_tool_result", arguments: JSON.stringify({ resultId: result.resultRef.id, limit: 6000 }) };
        }
      } else if (!wakeMessage && JSON.parse(last.content).code === "INVALID_ARGUMENTS") {
        assert.match(JSON.parse(last.content).error, /url.*instruction/);
        call = { name: "browser_task", arguments: JSON.stringify({ url: "https://example.com/", instruction: "读取网页并填写 Example。" }) };
      } else if (wakeMessage) {
        const page = JSON.parse(last.content);
        if (page.toolName === "browser_task") {
          const receipt = JSON.parse(page.content);
          const reference = receipt.result.evidence.find((item: any) => item.tool === "browser_open").resultRef;
          assert(reference?.id, "the task receipt must retain an independently readable page reference");
          call = { name: "read_tool_result", arguments: JSON.stringify({ resultId: reference.id, contentVersion: reference.contentVersion, limit: 6000 }) };
        } else {
          assert(JSON.stringify(last).includes("FULL_BROWSER_EVIDENCE_"), `completion must read the durable evidence body: ${JSON.stringify(last).slice(0, 1_000)}`);
          content = "网页已读取，浏览器已关闭。";
        }
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: call ? "tool_calls" : "stop", message: call ? { content: null, tool_calls: [{ id: `call-${randomUUID()}`, type: "function", function: call }] } : { content } }] }));
    } catch (error) {
      gatewayFailures.push(error instanceof Error ? error.message : "Gateway assertion failed");
      res.statusCode = 500; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ error: "Fixture gateway assertion failed" }));
    }
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const gatewayAddress = gateway.address(); assert(gatewayAddress && typeof gatewayAddress !== "string");
  const provider = { baseUrl: `http://127.0.0.1:${gatewayAddress.port}/v1`, apiKey: "fixture", model: "fixture", timeoutMs: 2_000 };
  const env = { MEWA_DATABASE_URL: connection.href, MEWA_CREDENTIAL_KEY: randomBytes(32).toString("base64"), MEWA_TASK_QUEUE_SCHEMA: `${schema}_jobs`, MEWA_MANAGED_STATE: "true", MEWA_SERVERLESS: "true", MEWA_BROWSER_PROVIDER: "browserbase", MEWA_BROWSER_ENABLED: "true" };
  const platform = (await createAgentPlatform({ env, provider, browserFactory: () => ({
    initialize: async () => {}, capabilities: async () => [], register() {}, close: async () => {},
    definitions: readOnly => readOnly ? [] : [BROWSER_TASK_TOOL],
    async execute() { throw new Error("Low-level browser tools must stay inside one task"); },
    async runTask(scope, work) {
      taskConnections++;
      try { return { ...await work({ definitions: browserDefinitions, signal: scope.signal!, async execute(name) {
        browserCalls.push(name);
        return name === "browser_open" ? { sessionId, text: "FULL_BROWSER_EVIDENCE_".repeat(1000), elements: [{ ref: "r-real", tag: "input", name: "Example" }] } : { sessionId, text: "Filled" };
      } }), sessionId, closed: true, resumable: false }; }
      finally { taskClosed = true; }
    },
  }) }))!;
  let code = "";
  const server = await createMewaServerWithPostgres({ asynchronous, connectionString: connection.href, provider, platform, auth: { secret: "browser-flow-test-secret-long-enough", sendCode: async (_email, value) => { code = value; } } });
  server.attachBackgroundRunner({ waitUntil(work) { void work.catch(() => {}); }, run: createManagedRunner(server, platform) });
  await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address(); assert(address && typeof address !== "string");
  t.after(async () => {
    server.httpServer.closeAllConnections(); await server.close(); gateway.closeAllConnections(); await new Promise<void>(resolve => gateway.close(() => resolve()));
    await admin.query(`DROP SCHEMA ${schema}_jobs CASCADE`); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  });
  const api = async (path: string, body?: unknown, cookie = "") => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api${path}`, { method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(8_000), headers: { "content-type": "application/json", Cookie: cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, headers: response.headers, data: await response.json() };
  };
  const challenge = await api("/auth/code", { email: "browser-flow@example.test" });
  const verified = await api("/auth/verify", { challengeId: challenge.data.challengeId, code });
  const cookie = verified.headers.get("set-cookie")!.split(";")[0];
  assert.equal((await api("/auth/onboard", { name: "Alice", avatar: "/avatars/onboard-1.svg", agent: { name: "Browser", avatar: "/avatars/corn.png" } }, cookie)).status, 200);
  const bootstrap = (await api("/bootstrap", undefined, cookie)).data;
  await platform.billing.grant(bootstrap.viewerId ?? bootstrap.principals.find((person: any) => person.kind === "human").id, "plus", new Date(Date.now() + 86400000).toISOString(), "browser continuation fixture");
  const agent = bootstrap.principals.find((person: any) => person.kind === "agent");
  const chat = kind === "direct" ? bootstrap.conversations.find((chat: any) => chat.kind === "direct")
    : (await api("/conversations", { kind: "group", name: "Browser source group", memberIds: [agent.id] }, cookie)).data;
  assert(chat.id);
  const source = await api("/messages", { conversationId: chat.id, requestId: "browser-flow", text: `${kind === "group" ? `@${agent.name} ` : ""}请打开网页，读完后关闭浏览器。` }, cookie);
  assert.equal(source.status, 201);
  await server.runBackground(Date.now() + 60_000);
  assert.deepEqual(gatewayFailures, []);
  // A request may enqueue behind a maintenance pass already in progress.
  await server.runBackground(Date.now() + 60_000);
  assert.deepEqual(gatewayFailures, []);
  assert.deepEqual(browserCalls, ["browser_open", "browser_fill"], JSON.stringify({ taskTurns, completionReviews, gatewayFailures }));
  assert.equal(completionReviews, 1); assert.equal(taskConnections, 1);
  assert.equal((await platform.pool.query("SELECT count(*)::int n FROM mewa_browser_operations")).rows[0].n, 1);
  const ownerId = bootstrap.viewerId ?? bootstrap.principals.find((person: any) => person.kind === "human").id;
  const snapshot = server.snapshot(ownerId);
  const delivery = snapshot.messages.filter(message => message.text === "网页已读取，浏览器已关闭。");
  assert.equal(delivery.length, 1); assert.equal(delivery[0].conversationId, chat.id); assert.equal(delivery[0].replyToId, source.data.id);
  const evidence = (await platform.pool.query("SELECT payload FROM mewa_state_entries WHERE collection='agentResultArtifacts'")).rows;
  if (asynchronous) {
    assert(evidence.every(row => row.payload.text === undefined && row.payload.body?.storage === "postgres"), "shared state retains only body references");
    const bodies = (await platform.pool.query(`SELECT b.text FROM mewa_tool_result_bodies b
      JOIN mewa_state_entries e ON e.collection='agentResultArtifacts' AND e.payload->>'id'=b.id AND e.payload->>'contentVersion'=b.content_version
      WHERE b.owner_id=$1 AND b.agent_id=$2 AND b.conversation_id=$3`, [ownerId, agent.id, chat.id])).rows;
    assert(bodies.some(row => row.text.includes("FULL_BROWSER_EVIDENCE_".repeat(500))), "the full body must survive context preview truncation");
  } else {
    assert(evidence.some(row => JSON.stringify(row.payload).includes("FULL_BROWSER_EVIDENCE_".repeat(500))), "the full result must survive context preview truncation");
  }
  await platform.pool.query("UPDATE mewa_browser_operations SET delivered=false");
  await server.runBackground(Date.now() + 5000);
  assert.deepEqual(gatewayFailures, []);
  assert.deepEqual(browserCalls, ["browser_open", "browser_fill"]); assert.equal(completionReviews, 1, "delivery retry must not repeat a model continuation or browser side effect");
});
