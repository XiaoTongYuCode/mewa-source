import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMewaServer } from "./app.js";
import { connectorWebhookSigningPayload } from "./connector-webhooks.js";
import type { Message } from "../src/types.js";

const tool = (name: string, args: unknown) => ({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: `${name}-call`, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
const answer = (content: string) => ({ choices: [{ finish_reason: "stop", message: { content } }] });
async function fixture(t: TestContext, respond: (body: any) => unknown | Promise<unknown>, wakeNow?: () => number, separateProactive = false) {
  const directory = mkdtempSync(join(tmpdir(), "mewa-wake-integration-"));
  const gateway = createServer(async (req, res) => {
    let body = ""; for await (const part of req) body += part;
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify(await respond(JSON.parse(body))));
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address(); assert(address && typeof address !== "string");
  const server = createMewaServer({ auth: false, dataFile: join(directory, "db.json"), wakeNow,
    provider: { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "isolated-test", model: "test" },
    ...(separateProactive ? { proactiveProvider: { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "proactive-isolated-test", model: "proactive-test" } } : {}),
  });
  await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  const appAddress = server.httpServer.address(); assert(appAddress && typeof appAddress !== "string");
  t.after(async () => { await server.close(); gateway.closeAllConnections(); await new Promise<void>(resolve => gateway.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const api = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST", headers: Record<string, string> = {}) => {
    const res = await fetch(`http://127.0.0.1:${appAddress.port}/api${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, data: await res.json() as any };
  };
  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!check()) { assert(Date.now() < deadline, "condition not reached"); await new Promise(resolve => setTimeout(resolve, 20)); }
  };
  return { server, api, until, stored: () => JSON.parse(readFileSync(server.dataFile, "utf8")) };
}

test('the app routes direct replies and requested proactive checks to separate models', async t => {
  const models: string[] = [];
  const f = await fixture(t, body => {
    models.push(body.model);
    return body.model === 'proactive-test'
      ? tool('finish_without_reply', { reason: '检查完成，没有需要打扰的新信息' })
      : answer('已收到。');
  }, undefined, true);
  const sent = await f.api('/messages', { actorId: 'me', conversationId: 'direct-corn', text: '你好' });
  assert.equal(sent.status, 201);
  await f.until(() => f.server.snapshot('me').messages.some(m => m.id === `reply-${sent.data.id}-corn`));
  assert.deepEqual(models, ['test']);
  assert.equal((await f.api('/agents/corn/proactivity?actorId=me')).data.modelConfigured, true);
  assert.equal((await f.api('/agents/corn/ideas/refresh', { actorId: 'me', requestId: 'separate-models' })).status, 202);
  await f.until(() => !!f.stored().agentWakes?.events.some((e: any) => e.ideasOnly && e.status === 'quiet'));
  assert.deepEqual(models, ['test', 'proactive-test']);
});

test("normal social messages can receive an actual persisted reaction without a duplicate empty bubble", async t => {
  let target = "";
  const f = await fixture(t, body => {
    if (body.messages.some((m: any) => m.role === "tool" && m.tool_call_id === "react_to_message-call")) return tool("finish_without_reply", { reason: "已用表情回应感谢" });
    const message = body.messages.filter((m: any) => m.role === "user").at(-1).content;
    target = JSON.parse(message.match(/\{[^\n]*"message_id"[^\n]*\}/)[0]).message_id;
    return tool("react_to_message", { message_id: target, emoji: "❤️" });
  });
  const sent = await f.api("/messages", { actorId: "me", conversationId: "direct-corn", text: "谢谢啦" });
  assert.equal(sent.status, 201);
  await f.until(() => !!f.server.snapshot("me").messages.find(m => m.id === sent.data.id)?.reactions["❤️"]?.includes("corn") && !Object.keys(f.stored().pendingAgentReplies).length);
  assert.equal(target, sent.data.id);
  assert(!f.server.snapshot("me").messages.some(m => m.id === `reply-${sent.data.id}-corn`));
  const saved = f.stored();
  assert(saved.socialActions[`reply-${sent.data.id}-corn`].reacted);
});

test('idea refresh saves reviewed choices quietly, isolates owners and explains a billing hold', async t => {
  let ownerMessage = '', runs = 0;
  const f = await fixture(t, body => {
    if (body.tools.some((tool: any) => tool.function.name === 'submit_idea_review'))
      return tool('submit_idea_review', { verdict: 'idea', reason: '有真实聊天依据，留作可选下一步', message: '', sourceUrls: [] });
    assert.match(body.messages[0].content, /安静整理主人的点子页/);
    assert(!body.tools.some((tool: any) => ['begin_private_work', 'run_code', 'start_background_task', 'create_schedule', 'web_search'].includes(tool.function.name)));
    const results = body.messages.filter((m: any) => m.role === 'tool');
    if (!results.length) {
      runs++;
      ownerMessage = JSON.parse(body.messages[1].content).history.find((m: any) => m.role === 'owner').id;
      return tool('list_ideas', {});
    }
    if (results.length === 1) return tool('save_idea', {
      topicKey: 'a-real-next-step', title: '把聊过的安排整理成可选清单', summary: '用已有私聊整理你可以选择的下一步',
      reason: '已有私聊可供整理', nextStep: '按我的聊天内容整理清单', evidence: '基于本人私聊', category: 'life', sourceMessageIds: [ownerMessage],
      assessment: { relevance: 3, value: 2, novelty: 2, confidence: 3, timing: 1 }, notify: false,
    });
    return tool('finish_without_reply', { reason: '已保存一条可选择的建议' });
  });
  const before = f.server.snapshot('me').messages.length;
  assert.equal((await f.api('/agents/corn/ideas/refresh', { actorId: 'xia', requestId: 'foreign' })).status, 403);
  assert.equal((await f.api('/agents/corn/ideas/refresh', { actorId: 'me', requestId: 'one' })).status, 202);
  await f.until(() => !!f.stored().agentWakes?.events.some((e: any) => e.ideasOnly && e.status === 'quiet'));
  const ideas = await f.api('/agents/corn/ideas?actorId=me');
  assert.equal(ideas.data.items.length, 1); assert.equal(ideas.data.attention.status, 'ready');
  assert.equal(f.server.snapshot('me').messages.length, before);
  assert.equal(f.stored().agentWork?.items?.length ?? 0, 0);
  await f.api('/agents/corn/ideas/refresh', { actorId: 'me', requestId: 'two' });
  assert.equal(runs, 1, 'rapid repeated clicks reuse the existing review');
  f.server.agentWakes!.policy('corn').creditBlock = { ownerId: 'me', since: Date.now(), requiredCredits: 30 };
  assert.equal((await f.api('/agents/corn/ideas?actorId=me')).data.attention.status, 'credits');
  assert.equal((await f.api('/agents/corn/ideas/refresh', { actorId: 'me', requestId: 'three' })).data.code, 'CREDIT_INSUFFICIENT');
});

test('a companion reacts to an accepted task bubble, saves the requested file and still sends the actual result', async t => {
  let target = '';
  const f = await fixture(t, body => {
    const results = body.messages.filter((message: any) => message.role === 'tool');
    if (!results.length) {
      assert(body.tools.some((tool: any) => tool.function.name === 'react_to_message'));
      const source = body.messages.filter((message: any) => message.role === 'user').at(-1).content;
      target = JSON.parse(source.match(/\{[^\n]*"message_id"[^\n]*\}/)[0]).message_id;
      return tool('react_to_message', { message_id: target, emoji: '👍' });
    }
    assert(!body.tools.some((tool: any) => tool.function.name === 'finish_without_reply'));
    if (results.length === 1) return tool('write_file', { name: '第一课.py', content: 'print("开始练习")\n', revision: 0 });
    return answer('第一课代码已保存：运行它就能开始练习。');
  });
  const source = await f.api('/messages', { actorId: 'me', conversationId: 'direct-corn', text: '好，给我第一课练习代码' });
  await f.until(() => !Object.keys(f.stored().pendingAgentReplies).length);
  const saved = f.stored();
  assert.equal(target, source.data.id);
  assert.deepEqual(saved.messages.find((message: Message) => message.id === target).reactions['👍'], ['corn']);
  assert.equal(saved.agentWorkspaces.corn.files.find((file: any) => file.name === '第一课.py').content, 'print("开始练习")\n');
  assert(saved.messages.some((message: Message) => message.replyToId === target && message.text.includes('第一课代码已保存')));
  assert.equal(saved.messages.filter((message: Message) => message.id === `reply-${target}-corn-sticker`).length, 0);
});

test("a user reaction wakes the owning companion once and passes the exact signal as data", async t => {
  let calls = 0;
  const f = await fixture(t, body => {
    calls++;
    const eventMessage = body.messages.at(-1).content;
    assert.match(eventMessage, /唤醒事件数据/);
    assert.match(eventMessage, /reaction/);
    assert.match(eventMessage, /🤔/);
    assert(body.tools.some((tool: any) => tool.function.name === "finish_without_reply"));
    assert(!body.tools.some((tool: any) => tool.function.name === "create_schedule"));
    return answer("这一步可以理解为：先确认条件，再开始执行。");
  });
  const original = f.server.snapshot("me").messages.find(m => m.conversationId === "direct-corn" && m.senderId === "corn")!;
  const sent = await f.api("/reactions", { actorId: "me", messageId: original.id, emoji: "🤔" });
  assert.equal(sent.status, 200);
  await f.until(() => f.server.snapshot("me").messages.some(m => m.id.startsWith("reaction-") && m.replyToId === original.id));
  assert.equal(calls, 1);
  await f.server.agentWakes!.tick(false);
  assert.equal(calls, 1);
  await f.api("/reactions", { actorId: "me", messageId: original.id, emoji: "🤔" });
  assert.equal(f.stored().agentWakes.events.length, 1);
  const view = await f.api("/agents/corn/proactivity?actorId=me");
  assert.equal(view.data.events[0].status, "completed");
  assert.equal((await f.api("/agents/corn/proactivity?actorId=xia")).status, 403);
  assert.equal((await f.api("/agents/corn/proactivity", { actorId: "xia", enabled: false }, "PATCH")).status, 403);
});

test("standalone stickers are delivered once and cross-chat reaction targets are rejected", async t => {
  const f = await fixture(t, body => {
    const results = body.messages.filter((m: any) => m.role === "tool");
    if (!results.length) return tool("react_to_message", { message_id: "w2", emoji: "🎉" });
    if (results.length === 1) {
      assert(JSON.parse(results[0].content).error);
      return tool("send_sticker", { emoji: "🎉" });
    }
    return tool("finish_without_reply", { reason: "已用表情庆祝" });
  });
  const before = structuredClone(f.server.snapshot("me").messages.find(m => m.id === "w2")!.reactions);
  const sent = await f.api("/messages", { actorId: "me", conversationId: "direct-corn", text: "太好了，成功啦！" });
  await f.until(() => !Object.keys(f.stored().pendingAgentReplies).length);
  const messages: Message[] = f.server.snapshot("me").messages;
  assert.deepEqual(messages.find(m => m.id === "w2")!.reactions, before);
  assert.equal(messages.filter(m => m.id === `reply-${sent.data.id}-corn-sticker` && m.text === "🎉").length, 1);
  assert(!messages.some(m => !m.text && !m.attachment));
});

const HOOK_NOW = Date.parse("2026-10-12T04:00:00Z");
const hookEvent = (eventId: string) => ({ eventId, type: "build.finished", summary: "持续关注的构建完成，无需采取行动", occurredAt: new Date(HOOK_NOW).toISOString() });
function signedHookHeaders(secret: string, event: ReturnType<typeof hookEvent>) {
  const timestamp = String(Math.floor(HOOK_NOW / 1000));
  return { "X-Mewa-Timestamp": timestamp, "X-Mewa-Signature": `sha256=${createHmac("sha256", secret).update(connectorWebhookSigningPayload(timestamp, event)).digest("hex")}` };
}

test("real app hooks isolate owners, reject spoofed destinations, and wake once without a chat message for a quiet signed event", async t => {
  let calls = 0;
  const f = await fixture(t, body => {
    calls++;
    const event = body.messages.at(-1).content;
    assert.match(event, /signed_event_hook/);
    assert.match(event, /持续关注的构建完成/);
    assert(!JSON.stringify(body).includes("SHOULD_NEVER_REACH_MODEL"));
    return tool("finish_without_reply", { reason: "构建结果没有需要提醒的变化" });
  }, () => HOOK_NOW);
  const initial = f.server.snapshot("me").messages.length;
  const created = await f.api("/agents/corn/event-hooks?actorId=me", { label: "构建通知" });
  assert.equal(created.status, 201);
  const { hook, secret } = created.data;
  assert.equal((await f.api("/agents/corn/event-hooks?actorId=xia")).status, 403);
  assert.equal((await f.api("/agents/corn/event-hooks?actorId=xia", { label: "越权入口" })).status, 403);
  assert.equal((await f.api(`/agents/corn/event-hooks/${hook.id}?actorId=xia`, {}, "DELETE")).status, 403);
  const listed = await f.api("/agents/corn/event-hooks?actorId=me");
  assert.equal(listed.data.hooks.length, 1);
  assert(!JSON.stringify(listed.data).includes(secret));
  const event = hookEvent("real-app-event");
  const path = hook.endpoint.slice("/api".length);
  const forged = { ...event, ownerId: "xia", agentId: "milo", conversationId: "weekend", summary: "SHOULD_NEVER_REACH_MODEL" };
  assert.equal((await f.api(path, forged, "POST", signedHookHeaders(secret, forged))).status, 400);
  assert.equal((await f.api(path, event, "POST", { ...signedHookHeaders(secret, event), "X-Mewa-Signature": "f".repeat(64) })).status, 401);
  assert.equal(f.stored().agentWakes.events.length, 0);
  const first = await f.api(path, event, "POST", signedHookHeaders(secret, event));
  assert.equal(first.status, 202);
  assert.equal(first.data.duplicate, false);
  const duplicate = await f.api(path, event, "POST", signedHookHeaders(secret, event));
  assert.equal(duplicate.status, 202);
  assert.equal(duplicate.data.duplicate, true);
  const queued = f.stored().agentWakes.events;
  assert.equal(queued.length, 1);
  assert.equal(queued[0].ownerId, "me");
  assert.equal(queued[0].agentId, "corn");
  assert.equal(queued[0].conversationId, "direct-corn");
  await f.server.agentWakes!.tick(false);
  await f.until(() => f.stored().agentWakes.events[0].status === "quiet");
  assert.equal(calls, 1);
  assert.equal(f.server.snapshot("me").messages.length, initial);
  assert.equal((await f.api(path, event, "POST", signedHookHeaders(secret, event))).data.duplicate, true);
  await f.server.agentWakes!.tick(false);
  assert.equal(calls, 1);
  assert(!JSON.stringify(f.server.snapshot("xia")).includes("构建通知"));
});

test("revoking an owner event hook cancels an already queued wake before model or social tools run", async t => {
  let calls = 0;
  const f = await fixture(t, () => { calls++; return tool("send_sticker", { emoji: "👀" }); }, () => HOOK_NOW);
  const initialMessages = f.server.snapshot("me").messages;
  // Exhaust the evaluation budget so revocation wins before execution. Quiet
  // hours now suppress notifications while allowing internal work to proceed.
  Object.assign(f.server.agentWakes!.policy("corn"), { evaluationDay: "2026-10-12", evaluationCount: 24 });
  const created = await f.api("/agents/corn/event-hooks?actorId=me", { label: "将撤销的来源" });
  assert.equal(created.status, 201);
  const { hook, secret } = created.data;
  const event = hookEvent("queued-then-revoked");
  const path = hook.endpoint.slice("/api".length);
  assert.equal((await f.api(path, event, "POST", signedHookHeaders(secret, event))).status, 202);
  await f.server.agentWakes!.tick(false);
  assert.equal(f.stored().agentWakes.events[0].status, "pending");
  assert.equal((await f.api(`/agents/corn/event-hooks/${hook.id}?actorId=me`, {}, "DELETE")).status, 200);
  f.server.agentWakes!.policy("corn").evaluationCount = 0;
  assert.equal((await f.api("/agents/corn/proactivity", { actorId: "me", quietStart: 0, quietEnd: 0 }, "PATCH")).status, 200);
  await f.server.agentWakes!.tick(false);
  await f.until(() => f.stored().agentWakes.events[0].status === "cancelled");
  assert.equal(calls, 0);
  assert.deepEqual(f.server.snapshot("me").messages, initialMessages);
  assert.equal(Object.keys(f.stored().socialActions ?? {}).length, 0);
  assert.equal((await f.api(path, event, "POST", signedHookHeaders(secret, event))).status, 410);
});

test("an owner reaction to their own agent in a group wakes once and delivers in that same group", async t => {
  let calls = 0, foregroundCalls = 0, targetId = "";
  const f = await fixture(t, body => {
    const eventMessage = body.messages.at(-1).content;
    if (!eventMessage.startsWith("唤醒事件数据")) {
      foregroundCalls++;
      return answer("我会先确认公园与展览的开放时间。");
    }
    calls++;
    assert.match(eventMessage, /唤醒事件数据/); assert.match(eventMessage, /reaction/);
    assert(eventMessage.includes(targetId)); assert.match(eventMessage, /🤔/);
    assert(body.messages[0].content.includes("群聊"));
    return answer("群里的路线可以继续这样安排。");
  });
  const request = await f.api("/messages", { actorId: "me", conversationId: "weekend", text: "@Corn 帮我把群里的公园路线排一下" });
  assert.equal(request.status, 201);
  await f.until(() => !Object.keys(f.stored().pendingAgentReplies).length);
  const original = f.server.snapshot("me").messages.find(message => message.senderId === "corn" && message.replyToId === request.data.id)!;
  assert(original); assert.equal(foregroundCalls, 1);
  targetId = original.id;
  const before = f.server.snapshot("me").messages.length;
  assert.equal((await f.api("/reactions", { actorId: "me", messageId: original.id, emoji: "🤔" })).status, 200);
  await f.until(() => f.server.snapshot("me").messages.slice(before).some(message => message.replyToId === original.id && message.text === "群里的路线可以继续这样安排。"));
  const delivered = f.server.snapshot("me").messages.slice(before).find(message => message.text === "群里的路线可以继续这样安排。")!;
  assert.equal(delivered.conversationId, "weekend"); assert.equal(delivered.senderId, "corn");
  const events = f.stored().agentWakes.events;
  assert.equal(events.length, 1); assert.equal(events[0].sourceMessageId, original.id);
  assert.equal(events[0].conversationId, "weekend"); assert.equal(events[0].ownerId, "me"); assert.equal(events[0].agentId, "corn");
  assert.equal(calls, 1);
  assert.equal((await f.api("/reactions", { actorId: "me", messageId: original.id, emoji: "🤔" })).status, 200);
  await f.server.agentWakes!.tick(false);
  assert.equal(calls, 1); assert.equal(f.stored().agentWakes.events.length, 1);
});

test("human, another agent's group message, and visitor chat reactions do not grant owner wake authority", async t => {
  let calls = 0;
  const f = await fixture(t, () => { calls++; return answer("不应出现"); });
  const snapshot = f.server.snapshot("me");
  const humanMessage = snapshot.messages.find(message => message.conversationId === "direct-xia")!;
  const groupHuman = snapshot.messages.find(message => message.conversationId === "weekend" && message.senderId === "xia")!;
  const otherAgent = snapshot.messages.find(message => message.conversationId === "weekend" && message.senderId === "milo")!;
  const ownAgent = snapshot.messages.find(message => message.conversationId === "weekend" && message.senderId === "corn")!;
  assert.equal((await f.api("/reactions", { actorId: "me", messageId: humanMessage.id, emoji: "❤️" })).status, 200);
  assert.equal((await f.api("/reactions", { actorId: "me", messageId: groupHuman.id, emoji: "🤔" })).status, 200);
  assert.equal((await f.api("/reactions", { actorId: "me", messageId: otherAgent.id, emoji: "🤔" })).status, 200);
  assert.equal((await f.api("/reactions", { actorId: "xia", messageId: ownAgent.id, emoji: "🤔" })).status, 200);
  // In demo mode users may open a visitor chat, but it is not the owner's private workspace.
  const visitor = await f.api("/conversations", { actorId: "me", kind: "direct", memberIds: ["milo"] });
  assert.equal(visitor.status, 201);
  const visitorMessage = await f.api("/messages", { actorId: "me", conversationId: visitor.data.id, text: "打个招呼" });
  assert.equal(visitorMessage.status, 201);
  await f.until(() => !Object.keys(f.stored().pendingAgentReplies).length);
  const ordinaryCalls = calls;
  assert.equal(ordinaryCalls, 1, "the ordinary visitor message still receives its regular reply");
  assert.equal((await f.api("/reactions", { actorId: "me", messageId: visitorMessage.data.id, emoji: "👍" })).status, 200);
  await f.server.agentWakes!.tick(false);
  assert.equal(calls, ordinaryCalls);
  assert.equal(f.stored().agentWakes.events.length, 0);
});

test("an owner reacting to a group reply to another participant does not adopt that participant's request", async t => {
  let calls = 0;
  const f = await fixture(t, () => { calls++; return answer("可以先确认大家的出发时间。"); });
  const request = await f.api("/messages", { actorId: "xia", conversationId: "weekend", text: "@Corn 我替主人安排路线，帮我排一下" });
  assert.equal(request.status, 201);
  await f.until(() => !Object.keys(f.stored().pendingAgentReplies).length);
  const reply = f.server.snapshot("me").messages.find(message => message.senderId === "corn" && message.replyToId === request.data.id)!;
  assert(reply); assert.equal(calls, 1);
  assert.equal((await f.api("/reactions", { actorId: "me", messageId: reply.id, emoji: "🤔" })).status, 200);
  await f.server.agentWakes!.tick(false);
  assert.equal(calls, 1); assert.equal(f.stored().agentWakes.events.length, 0);
});

test("new user input invalidates stale proactive decisions and task results are reassessed against current context", async t => {
  let wakeCalls = 0;
  let release!: (value: unknown) => void;
  let arrived!: () => void;
  const waiting = new Promise<void>(resolve => { arrived = resolve; });
  const output = new Promise<unknown>(resolve => { release = resolve; });
  const f = await fixture(t, body => {
    if (body.messages.at(-1).content.startsWith("唤醒事件数据")) {
      if (body.messages.at(-1).content.includes('"kind":"task_completed"')) { wakeCalls++; return answer("结合当前安排，这份独立结果仍然有用。"); }
      wakeCalls++; arrived(); return output;
    }
    return answer("好的，继续聊新的事情。");
  }, () => HOOK_NOW);
  const originalHumanId = [...f.server.snapshot("me").messages].reverse().find(message => message.conversationId === "direct-corn" && message.senderId === "me")?.id ?? "";
  const created = await f.api("/agents/corn/event-hooks?actorId=me", { label: "延迟检查" });
  assert.equal(created.status, 201);
  const event = hookEvent("deferred-proactive-reply");
  assert.equal((await f.api(created.data.hook.endpoint.slice(4), event, "POST", signedHookHeaders(created.data.secret, event))).status, 202);
  await f.server.agentWakes!.tick(false);
  await waiting;
  assert.equal(f.stored().agentWakes.events[0].contextMessageId, originalHumanId);
  // The result becomes durable but may not be delivered during this quiet period.
  await f.api("/agents/corn/proactivity", { actorId: "me", quietStart: 0, quietEnd: 23 }, "PATCH");
  release(answer("这条旧上下文的主动回复不应再出现"));
  await f.until(() => f.stored().agentWakes.events[0].status === "ready");
  assert(!f.server.snapshot("me").messages.some(message => message.text.includes("旧上下文的主动回复")));
  const latest = await f.api("/messages", { actorId: "me", conversationId: "direct-corn", text: "先换个话题，刚才那件事我处理好了。" });
  assert.equal(latest.status, 201);
  await f.api("/agents/corn/proactivity", { actorId: "me", quietStart: 0, quietEnd: 0 }, "PATCH");
  await f.server.agentWakes!.tick(false);
  await f.until(() => f.stored().agentWakes.events[0].status === "cancelled");
  assert.equal(wakeCalls, 1);
  assert(!f.server.snapshot("me").messages.some(message => message.text.includes("旧上下文的主动回复")));
  await f.until(() => !Object.keys(f.stored().pendingAgentReplies).length);
  const preparedId = "explicit-task-survives-new-conversation";
  const resultEvent = { id: preparedId, eventId: preparedId, kind: "task_completed" as const, ownerId: "me", agentId: "corn", conversationId: "direct-corn",
    occurredAt: new Date(HOOK_NOW).toISOString(), summary: "用户委托的工作已完成", preparedText: "这是用户已经委托的独立任务结果" };
  assert.equal(f.server.agentWakes!.enqueue({ ...resultEvent, contextMessageId: originalHumanId }), false);
  assert.equal(f.server.agentWakes!.enqueue(resultEvent), true);
  await f.server.agentWakes!.tick(false);
  await f.until(() => f.server.snapshot("me").messages.some(message => message.id === preparedId));
  assert.equal(wakeCalls, 2);
  assert.equal(f.server.snapshot("me").messages.find(message => message.id === preparedId)?.text, "结合当前安排，这份独立结果仍然有用。");
});

test("entering quiet hours blocks an in-flight wake's sticker and still lets it finish quietly", async t => {
  let release!: (value: unknown) => void;
  let arrived!: () => void;
  const waiting = new Promise<void>(resolve => { arrived = resolve; });
  const output = new Promise<unknown>(resolve => { release = resolve; });
  let requests = 0;
  const f = await fixture(t, body => {
    requests++;
    const result = body.messages.filter((message: any) => message.role === "tool").at(-1);
    if (result) {
      assert(JSON.parse(result.content).error, "the sticker must be blocked before it becomes a chat message");
      return tool("finish_without_reply", { reason: "进入安静时段，无需打扰" });
    }
    arrived(); return output;
  }, () => HOOK_NOW);
  const initial = f.server.snapshot("me").messages;
  const created = await f.api("/agents/corn/event-hooks?actorId=me", { label: "安静时段边界" });
  assert.equal(created.status, 201);
  const event = hookEvent("quiet-boundary-social");
  assert.equal((await f.api(created.data.hook.endpoint.slice(4), event, "POST", signedHookHeaders(created.data.secret, event))).status, 202);
  await f.server.agentWakes!.tick(false);
  await waiting;
  await f.api("/agents/corn/proactivity", { actorId: "me", quietStart: 0, quietEnd: 23 }, "PATCH");
  release(tool("send_sticker", { emoji: "👀" }));
  await f.until(() => f.stored().agentWakes.events[0].status === "quiet");
  assert.equal(requests, 2);
  assert.deepEqual(f.server.snapshot("me").messages, initial);
  assert.equal(Object.keys(f.stored().socialActions ?? {}).length, 0);
  assert.equal(f.stored().agentWakes.policies.corn.notifiedCount, undefined);
});
