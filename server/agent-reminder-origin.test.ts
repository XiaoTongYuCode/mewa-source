import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createMewaServer } from "./app.js";

const answer = (content: string) => ({ choices: [{ finish_reason: "stop", message: { content } }] });
const scheduleInput = (title: string) => ({ title, prompt: `提醒我${title}`, schedule: { kind: "once", runAt: new Date(Date.now() + 3_600_000).toISOString(), timezone: "UTC" } });
const toolCall = (name: string, args: unknown) => ({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: name, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
function wakeEvent(body: any) {
  const message = body.messages.find((item: any) => item.role === "user" && item.content?.startsWith("唤醒事件数据"));
  return message ? JSON.parse(message.content.slice(message.content.indexOf("{"))) : undefined;
}

async function fixture(t: TestContext, respond: (body: any) => unknown) {
  const directory = mkdtempSync(join(tmpdir(), "mewa-reminder-origin-")), dataFile = join(directory, "db.json");
  const failures: string[] = [];
  let now = Date.now(), server: ReturnType<typeof createMewaServer> | undefined, base = "";
  const gateway = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(respond(JSON.parse(raw))));
    } catch (error) { failures.push(String(error)); res.statusCode = 500; res.end("Controlled model assertion failed"); }
  });
  t.after(async () => {
    await server?.close(); gateway.closeAllConnections();
    if (gateway.listening) await new Promise<void>(resolve => gateway.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
    assert.deepEqual(failures, []);
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address(); assert(address && typeof address !== "string");
  const open = async () => {
    server = createMewaServer({ auth: false, dataFile, wakeNow: () => now, provider: { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "test", model: "reminder-origin-test" } });
    await new Promise<void>(resolve => server!.httpServer.listen(0, "127.0.0.1", resolve));
    const local = server.httpServer.address(); assert(local && typeof local !== "string");
    base = `http://127.0.0.1:${local.port}/api`;
  };
  await open();
  const api = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = await response.json() as any;
    assert(response.ok, `${response.status}: ${JSON.stringify(data)}`);
    return data;
  };
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 6_000;
    while (!condition()) { assert.equal(failures.length, 0, failures.join("; ")); assert(Date.now() < deadline, "expected app state did not arrive"); await new Promise(resolve => setTimeout(resolve, 20)); }
  };
  return {
    api, until, get server() { return server!; }, stored: () => JSON.parse(readFileSync(dataFile, "utf8")),
    async drain() { now += 1_000; await server!.agentWakes!.tick(false); },
    async restart(edit: (state: any) => void) { await server!.close(); const state = JSON.parse(readFileSync(dataFile, "utf8")); edit(state); writeFileSync(dataFile, JSON.stringify(state)); await open(); },
  };
}

test("reacting to a scheduled delivery cannot borrow an unrelated preceding owner message to create another reminder", async t => {
  let denied = false;
  const f = await fixture(t, body => {
    const event = wakeEvent(body);
    if (!event) return answer("你好，今天过得怎么样？");
    if (event.kind === "schedule") return answer("现在是虚构花园检查时间。");
    assert.equal(event.kind, "reaction");
    assert.equal(event.data?.ownerRequest, undefined, "proactive delivery is not a reply to the preceding greeting");
    assert(!body.tools.some((tool: any) => tool.function.name === "create_schedule"));
    const result = body.messages.find((message: any) => message.role === "tool" && message.tool_call_id === "create_schedule");
    if (!result) return toolCall("create_schedule", scheduleInput("不相关的新提醒"));
    assert(JSON.parse(result.content).error); denied = true;
    return answer("没有创建新的提醒。");
  });
  const scheduled = await f.api("/agents/corn/schedules?actorId=me", scheduleInput("虚构花园检查"));
  const schedule = scheduled.schedules[0];
  const greeting = await f.api("/messages", { actorId: "me", conversationId: "direct-corn", text: "你好，今天只是来打个招呼。" });
  await f.until(() => f.server.snapshot("me").messages.some(message => message.id === `reply-${greeting.id}-corn`));
  await f.api(`/agents/corn/schedules/${schedule.id}/run?actorId=me`, { revision: schedule.revision });
  await f.drain();
  await f.until(() => f.server.snapshot("me").messages.some(message => message.text === "现在是虚构花园检查时间。"));
  const target = f.server.snapshot("me").messages.find(message => message.text === "现在是虚构花园检查时间。")!;
  assert.equal(target.replyToId, undefined);
  await f.api("/reactions", { actorId: "me", messageId: target.id, emoji: "👍" }); await f.drain();
  await f.until(() => denied && f.server.snapshot("me").messages.some(message => message.text === "没有创建新的提醒。"));
  const state = f.stored().agentWorkspaces.corn;
  assert.equal(state.schedules.length, 1);
  assert.equal(state.schedules[0].id, schedule.id);
  assert.equal(state.toolResults[`request:${greeting.id}:create_schedule`], undefined);
});

test("a legacy foreground reply keeps its verifiable original request when replyToId is absent", async t => {
  let requestId = "", created = false;
  const f = await fixture(t, body => {
    const event = wakeEvent(body);
    if (!event) return answer("按你的原请求安排这次虚构花园提醒。");
    assert.equal(event.kind, "reaction");
    assert.equal(event.data.ownerRequest.id, requestId);
    assert.equal(event.data.ownerRequest.text, "一小时后提醒我检查虚构花园。");
    assert(body.tools.some((tool: any) => tool.function.name === "create_schedule"));
    const result = body.messages.find((message: any) => message.role === "tool" && message.tool_call_id === "create_schedule");
    if (!result) return toolCall("create_schedule", scheduleInput("虚构花园检查"));
    assert.equal(JSON.parse(result.content).created, true); created = true;
    return answer("提醒已设置。");
  });
  const request = await f.api("/messages", { actorId: "me", conversationId: "direct-corn", text: "一小时后提醒我检查虚构花园。" }); requestId = request.id;
  const targetId = `reply-${requestId}-corn`;
  await f.until(() => f.server.snapshot("me").messages.some(message => message.id === targetId));
  await f.restart(state => {
    const target = state.messages.find((message: any) => message.id === targetId);
    delete target.replyToId;
    // A legacy asynchronous reply can follow a newer owner turn. Ordering alone
    // must not replace its verifiable request association.
    state.messages.splice(state.messages.indexOf(target), 0, { id: "unrelated-greeting", conversationId: "direct-corn", senderId: "me", text: "顺便打个招呼。", createdAt: target.createdAt, reactions: {} });
  });
  await f.api("/reactions", { actorId: "me", messageId: targetId, emoji: "👍" }); await f.drain();
  await f.until(() => created && f.server.snapshot("me").messages.some(message => message.text === "提醒已设置。"));
  const state = f.stored().agentWorkspaces.corn;
  assert.equal(state.schedules.length, 1);
  assert.equal(state.schedules[0].sourceMessageId, requestId);
  assert.equal(state.toolResults["request:unrelated-greeting:create_schedule"], undefined);
});
