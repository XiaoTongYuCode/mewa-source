import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Pool } from "pg";
import express from "express";
import { createMewaServer } from "./app.js";
import { createAgentPlatform } from "./agent-platform.js";
import { HttpError } from "./http-error.js";
import type { TaskSnapshot } from "./agent-task-queue.js";
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const url = process.env.MEWA_TEST_DATABASE_URL;
test("platform shutdown aborts commerce and closes physical resources before waiting for maintenance", { skip: !url, timeout: 15_000 }, async t => {
  const admin = new Pool({ connectionString: url });
  const schema = `shutdown_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const env = { MEWA_DATABASE_URL: connection.href, MEWA_CREDENTIAL_KEY: randomBytes(32).toString("base64"), MEWA_TASK_QUEUE_SCHEMA: `${schema}_jobs`, MEWA_MANAGED_STATE: "true" };
  const browserClosed = deferred<void>(), maintenanceDone = deferred<void>();
  let maintenanceSignal: AbortSignal | undefined, calls = 0;
  const platform = (await createAgentPlatform({ env, browserFactory: () => ({
    initialize: async () => {}, definitions: () => [], capabilities: async () => [],
    execute: async () => ({}), register: () => {}, close: async () => { browserClosed.resolve(); },
  }) }))!;
  t.after(async () => { maintenanceDone.resolve(); await platform.close(); await admin.query(`DROP SCHEMA IF EXISTS ${schema}_jobs CASCADE`); await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); });
  platform.billing.commerce.enabled = true;
  platform.billing.commerce.maintenance = async options => { calls++; maintenanceSignal = options?.signal; await maintenanceDone.promise; };
  await platform.startWorkers();
  assert.equal(calls, 0, "managed worker boot cannot run commerce before leadership is acquired");
  await platform.runPending(Date.now() + 1_000, false);
  assert.equal(calls, 1);
  assert.equal(maintenanceSignal?.aborted, false);
  const closing = platform.close();
  assert.equal(maintenanceSignal?.aborted, true);
  await browserClosed.promise;
  assert.equal(platform.close(), closing, "concurrent close calls must wait for the same complete cleanup");
  await platform.startWorkers();
  assert.equal(calls, 1, "stopping platform cannot start another maintenance job");
  maintenanceDone.resolve();
  await closing;
});

test("authenticated app to persisted queue to model to chat delivery, restart deduplication", { skip: !url, timeout: 30000 }, async t => {
  const admin = new Pool({ connectionString: url });
  const schema = `platform_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const env = { MEWA_DATABASE_URL: connection.href, MEWA_CREDENTIAL_KEY: randomBytes(32).toString("base64"), MEWA_TASK_QUEUE_SCHEMA: `${schema}_jobs` };
  let calls = 0, workerCalls = 0, completionReviews = 0;
  const gateway = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw); calls++;
    if (request.messages.some((message: any) => message.role === "system" && String(message.content).includes("独立执行一项权限受限的后台任务"))) workerCalls++;
    if (request.messages.some((message: any) => message.role === "user" && typeof message.content === "string" && message.content.startsWith("唤醒事件数据") && message.content.includes('"kind":"task_completed"'))) completionReviews++;
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "后台真实链路完成" } }] }));
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const gatewayAddress = gateway.address(); assert(gatewayAddress && typeof gatewayAddress !== "string");
  const provider = { baseUrl: `http://127.0.0.1:${gatewayAddress.port}/v1`, apiKey: "test-only", model: "fixture" };
  const folder = mkdtempSync(join(tmpdir(), "mewa-platform-app-"));
  const dataFile = join(folder, "db.json");
  let code = "";
  const auth = { secret: "test-only-very-long-stable-auth-secret", sendCode: async (_email: string, value: string) => { code = value; } };
  let platform = (await createAgentPlatform({ env, provider }))!;
  let app = createMewaServer({ dataFile, provider, auth, platform });
  let base = "";
  async function listen() { await new Promise<void>(resolve => app.httpServer.listen(0, "127.0.0.1", resolve)); const address = app.httpServer.address(); assert(address && typeof address !== "string"); base = `http://127.0.0.1:${address.port}`; }
  await listen();
  t.after(async () => {
    await app.close(); gateway.closeAllConnections(); await new Promise<void>(resolve => gateway.close(() => resolve()));
    await admin.query(`DROP SCHEMA ${schema}_jobs CASCADE`); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); rmSync(folder, { recursive: true, force: true });
  });
  async function api(path: string, body?: unknown, cookie = "", origin?: string) {
    const response = await fetch(`${base}/api${path}`, { method: body === undefined ? "GET" : "POST", headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), Cookie: cookie, ...(origin ? { Origin: origin } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, headers: response.headers, data: await response.json() };
  }
  async function login(email: string, name: string) {
    const challenge = await api("/auth/code", { email });
    const verify = await api("/auth/verify", { challengeId: challenge.data.challengeId, code });
    const cookie = verify.headers.get("set-cookie")!.split(";")[0];
    assert.equal((await api("/auth/onboard", { name, avatar: "/avatars/onboard-1.svg", agent: { name: "Test", avatar: "/avatars/corn.png" } }, cookie)).status, 200);
    const bootstrap = (await api("/bootstrap", undefined, cookie)).data;
    await platform.billing.grant(bootstrap.principals.find((p: any) => p.kind === "human").id, "pro", new Date(Date.now() + 86400000).toISOString(), "integration fixture");
    return { cookie, agent: bootstrap.principals.find((p: any) => p.kind === "agent"), owner: bootstrap.principals.find((p: any) => p.kind === "human") };
  }
  assert.equal((await api("/agent-platform/status")).status, 401);
  const alice = await login("platform-alice@example.test", "Alice");
  const bob = await login("platform-bob@example.test", "Bob");
  const route = `/agents/${alice.agent.id}/tasks`;
  assert.equal((await api(route, undefined, bob.cookie)).status, 403);
  assert.equal((await api(route, { instruction: "run" }, alice.cookie, "https://foreign.example")).status, 403);
  const request = { instruction: "执行一个后台任务", requestId: randomUUID() };
  const created = await api(route, request, alice.cookie); assert.equal(created.status, 202);
  const id = created.data.task.id;
  assert.equal((await api(route, request, alice.cookie)).data.task.id, id);
  const statusRoute = `/agents/${alice.agent.id}/status`;
  assert.equal((await api(statusRoute, undefined, bob.cookie)).status, 403);
  const queuedPresence = await api(statusRoute, undefined, alice.cookie);
  assert.equal(queuedPresence.status, 200);
  assert.equal(queuedPresence.data.activities.find((item: any) => item.id === id)?.phase, "queued");
  await platform.startWorkers();
  for (let i = 0; i < 100; i++) { if (app.snapshot(alice.owner.id).messages.some(m => m.id === `background-${id}`)) break; await new Promise(resolve => setTimeout(resolve, 100)); }
  assert.equal(app.snapshot(alice.owner.id).messages.filter(m => m.id === `background-${id}`).length, 1);
  assert(!app.snapshot(bob.owner.id).messages.some(m => m.id === `background-${id}`));
  const task = (await api(`${route}/${id}`, undefined, alice.cookie)).data.task;
  assert.equal(task.status, "completed"); assert(task.reserved_tokens > 4096); assert.equal(calls, 2);
  assert.equal(workerCalls, 1); assert.equal(completionReviews, 1);
  assert.equal((await api(statusRoute, undefined, alice.cookie)).data.activities.find((item: any) => item.id === id)?.phase, "completed");
  // Simulate a crash between committed chat output and its PostgreSQL acknowledgement.
  await platform.pool.query("UPDATE mewa_agent_tasks SET delivered=false WHERE id=$1", [id]);
  await app.close(); platform = (await createAgentPlatform({ env, provider }))!; app = createMewaServer({ dataFile, provider, auth, platform }); await listen(); await platform.startWorkers();
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(app.snapshot(alice.owner.id).messages.filter(m => m.id === `background-${id}`).length, 1); assert.equal(calls, 2);
  assert.equal((await api(statusRoute, undefined, alice.cookie)).data.activities.find((item: any) => item.id === id)?.phase, "completed", "independent persisted progress survives coordinator restart");
});

test("platform task result pages and full downloads enforce owner scope and versions while metadata stays a preview", { skip: !url, timeout: 20_000 }, async t => {
  const admin = new Pool({ connectionString: url });
  const schema = `result_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const env = { MEWA_DATABASE_URL: connection.href, MEWA_CREDENTIAL_KEY: randomBytes(32).toString("base64"), MEWA_TASK_QUEUE_SCHEMA: `${schema}_jobs`, MEWA_AGENT_EMBEDDED_WORKER: "false" };
  let modelCalls = 0;
  const gateway = createServer((req, res) => { modelCalls++; req.resume(); res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "This result must never be regenerated." } }] })); });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const gatewayAddress = gateway.address(); assert(gatewayAddress && typeof gatewayAddress !== "string");
  const platform = (await createAgentPlatform({ env, provider: { baseUrl: `http://127.0.0.1:${gatewayAddress.port}/v1`, apiKey: "fixture", model: "fixture" } }))!;
  const app = express(); app.use(express.json());
  const ownerId = "result-owner", agentId = "result-agent";
  const callbacks: { instruction?: string; workId?: string }[] = [];
  platform.attach({
    snapshot(scope, task) {
      callbacks.push(task ?? {});
      const snapshot: TaskSnapshot = {
        agent: { id: agentId, ownerId, kind: "agent", name: "Test", bio: "", avatar: "", online: true },
        conversation: { id: "result-chat", kind: "direct", name: "Test", memberIds: [ownerId, agentId], createdAt: new Date().toISOString() },
        source: { id: "original-request", senderId: ownerId, conversationId: "result-chat", text: task!.instruction, createdAt: new Date().toISOString(), reactions: {} },
        principals: [], messages: [], identity: { mainPrompt: "", soul: "", memory: "private", revision: 1, updatedAt: new Date().toISOString(), memoryUpdatedAt: null },
      };
      assert.equal(scope.ownerId, ownerId); return snapshot;
    },
    resolveAttachment: async () => { throw new Error("no attachment"); }, deliver: async () => {},
  });
  platform.register(app, { actor: req => ({ id: String(req.headers["x-test-owner"] ?? "") }), assertOwner(req) {
    if (req.headers["x-test-owner"] !== ownerId || req.params.agentId !== agentId) throw new HttpError(403, "无权访问", "FORBIDDEN");
    return { ownerId, agentId };
  } });
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status ?? 500).json({ code: error.code, message: error.message }));
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert(address && typeof address !== "string");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await platform.close(); gateway.closeAllConnections(); await new Promise<void>(resolve => gateway.close(() => resolve())); await admin.query(`DROP SCHEMA IF EXISTS ${schema}_jobs CASCADE`); await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); });
  await platform.billing.grant(ownerId, "pro", new Date(Date.now() + 86400000).toISOString(), "integration fixture");
  const scope = { ownerId, agentId, conversationId: "result-chat", runId: randomUUID(), taskWorkId: "verified-work", taskWorkStep: 3 };
  const submitted = await platform.execute("start_background_task", { instruction: "整理已授权的公开资料", workId: "model-supplied-id-is-not-provenance" }, scope);
  const task = submitted.task as { id: string };
  assert.deepEqual(callbacks, [{ instruction: "整理已授权的公开资料", workId: "verified-work" }]);
  const saved = await platform.tasks.get(task.id, ownerId, agentId);
  assert.equal(saved!.snapshot.contextPacket!.scope.workId, "verified-work");
  const path = `http://127.0.0.1:${address.port}/api/agents/${agentId}/tasks/${task.id}/result`;
  const download = (query = "?download=1", owner = ownerId) => fetch(path + query, { headers: { "x-test-owner": owner } });
  assert.equal((await download()).status, 409);
  await assert.rejects(platform.execute("read_background_result", { taskId: task.id }, { ...scope, readOnly: true }), /尚未产生/);
  const full = "FIRST" + "详细证据".repeat(3_000) + "RESULT_END";
  await platform.pool.query("UPDATE mewa_agent_tasks SET status='completed',result=$2 WHERE id=$1", [task.id, full]);
  const readScope = { ...scope, readOnly: true };
  assert(platform.definitions(true).some(tool => tool.function.name === "read_background_result"));
  const metadata = await platform.execute("get_background_task", { taskId: task.id }, readScope) as any;
  assert.equal(metadata.task.resultTruncated, true); assert.equal(metadata.task.result.length, 2_000);
  assert(!JSON.stringify(metadata).includes("RESULT_END"));
  const first = await platform.execute("read_background_result", { taskId: task.id, limit: 100, version: metadata.task.resultRef.version }, readScope);
  assert.equal(first.text, full.slice(0, 100)); assert.equal(first.nextOffset, 100);
  await assert.rejects(platform.execute("read_background_result", { taskId: task.id }, { ...readScope, ownerId: "other" }), /不存在/);
  await assert.rejects(platform.execute("read_background_result", { taskId: "-".repeat(36) }, readScope), /不存在/);
  const api = async (query: string, owner = ownerId) => { const response = await fetch(path + query, { headers: { "x-test-owner": owner } }); return { status: response.status, data: await response.json() as any }; };
  assert.equal((await api("", "other")).status, 403);
  assert.equal((await api("?version=stale")).status, 409);
  assert.equal((await api("?offset=-1")).status, 400);
  assert.equal((await api("?limit=12001")).status, 400);
  const tail = await api(`?offset=${full.length - 10}&limit=10&version=${metadata.task.resultRef.version}`);
  assert.equal(tail.status, 200); assert.equal(tail.data.text, "RESULT_END"); assert.equal(tail.data.nextOffset, null);
  const original = await download(`?download=1&version=${metadata.task.resultRef.version}`);
  assert.equal(original.status, 200);
  assert.equal(original.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(original.headers.get("content-disposition"), `attachment; filename="task-${task.id}.txt"`);
  assert.equal(original.headers.get("x-content-type-options"), "nosniff");
  assert.equal(original.headers.get("cache-control"), "private, no-store");
  assert.equal(await original.text(), full);
  assert.equal(await (await download()).text(), full, "repeated downloads read persisted bytes instead of generating a new answer");
  const denied = await download("?download=1", "other"); assert.equal(denied.status, 403); assert(!(await denied.text()).includes("RESULT_END"));
  assert.equal((await download("?download=1&version=stale")).status, 409);
  for (const query of ["?download=0", "?download=1&download=1", "?download[x]=1", "?download=1&version=x&version=y", "?download=1&offset=2", "?download=1&filename=unsafe.html"])
    assert.equal((await download(query)).status, 400, query);
  const foreignId = randomUUID();
  await platform.pool.query(`INSERT INTO mewa_agent_tasks(id,owner_id,agent_id,conversation_id,root_id,dedupe_key,instruction,snapshot,status,result,token_budget,deadline)
    SELECT $1::uuid,'foreign-owner',agent_id,conversation_id,$1::uuid,$1::text,'foreign fixture',snapshot,'completed','FOREIGN_RESULT',token_budget,deadline FROM mewa_agent_tasks WHERE id=$2`, [foreignId, task.id]);
  const hidden = await fetch(path.replace(task.id, foreignId) + "?download=1", { headers: { "x-test-owner": ownerId } });
  assert.equal(hidden.status, 404); assert(!(await hidden.text()).includes("FOREIGN_RESULT"));
  assert.equal(modelCalls, 0);
});
