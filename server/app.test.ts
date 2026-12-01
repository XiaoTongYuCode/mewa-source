import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createServer, type ServerResponse } from "node:http";
import { createMewaServer } from "./app.js";
import type { ProviderConfig } from "./provider.js";
import { createSeed } from "./seed.js";
import {
  generateAgentReply,
  replyDelay,
  selectReplyAgents,
} from "./replies.js";
import type {
  Bootstrap,
  Conversation,
  Message,
  SnapshotEvent,
} from "../src/types.js";

async function fixture(production = false, provider: ProviderConfig = {}) {
  const folder = mkdtempSync(join(tmpdir(), "mewa-test-"));
  const dataFile = join(folder, "db.json");
  const distDir = join(folder, "dist");
  if (production) {
    mkdirSync(distDir);
    writeFileSync(
      join(distDir, "index.html"),
      "<!doctype html><title>mewa production</title>",
    );
    writeFileSync(join(distDir, "asset.txt"), "static asset");
  }
  const previousEnvironment = process.env.NODE_ENV;
  if (production) process.env.NODE_ENV = "production";
  const server = createMewaServer({ auth: false, dataFile, distDir, provider });
  if (production) {
    if (previousEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnvironment;
  }
  await new Promise<void>((done) =>
    server.httpServer.listen(0, "127.0.0.1", done),
  );
  const address = server.httpServer.address();
  assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const api = async (
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
  ) => {
    const response = await fetch(`${base}/api${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
          }),
    });
    return { status: response.status, data: await response.json() };
  };
  const cleanup = async () => {
    await server.close();
    rmSync(folder, { recursive: true, force: true });
  };
  return { server, api, cleanup, dataFile, base };
}

test('message receipts correlate HTTP, websocket, retry and restart only for the sender', async t => {
  const { server, api, dataFile, base, cleanup } = await fixture();
  const events: SnapshotEvent[] = [];
  const ws = new WebSocket(`${base.replace('http:', 'ws:')}/ws?actorId=me`);
  ws.on('message', raw => events.push(JSON.parse(raw.toString())));
  let restarted: ReturnType<typeof createMewaServer> | undefined;
  t.after(async () => { ws.close(); if (restarted) await restarted.close(); await cleanup(); });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const body = { actorId: 'me', conversationId: 'weekend', text: 'receipt check', requestId: 'request-with:colon' };
  const sent = await api('/messages', body);
  assert.equal(sent.status, 201);
  assert.equal(sent.data.clientRequestId, body.requestId);
  assert.equal((await api('/messages', body)).data.id, sent.data.id);
  assert.equal((await api('/messages', body)).data.clientRequestId, body.requestId);
  assert.equal(server.snapshot('me').messages.find(m => m.id === sent.data.id)?.clientRequestId, body.requestId);
  assert.equal(server.snapshot('xia').messages.find(m => m.id === sent.data.id)?.clientRequestId, undefined);
  const deadline = Date.now() + 2000;
  while (!events.some(event => event.data.messages.some(m => m.id === sent.data.id))) {
    assert(Date.now() < deadline);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(events.find(event => event.data.messages.some(m => m.id === sent.data.id))!.data.messages.find(m => m.id === sent.data.id)!.clientRequestId, body.requestId);
  ws.close();
  await server.close();
  restarted = createMewaServer({ auth: false, dataFile, provider: {} });
  assert.equal(restarted.snapshot('me').messages.find(m => m.id === sent.data.id)?.clientRequestId, body.requestId);
  assert.equal(JSON.parse(readFileSync(dataFile, 'utf8')).messages.find((m: Message) => m.id === sent.data.id).clientRequestId, undefined);
});

test('message timezone comes from a validated browser header and survives persistence with server timestamps', async t => {
  const { base, dataFile, cleanup } = await fixture();
  t.after(cleanup);
  for (const zone of ['Asia/Shanghai', 'not-a-timezone']) {
    const before = Date.now();
    const response = await fetch(`${base}/api/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Mewa-Timezone': zone }, body: JSON.stringify({ actorId: 'me', conversationId: 'weekend', text: 'timezone check', createdAt: '2000-01-01T00:00:00Z' }) });
    assert.equal(response.status, 201);
    const message = await response.json() as Message;
    assert.equal(message.timeZone, zone === 'Asia/Shanghai' ? zone : undefined);
    assert(Date.parse(message.createdAt) >= before);
    const persisted = JSON.parse(readFileSync(dataFile, 'utf8')).messages.find((item: Message) => item.id === message.id);
    assert.equal(persisted.timeZone, message.timeZone);
  }
});

test("a new reaction replaces only that person's choice in one persisted broadcast", async (t) => {
  const { api, base, server, dataFile, cleanup } = await fixture();
  const events: SnapshotEvent[] = [];
  const ws = new WebSocket(`${base.replace("http:", "ws:")}/ws?actorId=xia`);
  ws.on("message", raw => events.push(JSON.parse(raw.toString())));
  t.after(async () => { ws.close(); await cleanup(); });
  await new Promise<void>((done, reject) => { ws.once("open", done); ws.once("error", reject); });
  const react = (actorId: string, emoji: string, path = "/reactions") => api(path, { actorId, messageId: "w2", emoji });
  await react("me", "❤️");
  assert.deepEqual((await react("xia", "❤️")).data.reactions, { "❤️": ["me", "xia"] });
  const revision = server.snapshot("me").revision!;
  const replaced = await react("me", "😂", "/reaction");
  assert.equal(replaced.status, 200);
  assert.deepEqual(replaced.data.reactions, { "❤️": ["xia"], "😂": ["me"] });
  assert.equal(server.snapshot("me").revision, revision + 1);
  const deadline = Date.now() + 2_000;
  while (!events.some(event => event.data.revision === revision + 1)) {
    assert(Date.now() < deadline, "reaction replacement was not broadcast");
    await new Promise(done => setTimeout(done, 10));
  }
  assert.deepEqual(events.find(event => event.data.revision === revision + 1)!.data.messages.find(item => item.id === "w2")!.reactions, replaced.data.reactions);
  assert.deepEqual(server.snapshot("me").messages.find(item => item.id === "w3")!.reactions, { "💚": ["me", "corn"], "😍": ["milo"] });
  assert.deepEqual((await react("me", "❤️")).data.reactions, { "❤️": ["xia", "me"] });
  assert.deepEqual((await react("me", "❤️")).data.reactions, { "❤️": ["xia"] });
  assert.deepEqual((await react("xia", "🙏")).data.reactions, { "🙏": ["xia"] });
  const rapid = await Promise.all([react("me", "😂"), react("me", "🔥"), react("me", "😢")]);
  for (const result of rapid) {
    assert.equal(result.status, 200);
    assert.equal(Object.values(result.data.reactions as Message["reactions"]).flat().filter(id => id === "me").length, 1);
    assert.deepEqual(result.data.reactions["🙏"], ["xia"]);
  }
  const expected = server.snapshot("me").messages.find(item => item.id === "w2")!.reactions;
  const stored = JSON.parse(readFileSync(dataFile, "utf8"));
  assert.deepEqual(stored.messages.find((item: Message) => item.id === "w2").reactions, expected);
});

test("legacy multiple reactions collapse deterministically and stay stable after restart", async (t) => {
  const { server, dataFile, cleanup } = await fixture();
  let restarted: ReturnType<typeof createMewaServer> | undefined;
  t.after(async () => { if (restarted) await restarted.close(); await cleanup(); });
  await server.close();
  const legacy = JSON.parse(readFileSync(dataFile, "utf8"));
  legacy.messages.find((item: Message) => item.id === "w2").reactions = {
    "❤️": ["me", "xia", "xia"], "😂": ["me", "corn"], "🙏": ["me", "me"], "😢": [],
  };
  writeFileSync(dataFile, JSON.stringify(legacy));
  const expected = { "❤️": ["xia"], "😂": ["corn"], "🙏": ["me"] };
  for (let restart = 0; restart < 2; restart++) {
    restarted = createMewaServer({ auth: false, dataFile, provider: {} });
    assert.deepEqual(restarted.snapshot("me").messages.find(item => item.id === "w2")!.reactions, expected);
    assert.deepEqual(JSON.parse(readFileSync(dataFile, "utf8")).messages.find((item: Message) => item.id === "w2").reactions, expected);
    await restarted.close();
  }
});

test("snapshots respect membership; another identity cannot read, send, or react in a private conversation", async (t) => {
  const { api, cleanup } = await fixture();
  t.after(cleanup);
  const mine = (await api("/bootstrap")).data as Bootstrap;
  const xia = (await api("/bootstrap?actorId=xia")).data as Bootstrap;
  assert.equal(mine.provider, "demo");
  assert.equal(mine.conversations.length, 5);
  assert(xia.conversations.every((item) => item.memberIds.includes("xia")));
  assert(!xia.messages.some((item) => item.conversationId === "direct-corn"));
  assert.equal(
    (
      await api("/messages", {
        actorId: "xia",
        conversationId: "direct-corn",
        text: "hello",
      })
    ).status,
    403,
  );
  assert.equal(
    (await api("/reactions", { actorId: "xia", messageId: "c1", emoji: "💛" }))
      .status,
    403,
  );
  assert.equal((await api("/bootstrap?actorId=corn")).status, 403);
});

test("Soul reads are available; edits require owner and are persisted", async (t) => {
  const { api, cleanup, dataFile } = await fixture();
  t.after(cleanup);
  assert.equal(
    (await api("/principals/corn/soul?actorId=xia")).data.editable,
    false,
  );
  assert.equal(
    (
      await api(
        "/principals/corn",
        { actorId: "xia", soul: "bad change" },
        "PATCH",
      )
    ).status,
    403,
  );
  const result = await api(
    "/principals/corn",
    { actorId: "me", soul: "友好地回答，保持简短。", bio: "灵感朋友" },
    "PATCH",
  );
  assert.equal(result.status, 200);
  assert.equal(result.data.soul, "友好地回答，保持简短。");
  const stored = JSON.parse(readFileSync(dataFile, "utf8"));
  assert.equal(
    stored.principals.find((item: { id: string }) => item.id === "corn").bio,
    "灵感朋友",
  );
});

test("send is idempotent and reply references must belong to the same conversation", async (t) => {
  const { api, cleanup } = await fixture();
  t.after(cleanup);
  const body = {
    actorId: "me",
    conversationId: "weekend",
    text: "周六见！",
    requestId: "retry-1",
  };
  const first = await api("/messages", body);
  const second = await api("/messages", body);
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(first.data.id, second.data.id);
  assert.equal(
    (await api("/messages", { ...body, text: "不同内容" })).status,
    409,
  );
  assert.equal(
    (await api("/messages", { ...body, requestId: "retry-2", replyToId: "c1" }))
      .status,
    400,
  );
  const messages = (await api("/bootstrap")).data.messages as Message[];
  assert.equal(messages.filter((item) => item.id === first.data.id).length, 1);
});

test("reaction toggles and group membership is reflected in actor snapshots", async (t) => {
  const { api, cleanup } = await fixture();
  t.after(cleanup);
  const body = { actorId: "me", messageId: "w2", emoji: "✨" };
  assert.deepEqual((await api("/reactions", body)).data.reactions["✨"], [
    "me",
  ]);
  assert.equal((await api("/reactions", body)).data.reactions["✨"], undefined);
  await api("/conversations/weekend/members", {
    actorId: "me",
    principalId: "chen",
    action: "add",
  });
  assert(
    (await api("/bootstrap?actorId=chen")).data.conversations.some(
      (item: Conversation) => item.id === "weekend",
    ),
  );
  await api("/conversations/weekend/members", {
    actorId: "me",
    principalId: "chen",
    action: "remove",
  });
  assert(
    !(await api("/bootstrap?actorId=chen")).data.conversations.some(
      (item: Conversation) => item.id === "weekend",
    ),
  );
  assert.equal(
    (
      await api("/conversations/direct-corn/members", {
        actorId: "me",
        principalId: "xia",
        action: "add",
      })
    ).status,
    400,
  );
  const direct = await api("/conversations", {
    actorId: "me",
    memberIds: ["xia"],
    kind: "direct",
  });
  assert.equal(direct.data.id, "direct-xia");
  assert.equal(direct.status, 200);
});

test("WS broadcasts committed messages and agent replies remain finite", async (t) => {
  const { api, cleanup, base } = await fixture();
  const ws = new WebSocket(`${base.replace("http:", "ws:")}/ws?actorId=me`);
  const events: SnapshotEvent[] = [];
  ws.on("message", (data) => events.push(JSON.parse(data.toString())));
  await new Promise<void>((done, reject) => {
    ws.once("open", done);
    ws.once("error", reject);
  });
  t.after(async () => {
    ws.close();
    await cleanup();
  });
  const sent = await api("/messages", {
    actorId: "me",
    conversationId: "weekend",
    text: "@Corn @Milo 给一个北京周末路线",
    requestId: "finite-1",
  });
  await new Promise((done) => setTimeout(done, 1_650));
  const messages = (await api("/bootstrap")).data.messages as Message[];
  const replies = messages.filter((item) => item.replyToId === sent.data.id);
  assert.equal(replies.length, 2);
  assert.deepEqual(
    new Set(replies.map((item) => item.senderId)),
    new Set(["corn", "milo"]),
  );
  assert(
    replies.every(
      (item) => item.text.includes("公园") || item.text.includes("11:00"),
    ),
  );
  assert(
    events.some(
      (event) =>
        event.type === "snapshot" &&
        event.data.messages.some((item) => item.id === sent.data.id),
    ),
  );
  assert(
    events.some(
      (event) =>
        event.data.messages.filter((item) => item.replyToId === sent.data.id)
          .length === 2,
    ),
  );
});

test("reply rules require group mentions, cap budgets, and never react to agents", () => {
  const seed = createSeed();
  const chat = seed.conversations[0];
  const source = seed.messages[0];
  assert.equal(
    selectReplyAgents(seed.principals, chat, {
      ...source,
      text: "Corn 你怎么看？",
    }).length,
    0,
  );
  assert.equal(
    selectReplyAgents(seed.principals, chat, {
      ...source,
      text: "@Cornelius 你好",
    }).length,
    0,
  );
  for (const text of ["test@Corn", "hello@corn", "@@Corn", "文内@Corn", "user_@Corn", "@Corn_foo", "@Corn4", "@Corn名"] ) {
    assert.equal(selectReplyAgents(seed.principals, chat, { ...source, senderId: "me", text }).length, 0, text);
  }
  for (const text of ["@Corn", "你好，@Corn", "问一下：@Corn", "hello, @corn", "（@Corn 你好）", "hello!@Corn", "（@Corn）", "@Corn.", "\"@Corn\"", "@Corn🌿"]) {
    assert.deepEqual(selectReplyAgents(seed.principals, chat, { ...source, senderId: "me", text }).map(item => item.id), ["corn"], text);
  }
  assert.equal(
    selectReplyAgents(seed.principals, chat, {
      ...source,
      text: "@corn 你好 @Milo",
    }).length,
    2,
  );
  assert.equal(
    selectReplyAgents(seed.principals, chat, {
      ...source,
      senderId: "corn",
      text: "@Milo 你好",
    }).length,
    0,
  );
  assert.equal(
    selectReplyAgents(seed.principals, seed.conversations[1], {
      ...source,
      senderId: "me",
    }).length,
    1,
  );
  assert(
    generateAgentReply(seed.principals[4], { text: "你会什么" }).includes(
      "使用预设回复",
    ),
  );
  assert(
    replyDelay("message", "corn") >= 900 &&
      replyDelay("message", "corn") <= 1_500,
  );
});

test("messages and reactions survive a restart and pending agent replies recover once", async (t) => {
  const { api, cleanup, dataFile, server } = await fixture();
  let restarted: ReturnType<typeof createMewaServer> | undefined;
  t.after(async () => {
    if (restarted) await restarted.close();
    await cleanup();
  });
  const sent = await api("/messages", {
    actorId: "me",
    conversationId: "direct-corn",
    text: "帮我安排周末路线",
    requestId: "restart-1",
  });
  const cancelled = await api("/messages", {
    actorId: "me",
    conversationId: "weekend",
    text: "@Milo 周末去哪？",
    requestId: "cancel-1",
  });
  await api("/conversations/weekend/members", {
    actorId: "me",
    principalId: "milo",
    action: "remove",
  });
  await api("/conversations/weekend/members", {
    actorId: "me",
    principalId: "milo",
    action: "add",
  });
  await api("/reactions", {
    actorId: "me",
    messageId: sent.data.id,
    emoji: "✨",
  });
  await server.close();
  const legacy = JSON.parse(readFileSync(dataFile, "utf8"));
  const legacyCorn = legacy.principals.find(
    (person: { id: string }) => person.id === "corn",
  );
  legacyCorn.avatar = "/avatars/corn.jpg";
  legacyCorn.bio = "保留这次编辑";
  writeFileSync(dataFile, JSON.stringify(legacy));
  restarted = createMewaServer({ auth: false, dataFile, provider: {} });
  assert.deepEqual(restarted.snapshot("me").replying, [{ conversationId: "direct-corn", principalIds: ["corn"] }]);
  assert.deepEqual(restarted.snapshot("xia").replying, []);
  assert.equal(
    restarted.snapshot("me").principals.find((person) => person.id === "corn")
      ?.avatar,
    "/avatars/corn.png",
  );
  assert.equal(
    restarted.snapshot("me").principals.find((person) => person.id === "corn")
      ?.bio,
    "保留这次编辑",
  );
  assert.deepEqual(
    restarted.snapshot("me").messages.find((item) => item.id === sent.data.id)
      ?.reactions["✨"],
    ["me"],
  );
  await new Promise((done) => setTimeout(done, 1_650));
  assert.equal(
    restarted
      .snapshot("me")
      .messages.filter((item) => item.replyToId === sent.data.id).length,
    1,
  );
  assert.equal(
    restarted
      .snapshot("me")
      .messages.filter((item) => item.replyToId === cancelled.data.id).length,
    0,
  );
  assert.deepEqual(restarted.snapshot("me").replying, []);
});

test("malformed requests and invalid attachment schemes return JSON client errors", async (t) => {
  const { api, cleanup, base } = await fixture(true);
  t.after(cleanup);
  assert.equal((await api("/messages", {})).status, 400);
  assert.equal(
    (
      await api("/messages", {
        conversationId: "weekend",
        text: "file",
        attachment: { name: "x", url: "javascript:alert(1)", type: "image" },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await api("/messages", {
        conversationId: "weekend",
        text: "file",
        attachment: {
          name: "x",
          url: "/images/%2e%2e/index.html",
          type: "image",
        },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await api("/messages", {
        conversationId: "weekend",
        text: "file",
        attachment: { name: "x", url: "https://", type: "image" },
      })
    ).status,
    400,
  );
  const file = await api("/messages", {
    conversationId: "weekend",
    text: "",
    attachment: {
      name: "hello.txt",
      url: `data:text/plain;base64,${Buffer.from("hello").toString("base64")}`,
      type: "file",
    },
  });
  assert.equal(file.status, 201);
  assert.equal(file.data.attachment.type, "file");
  const response = await fetch(`${base}/api/messages`, {
    method: "POST",
    body: "{broken",
    headers: { "content-type": "application/json" },
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, "INVALID_JSON");
  assert((await (await fetch(`${base}/`)).text()).includes("mewa production"));
  for (const path of [
    "/conversations/weekend", "/chat/weekend", "/friends", "/agents", "/settings",
    "/profiles/corn?tab=identity", "/billing/usage?type=search",
    "/billing/plans?cycle=yearly", "/billing/orders?order=example", "/billing/explanation",
  ]) {
    const page = await fetch(`${base}${path}`);
    assert.equal(page.status, 200, path);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/, path);
    assert((await page.text()).includes("mewa production"), path);
  }
  assert.equal(await (await fetch(`${base}/asset.txt`)).text(), "static asset");
  assert.equal((await api("/unknown")).status, 404);
  assert.equal((await fetch(`${base}/ws`)).status, 426);
});

test("optional gateway keeps private Soul out of groups, uses only current chat, commits once, redacts failures, and cancels inflight replies", async (t) => {
  const calls: { authorization?: string; url?: string; body: { model: string; stream: boolean; messages: { role: string; content: string }[] } }[] = [];
  let heldResponse: ServerResponse | undefined;
  const gateway = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => body += chunk.toString());
    req.on("end", () => {
      const parsed = JSON.parse(body);
      calls.push({ authorization: req.headers.authorization, url: req.url, body: parsed });
      const latest = parsed.messages.at(-1).content as string;
      if (latest.includes("REMOVE_INFLIGHT")) { heldResponse = res; return; }
      if (latest.includes("TIMEOUT_GATEWAY")) return;
      res.setHeader("content-type", "application/json");
      if (latest.includes("FAIL_GATEWAY")) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "secret-url-token test-only-secret" }));
        return;
      }
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "模型完整回复 🌿" } }] }));
    });
  });
  await new Promise<void>(done => gateway.listen(0, "127.0.0.1", done));
  const gatewayAddress = gateway.address();
  assert(gatewayAddress && typeof gatewayAddress !== "string");
  const config: ProviderConfig = { baseUrl: `http://127.0.0.1:${gatewayAddress.port}/v1?token=secret-url-token`, apiKey: "test-only-secret", model: "mock-chat-model", timeoutMs: 300 };
  const { server, api, cleanup, dataFile } = await fixture(false, config);
  let restarted: ReturnType<typeof createMewaServer> | undefined;
  t.after(async () => {
    heldResponse?.destroy();
    if (restarted) await restarted.close();
    await cleanup();
    gateway.closeAllConnections();
    await new Promise<void>(done => gateway.close(() => done()));
  });
  const eventually = async (check: () => boolean) => {
    const deadline = Date.now() + 5_000;
    while (!check()) {
      assert(Date.now() < deadline, "gateway did not finish within the test deadline");
      await new Promise(done => setTimeout(done, 20));
    }
  };
  const replies = (sourceId: string) => server.snapshot("me").messages.filter(message => message.replyToId === sourceId);
  await api("/principals/corn", { actorId: "me", soul: "Soul 测试：语气温和，喜欢绿色。" }, "PATCH");
  await api("/messages", { conversationId: "direct-xia", text: "PRIVATE_SEED_MARKER" });
  for (let index = 0; index < 22; index++) await api("/messages", { conversationId: "weekend", text: `限定上下文-${index}` });
  const body = { conversationId: "weekend", text: "@Corn GATEWAY_CONTEXT_TEST", requestId: "gateway-retry" };
  const sent = await api("/messages", body);
  assert.equal((await api("/messages", body)).data.id, sent.data.id);
  await eventually(() => replies(sent.data.id).length === 1);
  assert.equal(replies(sent.data.id)[0].text, "模型完整回复 🌿");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].authorization, "Bearer test-only-secret");
  assert.equal(calls[0].url, "/v1/chat/completions?token=secret-url-token");
  assert.equal(calls[0].body.model, "mock-chat-model");
  assert.equal(calls[0].body.stream, true);
  assert.equal(calls[0].body.messages.filter(message => message.content.includes("[消息元数据")).length, 20);
  assert.equal(calls[0].body.messages[0].role, "system");
  assert(!calls[0].body.messages[0].content.includes("Soul 测试"), "private Soul must not enter a group model request");
  assert(calls[0].body.messages[0].content.includes("禁止引用"));
  const requestContext = JSON.stringify(calls[0].body.messages);
  assert(requestContext.includes("[肖彤宇]"));
  assert(!requestContext.includes("PRIVATE_SEED_MARKER"));
  assert(!requestContext.includes("限定上下文-0"));
  const health = await api("/health");
  assert.equal(health.data.provider, "openai-compatible");
  const exposed = JSON.stringify({ health: health.data, snapshot: server.snapshot("me") });
  assert(!exposed.includes("test-only-secret") && !exposed.includes("secret-url-token"));

  const failed = await api("/messages", { conversationId: "weekend", text: "@Corn FAIL_GATEWAY" });
  await eventually(() => replies(failed.data.id).length === 1);
  assert.match(replies(failed.data.id)[0].text, /模型服务连接暂时中断|超过了处理时限/);
  assert(server.snapshot("me").avatarEvents?.some(event => event.runId === `reply-${failed.data.id}-corn` && event.type === "failed"));
  assert(!server.snapshot("me").avatarEvents?.some(event => event.runId === `reply-${failed.data.id}-corn` && event.type === "completed"));
  const cancelled = await api("/messages", { conversationId: "weekend", text: "@Corn REMOVE_INFLIGHT" });
  await eventually(() => Boolean(heldResponse));
  assert(Object.keys(JSON.parse(readFileSync(dataFile, "utf8")).pendingAgentReplies).includes(`reply-${cancelled.data.id}-corn`));
  await api("/conversations/weekend/members", { principalId: "corn", action: "remove" });
  await api("/conversations/weekend/members", { principalId: "corn", action: "add" });
  heldResponse!.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "不应发送" } }] }));
  await new Promise(done => setTimeout(done, 100));
  assert.equal(replies(cancelled.data.id).length, 0);
  assert(!server.snapshot("me").avatarActivities?.some(activity => activity.runId === `reply-${cancelled.data.id}-corn`));
  assert(!server.snapshot("me").avatarEvents?.some(event => event.runId === `reply-${cancelled.data.id}-corn` && event.type === "expression"));
  const timedOut = await api("/messages", { conversationId: "weekend", text: "@Corn TIMEOUT_GATEWAY" });
  await eventually(() => replies(timedOut.data.id).length === 1);
  assert.match(replies(timedOut.data.id)[0].text, /模型服务长时间没有返回内容.*已自动重试/);
  await server.close();
  const callCount = calls.length;
  restarted = createMewaServer({ auth: false, dataFile, provider: config });
  await new Promise(done => setTimeout(done, 1_600));
  assert.equal(calls.length, callCount);
  assert.deepEqual(restarted.snapshot("me").avatarEvents, []);
  assert.deepEqual(restarted.snapshot("me").avatarActivities, []);
  assert.equal(restarted.snapshot("me").messages.filter(message => message.replyToId === sent.data.id).length, 1);
  assert.equal(restarted.snapshot("me").messages.filter(message => message.replyToId === cancelled.data.id).length, 0);
});

test("replying snapshots stay scoped to membership, deduplicate agents, and clear on completion or removal", async t => {
  const held = new Map<string, ServerResponse>();
  const gateway = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => body += chunk.toString());
    req.on("end", () => {
      const messages = JSON.parse(body).messages as { content: string }[];
      held.set(messages.at(-1)!.content, res);
    });
  });
  await new Promise<void>(done => gateway.listen(0, "127.0.0.1", done));
  const address = gateway.address();
  assert(address && typeof address !== "string");
  const { api, base, server, cleanup } = await fixture(false, {
    baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "test-only-key", model: "test-model", timeoutMs: 10_000,
  });
  const mine: SnapshotEvent[] = [];
  const theirs: SnapshotEvent[] = [];
  const sockets = [new WebSocket(`${base.replace("http:", "ws:")}/ws?actorId=me`), new WebSocket(`${base.replace("http:", "ws:")}/ws?actorId=xia`)];
  sockets[0].on("message", raw => mine.push(JSON.parse(raw.toString())));
  sockets[1].on("message", raw => theirs.push(JSON.parse(raw.toString())));
  t.after(async () => {
    sockets.forEach(socket => socket.close());
    await cleanup();
    gateway.closeAllConnections();
    await new Promise<void>(done => gateway.close(() => done()));
  });
  await Promise.all(sockets.map(socket => new Promise<void>((done, reject) => { socket.once("open", done); socket.once("error", reject); })));
  const eventually = async (check: () => boolean) => {
    const deadline = Date.now() + 5_000;
    while (!check()) {
      assert(Date.now() < deadline, "replying state did not update within the test deadline");
      await new Promise(done => setTimeout(done, 20));
    }
  };
  const pending = (actorId: string, conversationId: string) => server.snapshot(actorId).replying?.find(item => item.conversationId === conversationId)?.principalIds ?? [];
  const first = await api("/messages", { conversationId: "direct-corn", text: "PRIVATE_PENDING_ONE" });
  const second = await api("/messages", { conversationId: "direct-corn", text: "PRIVATE_PENDING_TWO" });
  assert.deepEqual(pending("me", "direct-corn"), ["corn"]);
  assert.deepEqual(pending("xia", "direct-corn"), []);
  const shared = await api("/messages", { conversationId: "weekend", text: "@Corn @Milo SHARED_PENDING" });
  assert.deepEqual(pending("me", "weekend"), ["corn", "milo"]);
  assert.deepEqual(pending("xia", "weekend"), ["corn", "milo"]);
  assert.deepEqual(pending("chen", "weekend"), []);
  await eventually(() => mine.some(event => event.data.replying?.some(item => item.conversationId === "weekend" && item.principalIds.length === 2)));
  assert(theirs.every(event => !event.data.replying?.some(item => item.conversationId === "direct-corn")));
  assert(theirs.every(event => !JSON.stringify(event).includes("PRIVATE_PENDING")));
  assert(server.snapshot("me").replying?.every(item => Object.keys(item).sort().join(",") === "conversationId,principalIds"));

  await api("/conversations/weekend/members", { principalId: "corn", action: "remove" });
  assert.deepEqual(pending("me", "weekend"), ["milo"]);
  assert.deepEqual(pending("xia", "weekend"), ["milo"]);
  await eventually(() => theirs.at(-1)?.data.replying?.find(item => item.conversationId === "weekend")?.principalIds.join(",") === "milo");
  await api("/conversations/weekend/members", { principalId: "corn", action: "add" });
  assert.deepEqual(pending("me", "weekend"), ["milo"]);
  await eventually(() => held.size === 3);
  const finish = (marker: string) => {
    const entry = [...held].find(([content]) => content.includes(marker));
    assert(entry, `missing held response for ${marker}`);
    entry[1].setHeader("content-type", "application/json");
    entry[1].end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "完整回复" } }] }));
  };
  finish("PRIVATE_PENDING_ONE");
  await eventually(() => server.snapshot("me").messages.some(item => item.replyToId === first.data.id));
  assert.deepEqual(pending("me", "direct-corn"), ["corn"]);
  finish("PRIVATE_PENDING_TWO");
  finish("SHARED_PENDING");
  await eventually(() => server.snapshot("me").replying?.length === 0);
  await eventually(() => mine.at(-1)?.data.replying?.length === 0 && theirs.at(-1)?.data.replying?.length === 0);
  assert.equal(server.snapshot("me").messages.filter(item => item.replyToId === second.data.id).length, 1);
  assert.deepEqual(server.snapshot("me").messages.filter(item => item.replyToId === shared.data.id).map(item => item.senderId), ["milo"]);
});

test("avatar lifecycle and single-play tool events stay within the conversation, including from the agent's owner", async t => {
  let firstReceived = false, secondReceived = false;
  let releaseExpression!: () => void, releaseAnswer!: () => void;
  const firstGate = new Promise<void>(done => { releaseExpression = done; });
  const secondGate = new Promise<void>(done => { releaseAnswer = done; });
  const gateway = createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", async () => {
      const body = JSON.parse(raw);
      const toolReply = body.messages.some((message: { role: string }) => message.role === "tool");
      if (toolReply) { secondReceived = true; await secondGate; }
      else { firstReceived = true; await firstGate; }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [toolReply
        ? { finish_reason: "stop", message: { content: "一句完整的回复。" } }
        : { finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "private-expression", type: "function", function: { name: "display_expression", arguments: '{"state":"burst"}' } }] } },
      ] }));
    });
  });
  await new Promise<void>(done => gateway.listen(0, "127.0.0.1", done));
  const address = gateway.address();
  assert(address && typeof address !== "string");
  const { server, api, base, cleanup, dataFile } = await fixture(false, { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "avatar-tests-only", model: "test" });
  const snapshots: Bootstrap[] = [];
  const ws = new WebSocket(`${base.replace("http:", "ws:")}/ws?actorId=xia`);
  ws.on("message", raw => snapshots.push(JSON.parse(raw.toString()).data));
  await new Promise<void>((done, reject) => { ws.once("open", done); ws.once("error", reject); });
  t.after(async () => { releaseExpression(); releaseAnswer(); ws.terminate(); await cleanup(); gateway.closeAllConnections(); await new Promise<void>(done => gateway.close(() => done())); });
  const eventually = async (condition: () => boolean) => {
    const deadline = Date.now() + 5_000;
    while (!condition()) { assert(Date.now() < deadline, "avatar state did not arrive"); await new Promise(done => setTimeout(done, 10)); }
  };
  const chat = await api("/conversations", { actorId: "xia", kind: "direct", memberIds: ["corn"] });
  assert.equal(chat.status, 201);
  const sent = await api("/messages", { actorId: "xia", conversationId: chat.data.id, text: "请用表情庆祝 PRIVATE_AVATAR_EVENT" });
  assert.equal(sent.status, 201);
  const runId = `reply-${sent.data.id}-corn`;
  assert.equal(server.snapshot("xia").avatarActivities?.find(activity => activity.runId === runId)?.phase, "queued");
  await eventually(() => firstReceived);
  assert.equal(server.snapshot("xia").avatarActivities?.find(activity => activity.runId === runId)?.phase, "thinking");
  assert.equal(server.snapshot("xia").agentActivities?.find(activity => activity.id === runId)?.phase, "thinking");
  assert(!server.snapshot("me").agentActivities?.some(activity => activity.id === runId), "runtime presence must not reveal another owner private conversation");
  assert(!server.snapshot("me").avatarActivities?.some(activity => activity.runId === runId), "owning Corn does not grant access to Xia's private run");
  releaseExpression();
  await eventually(() => secondReceived);
  const event = server.snapshot("xia").avatarEvents?.find(event => event.runId === runId && event.type === "expression");
  assert(event);
  assert.equal(event.state, "burst");
  assert.equal(Date.parse(event.expiresAt) - Date.parse(event.createdAt), 2_600);
  assert.deepEqual(server.snapshot("xia").avatarEvents?.find(item => item.id === event.id), event, "snapshots must not replay or extend a one-shot expression");
  assert(!server.snapshot("me").avatarEvents?.some(item => item.runId === runId));
  const progress = server.snapshot("xia").agentActivities?.find(activity => activity.id === runId);
  assert.equal(progress?.tools[0]?.name, "display_expression");
  assert.equal(progress?.tools[0]?.status, "completed");
  assert.equal(progress?.phase, "thinking");
  assert(!server.snapshot("chen").avatarEvents?.some(item => item.runId === runId));
  releaseAnswer();
  await eventually(() => !!server.snapshot("xia").messages.find(message => message.id === runId));
  await eventually(() => snapshots.some(data => data.avatarActivities?.some(activity => activity.runId === runId && activity.phase === "responding")));
  assert(snapshots.some(data => data.avatarActivities?.some(activity => activity.runId === runId && activity.phase === "tool")));
  assert(!server.snapshot("xia").avatarActivities?.some(activity => activity.runId === runId));
  assert(server.snapshot("xia").avatarEvents?.some(item => item.runId === runId && item.type === "completed"));
  assert.equal(server.snapshot("xia").messages.find(message => message.id === runId)?.text, "一句完整的回复。");
  assert.equal(server.snapshot("xia").agentActivities?.find(activity => activity.id === runId)?.phase, "completed");
  assert(snapshots.some(data => data.agentActivities?.some(activity => activity.id === runId && activity.phase === "tool" && activity.toolName === "display_expression")));
  assert.equal((await api("/agents/corn/status?actorId=xia")).status, 403);
  assert.equal((await api("/agents/corn/status?actorId=me")).status, 200);
  const persisted = readFileSync(dataFile, "utf8");
  assert(!persisted.includes("private-expression"));
  assert(!persisted.includes('"avatarEvents"'));
});

test("deleting a message cancels avatar activity and blocks a late expression and answer", async t => {
  let arrived = false, release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const gateway = createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      arrived = true;
      await gate;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ id: "too-late", type: "function", function: { name: "display_expression", arguments: '{"state":"wink"}' } }] } }] }));
    });
  });
  await new Promise<void>(done => gateway.listen(0, "127.0.0.1", done));
  const address = gateway.address();
  assert(address && typeof address !== "string");
  const { server, api, cleanup } = await fixture(false, { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "avatar-tests-only", model: "test" });
  t.after(async () => { release(); await cleanup(); gateway.closeAllConnections(); await new Promise<void>(done => gateway.close(() => done())); });
  const sent = await api("/messages", { conversationId: "direct-corn", text: "CANCEL_AVATAR" });
  const runId = `reply-${sent.data.id}-corn`;
  const deadline = Date.now() + 5_000;
  while (!arrived) { assert(Date.now() < deadline); await new Promise(done => setTimeout(done, 10)); }
  assert.equal((await api(`/messages/${sent.data.id}`, { actorId: "me" }, "DELETE")).status, 200);
  release();
  await new Promise(done => setTimeout(done, 30));
  const snapshot = server.snapshot("me");
  assert(!snapshot.avatarActivities?.some(activity => activity.runId === runId));
  assert(!snapshot.agentActivities?.some(activity => activity.id === runId), "deleted source must hide current and recent presence");
  assert(snapshot.avatarEvents?.some(event => event.runId === runId && event.type === "cancelled"));
  assert(!snapshot.avatarEvents?.some(event => event.runId === runId && event.type === "expression"));
  assert(!snapshot.messages.some(message => message.id === runId));
});

test("a fresh follow-up while thinking notifies once for 2200ms without replay on retries or recovery", async t => {
  let requests = 0;
  const gateway = createServer((req, _res) => { req.resume(); req.on("end", () => { requests++; }); });
  await new Promise<void>(done => gateway.listen(0, "127.0.0.1", done));
  const address = gateway.address();
  assert(address && typeof address !== "string");
  const config = { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "notify-tests-only", model: "test", timeoutMs: 10_000 };
  const { server, api, dataFile, cleanup } = await fixture(false, config);
  let restarted: ReturnType<typeof createMewaServer> | undefined;
  t.after(async () => { if (restarted) await restarted.close(); await cleanup(); gateway.closeAllConnections(); await new Promise<void>(done => gateway.close(() => done())); });
  const first = await api("/messages", { conversationId: "direct-corn", text: "Think while I prepare a follow-up" });
  const firstRun = `reply-${first.data.id}-corn`;
  assert(!server.snapshot("me").avatarEvents?.some(event => event.runId === firstRun && event.type === "notify"));
  const deadline = Date.now() + 5_000;
  while (!requests) { assert(Date.now() < deadline); await new Promise(done => setTimeout(done, 10)); }
  assert.equal(server.snapshot("me").avatarActivities?.find(activity => activity.runId === firstRun)?.phase, "thinking");
  const body = { conversationId: "direct-corn", text: "One more thing", requestId: "fresh-follow-up" };
  const second = await api("/messages", body);
  const secondRun = `reply-${second.data.id}-corn`;
  const events = server.snapshot("me").avatarEvents?.filter(event => event.type === "notify") ?? [];
  assert.equal(events.length, 1);
  assert.equal(events[0].runId, secondRun);
  assert.equal(Date.parse(events[0].expiresAt) - Date.parse(events[0].createdAt), 2_200);
  assert.equal((await api("/messages", body)).data.id, second.data.id);
  assert.deepEqual(server.snapshot("me").avatarEvents?.filter(event => event.type === "notify"), events);
  assert(!server.snapshot("xia").avatarEvents?.some(event => event.id === events[0].id));
  const other = await api("/messages", { conversationId: "weekend", text: "@Corn Separate conversation" });
  assert(!server.snapshot("me").avatarEvents?.some(event => event.runId === `reply-${other.data.id}-corn` && event.type === "notify"));
  await server.close();
  restarted = createMewaServer({ auth: false, dataFile, provider: config });
  assert(restarted.snapshot("me").avatarActivities?.some(activity => activity.runId === firstRun));
  assert(restarted.snapshot("me").avatarActivities?.some(activity => activity.runId === secondRun));
  assert.deepEqual(restarted.snapshot("me").avatarEvents, []);
});
