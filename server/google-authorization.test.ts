import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Pool } from "pg";
import { createMewaServer } from "./app.js";
import { createAgentPlatform } from "./agent-platform.js";

const databaseUrl = process.env.MEWA_TEST_DATABASE_URL;
for (const kind of ["direct", "group"] as const) test(`${kind} chat requests Google authorization without mail access, isolates owners and continues after rejection`, { skip: !databaseUrl, timeout: 30000 }, async t => {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = `google_chat_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(databaseUrl!);
  connection.searchParams.set("options", `-c search_path=${schema},public`);
  const env = { MEWA_DATABASE_URL: connection.href, MEWA_CREDENTIAL_KEY: randomBytes(32).toString("base64"), MEWA_TASK_QUEUE_SCHEMA: `${schema}_jobs`,
    MEWA_GOOGLE_CLIENT_ID: "chat-auth-test", MEWA_GOOGLE_CLIENT_SECRET: "synthetic-test-secret", MEWA_GOOGLE_REDIRECT_URI: "http://localhost/api/agent-platform/google/callback", MEWA_AGENT_EMBEDDED_WORKER: "false" };
  let propose = true;
  const toolResults: Record<string, any>[] = [];
  const modelToolSets: string[][] = [];
  const gateway = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const last = body.messages.at(-1);
    res.setHeader("content-type", "application/json");
    if (last.role === "tool") {
      const result = JSON.parse(last.content);
      if (Array.isArray(result.tools) && result.tools.some((tool: any) => tool.function.name === "google_mail_search")) {
        res.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ id: randomUUID(), type: "function", function: { name: "google_mail_search", arguments: '{"query":"is:unread"}' } }] } }] }));
      } else {
        toolResults.push(result);
        res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "请点击聊天中的授权按钮，授权后我才能读取邮件。" } }] }));
      }
    } else {
      const tools = (body.tools ?? []).map((tool: any) => tool.function.name);
      modelToolSets.push(tools);
      if (propose && tools.includes("google_mail_search")) {
        res.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ id: randomUUID(), type: "function", function: { name: "google_mail_search", arguments: '{"query":"is:unread"}' } }] } }] }));
      } else if (propose && tools.includes("discover_tools") && body.messages[0].content.includes("google_mail_search")) {
        res.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ id: randomUUID(), type: "function", function: { name: "discover_tools", arguments: '{"query":"google_mail_search"}' } }] } }] }));
      } else res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "好的，我们继续聊天。" } }] }));
    }
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address(); assert(address && typeof address !== "string");
  const provider = { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "synthetic-test", model: "fixture" };
  const platform = (await createAgentPlatform({ env, provider }))!;
  const folder = mkdtempSync(join(tmpdir(), "mewa-google-chat-"));
  let code = "";
  const app = createMewaServer({ dataFile: join(folder, "db.json"), provider, platform,
    auth: { cookieName: "mewa_google_chat_test_session", secret: "synthetic-google-chat-secret-longer-than-32", sendCode: async (_email, value) => { code = value; } } });
  await new Promise<void>(resolve => app.httpServer.listen(0, "127.0.0.1", resolve));
  const appAddress = app.httpServer.address(); assert(appAddress && typeof appAddress !== "string");
  const base = `http://127.0.0.1:${appAddress.port}/api`;
  const realFetch = globalThis.fetch, allowedOrigins = new Set([new URL(base).origin, new URL(provider.baseUrl).origin]);
  t.mock.method(globalThis, "fetch", (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(typeof input === "object" && "url" in input ? input.url : String(input));
    assert(allowedOrigins.has(url.origin), "Controlled Google authorization tests must never contact an external HTTP service");
    return realFetch(input, init);
  });
  t.after(async () => {
    await app.close(); gateway.closeAllConnections(); await new Promise<void>(resolve => gateway.close(() => resolve()));
    await admin.query(`DROP SCHEMA IF EXISTS ${schema}_jobs CASCADE`); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
    rmSync(folder, { recursive: true, force: true });
  });
  async function api(path: string, cookie = "", body?: unknown) {
    const response = await fetch(`${base}${path}`, { method: body === undefined ? "GET" : "POST", headers: { Cookie: cookie, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json(), headers: response.headers };
  }
  async function login(email: string) {
    const challenge = await api("/auth/code", "", { email });
    const verify = await api("/auth/verify", "", { challengeId: challenge.data.challengeId, code });
    const cookie = verify.headers.get("set-cookie")!.split(";", 1)[0];
    assert.equal((await api("/auth/onboard", cookie, { name: "Tester", avatar: "/avatars/onboard-1.svg", agent: { name: "Test", avatar: "/avatars/corn.png" } })).status, 200);
    const snapshot = (await api("/bootstrap", cookie)).data;
    const owner = snapshot.principals.find((person: any) => person.kind === "human");
    return { cookie, owner, agent: snapshot.principals.find((person: any) => person.kind === "agent" && person.ownerId === owner.id), chat: snapshot.conversations[0] };
  }
  const alice = await login("google-chat-alice@example.test"), bob = await login("google-chat-bob@example.test");
  let chat = alice.chat;
  if (kind === "group") {
    const created = await api("/conversations", alice.cookie, { kind: "group", name: "Owner Google task", memberIds: [alice.agent.id] });
    assert.equal(created.status, 201); chat = created.data;
    const invitation = await api("/invitations", alice.cookie, { conversationId: chat.id });
    assert.equal(invitation.status, 201);
    const token = new URL(invitation.data.path, "https://mewa.test").searchParams.get("invite");
    assert.equal((await api(`/invitations/${token}/accept`, bob.cookie, {})).status, 200);
    assert(app.snapshot(bob.owner.id).conversations.some(conversation => conversation.id === chat.id), "The nonowner must actually belong to the tested group");
  }
  const mention = (text: string) => kind === "group" ? `@${alice.agent.name} ${text}` : text;
  async function waitForReply(ownerId: string, before: number, expected: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (app.snapshot(ownerId).messages.slice(before).some(message => message.senderId === alice.agent.id && message.conversationId === chat.id && message.text === expected)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail("The expected controlled agent reply did not arrive in the task's original conversation");
  }
  const requestsPath = `/agent-platform/google/authorization-requests?conversationId=${chat.id}`;
  assert.equal((await api(requestsPath)).status, 401);
  assert.equal((await api(requestsPath, bob.cookie)).status, 403);
  if (kind === "group") {
    const before = app.snapshot(bob.owner.id).messages.length;
    assert.equal((await api("/messages", bob.cookie, { conversationId: chat.id, text: mention("请帮我读取 Alice 的未读邮件"), requestId: randomUUID() })).status, 201);
    await waitForReply(bob.owner.id, before, "好的，我们继续聊天。");
    assert(!modelToolSets.at(-1)!.includes("google_mail_search"), "A different group member cannot obtain the agent owner's Google tools");
    assert.equal(toolResults.length, 0);
    assert.equal((await platform.pool.query("SELECT count(*)::int AS total FROM mewa_google_authorization_requests")).rows[0].total, 0);
  }
  assert.equal((await api("/messages", alice.cookie, { conversationId: chat.id, text: mention("请帮我读取未读邮件"), requestId: randomUUID() })).status, 201);
  for (let attempt = 0; attempt < 100 && !toolResults.length; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0].code, "GOOGLE_AUTHORIZATION_REQUIRED");
  assert.equal(toolResults[0].authorizationRequest.capability, "mail.read");
  assert.equal((await platform.pool.query("SELECT count(*)::int AS total FROM mewa_google_connections")).rows[0].total, 0);
  const requests = await api(requestsPath, alice.cookie);
  assert.equal(requests.status, 200); assert.equal(requests.data.requests.length, 1);
  const requestId = requests.data.requests[0].id;
  assert.equal(requests.data.requests[0].conversationId, chat.id);
  assert.equal((await api(requestsPath, bob.cookie)).status, 403);
  assert(!JSON.stringify((await api("/bootstrap", bob.cookie)).data).includes(requestId), "The shared chat must not expose the owner's authorization request metadata");
  const connectPath = `/agent-platform/google/authorization-requests/${requestId}/connect`;
  assert.equal((await api(connectPath, bob.cookie, { actorId: alice.owner.id })).status, 404);
  assert.equal((await api(`/agent-platform/google/authorization-requests/${requestId}/reject`, bob.cookie, { actorId: alice.owner.id })).status, 404);
  assert.equal((await api(requestsPath, alice.cookie)).data.requests[0].status, "pending");
  const grant = await api(connectPath, alice.cookie, {}); assert.equal(grant.status, 200);
  assert(grant.headers.get("set-cookie")?.startsWith("mewa_google_chat_test_session_google_login_connect="), "Disposable apps must scope the connection cookie with their session cookie");
  const scopes = new URL(grant.data.authorizationUrl).searchParams.get("scope")!.split(" ");
  assert(scopes.includes("https://www.googleapis.com/auth/gmail.readonly"));
  assert(scopes.every(scope => !scope.includes("calendar") && !scope.includes("gmail.compose")));
  assert.equal((await api(connectPath, alice.cookie, { all: "true" })).status, 400);
  const combined = await api(connectPath, alice.cookie, { all: true });
  assert.equal(combined.status, 200);
  const combinedScopes = new URL(combined.data.authorizationUrl).searchParams.get("scope")!.split(" ");
  for (const scope of ["gmail.readonly", "gmail.compose", "calendar.events", "calendar.events.readonly", "calendar.freebusy"]) assert(combinedScopes.includes(`https://www.googleapis.com/auth/${scope}`));
  const panel = await api('/agent-platform/google/connect', alice.cookie, { all: true });
  assert.equal(panel.status, 200);
  assert.equal(new URL(panel.data.authorizationUrl).searchParams.get("scope"), new URL(combined.data.authorizationUrl).searchParams.get("scope"));
  assert.equal((await api(`/agent-platform/google/authorization-requests/${requestId}/reject`, alice.cookie, {})).status, 200);
  const rejected = (await api(requestsPath, alice.cookie)).data.requests;
  assert(!rejected.some((request: any) => request.id === requestId && request.status === "pending"));
  propose = false;
  const before = app.snapshot(alice.owner.id).messages.length;
  assert.equal((await api("/messages", alice.cookie, { conversationId: chat.id, text: mention("暂不授权，继续聊天"), requestId: randomUUID() })).status, 201);
  await waitForReply(alice.owner.id, before, "好的，我们继续聊天。");
  if (kind === "direct") assert(!app.snapshot(bob.owner.id).messages.some(message => message.text.includes("授权按钮")));

  // Seed the control-plane outcome of a completed OAuth flow in the isolated
  // schema. No real consent, connection, credentials or Google data is created.
  const completedId = randomUUID();
  await platform.pool.query("INSERT INTO mewa_google_authorization_requests(id,owner_id,agent_id,conversation_id,capability,reason,run_id,status,expires_at) VALUES($1,$2,$3,$4,'mail.read','controlled completed consent','completed-fixture','completed',now()+interval '30 minutes')", [completedId, alice.owner.id, alice.agent.id, chat.id]);
  const completed = (await api(requestsPath, alice.cookie)).data.requests.find((request: any) => request.id === completedId);
  assert.equal(completed.status, "completed");
  assert.equal((await api(requestsPath, bob.cookie)).status, 403);
  assert.equal((await api(`/agent-platform/google/authorization-requests/${completedId}/connect`, bob.cookie, {})).status, 404);
  const beforeContinuation = app.snapshot(alice.owner.id).messages.length;
  const continuation = await api("/messages", alice.cookie, { conversationId: chat.id, text: mention("Google 授权已完成，请继续刚才的任务。"), requestId: randomUUID() });
  assert.equal(continuation.status, 201);
  if (kind === "group") assert(continuation.data.text.startsWith(`@${alice.agent.name} `));
  await waitForReply(alice.owner.id, beforeContinuation, "好的，我们继续聊天。");
  assert.equal((await platform.pool.query("SELECT count(*)::int AS total FROM mewa_google_connections")).rows[0].total, 0);
});
