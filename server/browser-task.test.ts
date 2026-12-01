import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createSeed } from './seed.js';
import { browserTaskInput, browserTaskError, runBrowserTask } from './browser-task.js';
import { buildCompletionMessages, createReplyProvider, type ReplyContext } from './provider.js';
import type { PlatformModule } from './agent-platform-types.js';

function context(): ReplyContext {
  const seed = createSeed(), agent = seed.principals.find(p => p.id === 'corn')!, conversation = seed.conversations.find(c => c.id === 'direct-corn')!;
  const source = { id: 'owner-request', conversationId: conversation.id, senderId: 'me', text: '先运行 Python，再打开公开网页', createdAt: new Date().toISOString(), reactions: {} };
  return { agent, conversation, source, messages: [source], principals: seed.principals };
}

test('browser tasks accept the actual owner in a shared group and reject nonowners, cross-chat sources and revoked membership', async () => {
  const ctx = context();
  ctx.conversation = { ...ctx.conversation, kind: 'group', memberIds: ['me', 'corn', 'xia'] };
  const identity = { mainPrompt: 'PRIVATE_IDENTITY', soul: 'PRIVATE_SOUL', memory: 'PRIVATE_MEMORY', revision: 1, updatedAt: ctx.source.createdAt, memoryUpdatedAt: null };
  const scope = { ownerId: 'me', agentId: 'corn', conversationId: ctx.conversation.id, runId: 'group-browser-run' };
  let sessions = 0;
  const worker: PlatformModule = {
    initialize: async () => {}, close: async () => {}, register() {}, definitions: () => [], capabilities: async () => [], execute: async () => ({}),
    async runTask(_scope, work) {
      sessions++;
      return { ...await work({ definitions: [], signal: new AbortController().signal, execute: async () => ({ sessionId: 'group-session', title: '公开航班查询' }) }), closed: true };
    },
  };
  const provider = { mode: 'openai-compatible' as const, async generate(child: ReplyContext) {
    assert(!JSON.stringify(buildCompletionMessages(child)).includes('PRIVATE_'));
    const original = await child.workspace!.execute('read_task_context', { section: 'request' }, 'owner-request');
    assert.equal(original.text, ctx.source.text);
    return '页面资料已读取，尚未确认实时余票';
  } };
  const result = await runBrowserTask(worker, provider, { request: { url: 'https://example.com', instruction: '核实公开资料' }, snapshot: { ...ctx, identity } }, scope);
  assert.equal('summary' in result && result.summary, '页面资料已读取，尚未确认实时余票');
  assert.equal(sessions, 1);
  for (const change of ['nonowner', 'foreign-source', 'deleted-source', 'removed-owner', 'removed-agent']) {
    const blocked = structuredClone({ ...ctx, identity });
    if (change === 'nonowner') blocked.source.senderId = 'xia';
    if (change === 'foreign-source') blocked.source.conversationId = 'other-chat';
    if (change === 'deleted-source') blocked.source.deletedAt = blocked.source.createdAt;
    if (change === 'removed-owner') blocked.conversation.memberIds = ['corn', 'xia'];
    if (change === 'removed-agent') blocked.conversation.memberIds = ['me', 'xia'];
    await assert.rejects(runBrowserTask(worker, provider, { request: { url: 'https://example.com', instruction: 'try' }, snapshot: blocked }, scope), { code: 'BROWSER_AUTH_REQUIRED' }, change);
  }
  assert.equal(sessions, 1);
});

test('browser child executes only its delegated instruction and can still read the original authorization', async () => {
  const ctx = context(), identity = { mainPrompt: '', soul: '', memory: '', revision: 1, updatedAt: ctx.source.createdAt, memoryUpdatedAt: null };
  const instruction = '读取关于页面，点击隐私说明链接并返回两个标题。';
  let generated = false;
  const worker: PlatformModule = {
    initialize: async () => {}, close: async () => {}, register() {}, definitions: () => [], capabilities: async () => [], execute: async () => ({}),
    async runTask(_scope, work) { return { ...await work({ definitions: [], signal: new AbortController().signal, execute: async () => ({ sessionId: 'session', title: 'About' }) }), closed: true }; },
  };
  const result = await runBrowserTask(worker, { mode: 'openai-compatible', async generate(child) {
    generated = true;
    assert.equal(child.source.text, instruction);
    assert.deepEqual(child.messages, [child.source]);
    assert.deepEqual(child.usageScope, { ownerId: "me", agentId: "corn", conversationId: ctx.conversation.id, runId: "parent-run", source: "browser" });
    assert(!JSON.stringify(buildCompletionMessages(child)).includes(ctx.source.text));
    const original = await child.workspace!.execute('read_task_context', { section: 'request' }, 'read-request');
    assert.equal(original.text, ctx.source.text);
    assert.match(JSON.stringify(child.taskContext), /initialPageInstruction.*browser_snapshot/);
    return '两个网页标题已读取。';
  } }, { request: { url: 'https://example.com', instruction }, snapshot: { ...ctx, identity } }, { ownerId: 'me', agentId: 'corn', conversationId: ctx.conversation.id, runId: 'parent-run' });
  assert(generated); assert.equal("closed" in result && result.closed, true); assert.equal(ctx.source.text, '先运行 Python，再打开公开网页');
});

test('browser parameters provide actionable validation errors and continue rejecting private targets', () => {
  assert.throws(() => browserTaskInput({ instruction: 'Read' }), { code: 'INVALID_ARGUMENTS', message: /url.*instruction/ });
  assert.throws(() => browserTaskInput({ url: 'http://127.0.0.1', instruction: 'Read' }), { code: 'UNSAFE_URL' });
});

test('completion delivery does not treat its read-only tools as evidence that foreground execution failed', () => {
  const ctx = context(); ctx.wake = { kind: 'task_completed', eventId: 'browser-result', summary: '浏览器结果', occurredAt: ctx.source.createdAt };
  assert.match(buildCompletionMessages(ctx)[0].content, /某工具本轮不可用，不代表此前通过该工具进行的操作未发生/);
});

for (const toolName of ['run_code', 'browser_task']) test(`small ${toolName} receipts survive into later result delivery`, async t => {
  let calls = 0, retained: unknown;
  const gateway = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    if (calls++) { const result = JSON.parse(request.messages.at(-1).content); assert.equal(result.resultRef.id, 'receipt'); }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: calls === 1 ? 'tool_calls' : 'stop', message: calls === 1 ? { content: null, tool_calls: [{ id: 'execute', type: 'function', function: { name: toolName, arguments: '{}' } }] } : { content: '完成。' } }] }));
  });
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const address = gateway.address(); assert(address && typeof address !== 'string');
  const ctx = context();
  ctx.workspace = { identity: { mainPrompt: '', soul: '', memory: '', revision: 1, updatedAt: ctx.source.createdAt, memoryUpdatedAt: null }, definitions: [{ type: 'function', function: { name: toolName, description: toolName, parameters: { type: 'object', properties: {} } } }], onTool() {}, execute: async () => ({ stdout: '5050\n', exitCode: 0 }), retainResult(_name, _id, result) { retained = result; return { id: 'receipt' }; } };
  const provider = createReplyProvider({ baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'test-only', model: 'test' });
  assert.equal(await provider.generate(ctx), '完成。');
  assert.deepEqual(retained, { toolName, arguments: {}, result: { stdout: '5050\n', exitCode: 0 } });
});


test('browser task timeout stays distinct and keeps partial evidence', async () => {
  const ctx = context(), identity = { mainPrompt: '', soul: '', memory: '', revision: 1, updatedAt: ctx.source.createdAt, memoryUpdatedAt: null };
  const worker: PlatformModule = {
    initialize: async () => {}, close: async () => {}, register() {}, definitions: () => [], capabilities: async () => [], execute: async () => ({}),
    async runTask(_scope, work) { return { ...await work({ definitions: [], signal: new AbortController().signal, execute: async () => ({ sessionId: 'session', text: 'partial evidence' }) }), closed: true }; },
  };
  const result = await runBrowserTask(worker, { mode: 'openai-compatible', async generate() { throw new DOMException('secret upstream detail', 'TimeoutError'); } },
    { request: { url: 'https://example.com', instruction: 'Read' }, snapshot: { ...ctx, identity } },
    { ownerId: 'me', agentId: 'corn', conversationId: ctx.conversation.id, runId: 'run' });
  assert.equal('code' in result && result.code, 'BROWSER_TASK_TIMEOUT');
  assert('evidence' in result);
  assert.equal(result.evidence[0].result.text, 'partial evidence');
  assert(!JSON.stringify(result).includes('secret upstream detail'));
  assert.equal(browserTaskError(new Error('secret upstream detail')).code, 'BROWSER_FAILED');
});
