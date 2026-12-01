import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import test, { type TestContext } from "node:test";
import { createMewaServer } from "./app.js";
import { createAttachmentStore } from "./attachments.js";
import { estimateContextTokens, LOW_DETAIL_IMAGE_BUDGET } from "./agent-context.js";
import type { Database } from "./seed.js";

type ContentBlock = { type: string; text?: string; image_url?: { url: string; detail?: string } };
type RequestBody = { messages: { role: string; content: string | ContentBlock[] }[]; tools: unknown[] };
const final = { choices: [{ finish_reason: "stop", message: { content: "已收到你提供的附件。" } }] };
const pixels = (request: RequestBody) => request.messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === "image_url") : []);

// A valid PNG with deterministic, poorly compressible RGB pixels exercises the
// real attachment path without depending on image-generation libraries.
function png() {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]); let crc = 0xffffffff;
    for (const byte of body) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
    const size = Buffer.alloc(4); size.writeUInt32BE(data.length); const checksum = Buffer.alloc(4); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([size, body, checksum]);
  };
  const width = 256, height = 256, raw = Buffer.alloc(height * (1 + width * 3)); let state = 0x12345678;
  for (let y = 0; y < height; y++) for (let x = 1; x <= width * 3; x++) { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; raw[y * (1 + width * 3) + x] = state & 255; }
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

async function fixture(t: TestContext, options: { demo?: boolean; history?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "mewa-context-media-")), dataFile = join(directory, "db.json");
  const requests: RequestBody[] = [];
  const gateway = createServer(async (req, res) => {
    // Decode across chunk boundaries: a large image request can split a UTF-8
    // character in the surrounding prompt, changing both content and estimates.
    req.setEncoding("utf8");
    let raw = ""; for await (const part of req) raw += part;
    requests.push(JSON.parse(raw)); res.setHeader("content-type", "application/json"); res.end(JSON.stringify(final));
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address(); assert(address && typeof address !== "string");
  let code = "", cookie = "", base = "";
  const config = { dataFile, provider: { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "isolated-media-tests", model: "media-tests", contextInputTokens: 32_000 },
    auth: options.demo ? false as const : { secret: "isolated-media-test-secret-at-least-32-characters", sendCode: async (_email: string, value: string) => { code = value; } },
    fileStoreFactory: (_scope: "attachments" | "avatars", limits: Parameters<typeof createAttachmentStore>[0]) => createAttachmentStore(limits) };
  let server = createMewaServer(config);
  const listen = async () => { await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve)); const address = server.httpServer.address(); assert(address && typeof address !== "string"); base = `http://127.0.0.1:${address.port}`; };
  await listen();
  t.after(async () => { await server.close(); gateway.closeAllConnections(); await new Promise<void>(resolve => gateway.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(`${base}/api${path}`, { method: body === undefined ? "GET" : "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, headers: response.headers, data: await response.json() as any };
  };
  let ownerId = "me", agentId = "corn", conversationId = "direct-corn";
  if (!options.demo) {
    const challenge = await api("/auth/code", { email: "media-fixture@example.test" }); assert.equal(challenge.status, 200);
    const verify = await api("/auth/verify", { challengeId: challenge.data.challengeId, code }); assert.equal(verify.status, 200);
    cookie = verify.headers.get("set-cookie")!.split(";", 1)[0];
    const onboard = await api("/auth/onboard", { name: "Media Test", avatar: "/avatars/onboard-1.svg", agent: { name: "Media Agent", avatar: "/avatars/corn.png" } }); assert.equal(onboard.status, 200);
    const bootstrap = (await api("/bootstrap")).data;
    ownerId = bootstrap.principals.find((person: { kind: string }) => person.kind === "human").id;
    agentId = bootstrap.principals.find((person: { kind: string }) => person.kind === "agent").id;
    conversationId = bootstrap.conversations[0].id;
  }
  if (options.history) {
    await server.close();
    const data = JSON.parse(readFileSync(dataFile, "utf8")) as Database;
    for (let index = 0; index < 24; index++) data.messages.push({ id: `media-old-${index}`, conversationId, senderId: agentId, text: `旧消息${index} ` + "旧的附属背景。".repeat(550), createdAt: new Date(Date.UTC(2026, 9, 8, 12, index)).toISOString(), reactions: {} });
    writeFileSync(dataFile, JSON.stringify(data)); server = createMewaServer(config); await listen();
  }
  const send = async (attachment: { name: string; url: string; type: "image" | "file" }) => {
    const sent = await api("/messages", { actorId: ownerId, conversationId, text: "请查看这个附件，只根据实际读取到的内容回答。", attachment }); assert.equal(sent.status, 201);
    const deadline = Date.now() + 8000;
    while (!server.snapshot(ownerId).messages.some(message => message.id === `reply-${sent.data.id}-${agentId}`)) { assert(Date.now() < deadline, "media reply was not delivered"); await new Promise(resolve => setTimeout(resolve, 15)); }
    return sent.data;
  };
  return { api, send, requests, dataFile, conversationId, agentId, download: (url: string) => fetch(`${base}${url}`, { headers: { Cookie: cookie } }) };
}

test("stored PNG source reaches the model as actual pixels and survives context trimming with a fixed image reserve", async t => {
  const f = await fixture(t, { history: true });
  const bytes = png(), dataUrl = `data:image/png;base64,${bytes.toString("base64")}`;
  assert(dataUrl.length > 200_000);
  const message = await f.send({ name: "actual-rgb.png", type: "image", url: dataUrl });
  assert.match(message.attachment.url, /^\/api\/attachments\/[a-f0-9]{32}$/);
  assert.equal(message.attachment.type, "image");
  const file = await f.download(message.attachment.url); assert.equal(file.status, 200); assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
  assert(!readFileSync(f.dataFile, "utf8").includes(dataUrl), "attachment transport bytes must be stored separately from chat state");
  assert.equal(f.requests.length, 1);
  const request = f.requests[0], image = pixels(request);
  assert.deepEqual(image, [{ type: "image_url", image_url: { url: dataUrl, detail: "low" } }]);
  const source = request.messages.find(item => Array.isArray(item.content) && item.content.some(block => block.text?.includes(`"message_id":"${message.id}"`)));
  assert(source && Array.isArray(source.content)); assert(source.content.some(block => block.type === "image_url"));
  const context = await f.api(`/agents/${f.agentId}/context`); assert.equal(context.status, 200);
  const metric = context.data.contexts.find((item: { conversationId: string }) => item.conversationId === f.conversationId);
  assert(metric.omittedMessages > 0, "old context should be trimmed instead of discarding the current image source");
  assert(metric.estimatedInputTokens < 32_000);
  const smallTransport = structuredClone(request);
  for (const message of smallTransport.messages) if (Array.isArray(message.content)) for (const block of message.content) if (block.image_url) block.image_url.url = "data:image/png;base64,eA==";
  assert.equal(estimateContextTokens(request), estimateContextTokens(smallTransport), "transport byte length must not be counted as text tokens");
  const withoutPixels = structuredClone(request);
  for (const message of withoutPixels.messages) if (Array.isArray(message.content)) message.content = message.content.filter(block => block.type !== "image_url");
  assert(estimateContextTokens(request) - estimateContextTokens(withoutPixels) >= LOW_DETAIL_IMAGE_BUDGET);
  assert.equal(metric.estimatedInputTokens, estimateContextTokens({ messages: request.messages, tools: request.tools }) + request.messages.length * 12 + 256);
});

test("uploaded non-image bytes disguised as PNG are stored as files and never advertised as seen pixels", async t => {
  const f = await fixture(t);
  const sent = await f.send({ name: "fake.png", type: "image", url: `data:image/png;base64,${Buffer.from("NOT_AN_IMAGE_PRIVATE_TEXT").toString("base64")}` });
  assert.equal(sent.attachment.type, "file"); assert.match(sent.attachment.url, /^\/api\/attachments\//);
  assert.equal(pixels(f.requests[0]).length, 0);
  assert(!JSON.stringify(f.requests).includes("NOT_AN_IMAGE_PRIVATE_TEXT"));
});

test("an external HTTPS attachment is never fetched or represented to the model as locally verified pixels", async t => {
  const f = await fixture(t);
  const remoteUrl = "https://media-context-fixture.invalid/private-image.png";
  const originalFetch = globalThis.fetch; let remoteFetches = 0;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === remoteUrl) { remoteFetches++; throw new Error("remote media fetch is forbidden in this fixture"); }
    return originalFetch(input, init);
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const sent = await f.send({ name: "unverified.png", type: "image", url: remoteUrl });
  assert.equal(sent.attachment.url, remoteUrl);
  assert.equal(remoteFetches, 0); assert.equal(pixels(f.requests[0]).length, 0);
});

test("demo raw data URLs cannot bypass image byte validation", async t => {
  const f = await fixture(t, { demo: true });
  await f.send({ name: "fake.png", type: "image", url: `data:image/png;base64,${Buffer.from("DEMO_NOT_A_REAL_IMAGE").toString("base64")}` });
  assert.equal(pixels(f.requests[0]).length, 0);
});
