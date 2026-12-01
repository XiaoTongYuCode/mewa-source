import assert from 'node:assert/strict';
import test from 'node:test';
import { completedReplyParagraphs, CompletionStreamError, hasInternalReplyMarkup, readCompletionResponse } from './provider-stream.js';
import { createReplyProvider, type ReplyContext } from './provider.js';
import type { BillingService } from './billing.js';
import { createSeed } from './seed.js';
import { messageParagraphs } from '../src/lib/message-paragraphs.js';

const encoder = new TextEncoder();
const signal = () => new AbortController().signal;
const event = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\r\n\r\n`;
const usage = { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 };
const receipt = `data: ${JSON.stringify({ choices: [], usage })}\n\n`;
const done = 'data: [DONE]\n\n';
function response(body: string | Uint8Array[], contentType = 'text/event-stream') {
  const chunks = typeof body === 'string' ? [encoder.encode(body)] : body;
  return new Response(new ReadableStream<Uint8Array>({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  } }), { headers: { 'Content-Type': contentType } });
}
function context(): ReplyContext {
  const state = createSeed(), agent = state.principals.find(person => person.id === 'corn')!;
  const conversation = state.conversations.find(chat => chat.id === 'direct-corn')!;
  const source = { id: 'stream-source', senderId: agent.ownerId!, conversationId: conversation.id, text: '请执行并给出两段完整正文', createdAt: new Date().toISOString(), reactions: {} };
  return { agent, conversation, source, principals: state.principals, messages: [source] };
}
const config = { baseUrl: 'http://127.0.0.1:12345/v1', apiKey: 'isolated-stream-test', model: 'stream-test' };

test('SSE parses byte-split UTF-8, CRLF frames and terminal empty-choice usage without exposing reasoning', async () => {
  const content: string[] = [];
  const bytes = encoder.encode(': ping\r\n\r\n' + event({ role: 'assistant', reasoning_content: 'PRIVATE_REASONING' })
    + event({ content: '中文🌿。' }) + event({ content: '\n\n第二段。' }) + event({}, 'stop') + receipt + done);
  const result = await readCompletionResponse(response(Array.from(bytes, byte => new Uint8Array([byte]))), { signal: signal(), onContent: text => { content.push(text); } });
  assert.deepEqual(content, ['中文🌿。', '中文🌿。\n\n第二段。']);
  assert.deepEqual(result, { usage, choices: [{ finish_reason: 'stop', message: { content: content.at(-1) } }] });
  assert(!JSON.stringify(result).includes('PRIVATE_REASONING'));
});

test('SSE assembles indexed tool name and argument fragments, immediately suppressing all later body progress', async () => {
  const content: string[] = [], stages: string[] = [];
  const result = await readCompletionResponse(response(event({ content: '我来查看。' })
    + event({ tool_calls: [{ index: 0, id: 'call-a', type: 'function', function: { name: 'web_', arguments: '{"query":' } }] })
    + event({ content: 'UNSAFE_AFTER_CALL', reasoning_content: 'SECRET', tool_calls: [{ index: 0, function: { name: 'search', arguments: '"机票"}' } }] })
    + event({}, 'tool_calls') + receipt + done), {
    signal: signal(), onContent: text => { content.push(text); }, onTools: () => { stages.push('tools'); },
  });
  assert.deepEqual(content, ['我来查看。']);
  assert.deepEqual(stages, ['tools']);
  assert.deepEqual(result.choices?.[0].message?.tool_calls, [{ id: 'call-a', type: 'function', function: { name: 'web_search', arguments: '{"query":"机票"}' } }]);
  assert.deepEqual(result.usage, usage);
});

test('Markdown preview keeps its final paragraph and whole loose lists, quotes and fenced code until the next block starts', () => {
  assert.equal(completedReplyParagraphs('第一段。\n\n'), '');
  assert.equal(completedReplyParagraphs('第一段。\n\n第二段未完成'), '第一段。');
  for (const text of ['1. 第一项\n\n2', '1. 第一项\n\n2. 第二项', '> 引用一\n\n> 引用二', '```js\n第一行\n\n第二行'])
    assert.equal(completedReplyParagraphs(text), '', text);
  assert.equal(completedReplyParagraphs('1. 第一项\n\n2. 第二项\n\n结论'), '1. 第一项\n\n2. 第二项');
  assert.equal(completedReplyParagraphs('```js\n第一行\n```\n\n结论'), '```js\n第一行\n```');
  assert.equal(completedReplyParagraphs('正常段落\n\n<｜DSML｜invoke>'), '');
  assert.equal(completedReplyParagraphs('正常段落\n\n<｜DS\n\n下一段'), '', 'an unfinished serialization token cannot become a completed paragraph');
  assert(hasInternalReplyMarkup('<think>PRIVATE'));
  assert(hasInternalReplyMarkup('<toolcall>PRIVATE'));
  assert.equal(hasInternalReplyMarkup('DSML 是一个协议名称'), false);
});

test('SSE rejects ambiguous ids, tool gaps, missing finish, extra content after finish and bounded wire/content violations', async t => {
  const invalidBodies: [string, string][] = [
    ['MODEL_SSE_INVALID_TOOL_ID', event({ tool_calls: [{ index: 0, id: 'a', type: 'function' }] }) + event({ tool_calls: [{ index: 0, id: 'b' }] })],
    ['MODEL_SSE_TOOL_GAP', event({ tool_calls: [{ index: 1, id: 'a', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }, 'tool_calls') + done],
    ['MODEL_SSE_INCOMPLETE', event({ content: '没有结束' }) + done],
    ['MODEL_SSE_AFTER_FINISH', event({ content: '完成' }, 'stop') + event({ content: '不应再追加' }) + done],
    ['MODEL_SSE_CONTENT_TOO_LARGE', event({ content: 'x'.repeat(8001) }, 'stop') + done],
    ['MODEL_SSE_INVALID_JSON', 'data: {broken}\n\n'],
  ];
  for (const [code, body] of invalidBodies) await t.test(code, async () => {
    await assert.rejects(readCompletionResponse(response(body), { signal: signal() }), error => error instanceof CompletionStreamError && error.code === code && !error.message.includes('broken'));
  });
  await assert.rejects(readCompletionResponse(response(event({ content: 'bounded' }, 'stop') + done), { signal: signal(), maxBytes: 10 }), error => error instanceof CompletionStreamError && error.code === 'MODEL_BODY_TOO_LARGE');
});

test('wire budget permits all eight previously valid maximum-size tool argument strings', async () => {
  const argument = 'x'.repeat(256 * 1024);
  const body = event({ tool_calls: Array.from({ length: 8 }, (_, index) => ({ index, id: `call-${index}`, type: 'function', function: { name: 'run_code', arguments: argument } })) }, 'tool_calls') + done;
  assert(Buffer.byteLength(body) > 2 * 1024 * 1024);
  const result = await readCompletionResponse(response(body), { signal: signal() });
  assert.equal((result.choices?.[0].message?.tool_calls as any[]).length, 8);
});

test('JSON fallback retains the provider result and only validates/publicizes content at completion', async () => {
  let callbacks = 0;
  const value = { usage, choices: [{ finish_reason: 'stop', message: { content: '完成正文', reasoning_content: 'SECRET' } }] };
  const result = await readCompletionResponse(response(JSON.stringify(value), 'application/json'), { signal: signal(), onContent: () => { callbacks++; } });
  assert.deepEqual(result, value);
  assert.equal(callbacks, 0);
});

test('abort and disconnect retain a received usage receipt and cancel the physical stream', async () => {
  const controller = new AbortController();
  let cancelled = false;
  const stream = new Response(new ReadableStream<Uint8Array>({
    start(output) { output.enqueue(encoder.encode(receipt + event({ content: '第一段\n\n下一段' }))); },
    cancel() { cancelled = true; },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  await assert.rejects(readCompletionResponse(stream, { signal: controller.signal, onContent: () => { controller.abort(new Error('cancelled')); } }), error => error instanceof CompletionStreamError && error.code === 'MODEL_STREAM_ABORTED' && JSON.stringify(error.usage) === JSON.stringify(usage));
  assert.equal(cancelled, true);
});

test('provider streams only completed ordinary paragraphs, settles actual usage once and asks for usage in its sole request', async t => {
  const progress: string[] = [], phases: string[] = [], settled: unknown[] = [], requests: any[] = [];
  let leaseActivities = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return response(event({ reasoning_content: 'PRIVATE_REASONING' }) + event({ content: '[Corn] 第一段完整正文。\n\n第二段' }) + event({ content: '也完成。' }) + event({}, 'stop') + receipt + done);
  });
  const billing = { begin: async () => ({ renew: async () => { leaseActivities++; }, finish: async (input: unknown) => { settled.push(input); } }) } as unknown as BillingService;
  const ctx = context();
  ctx.onReplyProgress = text => { progress.push(text); };
  ctx.avatar = { onPhase: phase => { phases.push(phase); }, onExpression() {} };
  assert.equal(await createReplyProvider(config, billing).generate(ctx), '第一段完整正文。\n\n第二段也完成。');
  assert.deepEqual(progress, ['第一段完整正文。', '第一段完整正文。\n\n第二段也完成。']);
  assert.deepEqual(phases, ['thinking', 'responding']);
  assert.deepEqual(settled, [{ usage, failed: false }]);
  assert(leaseActivities >= 2, 'headers and actual stream bytes keep the request lease alive');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].stream, true);
  assert.deepEqual(requests[0].stream_options, { include_usage: true });
});

test('late fragmented tool calls retract the provisional body and execute the validated action only once', async t => {
  const progress: string[] = [], phases: string[] = [], actions: unknown[] = [];
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => ++requests === 1 ? response(
    event({ content: '第一段候选。\n\n下一段' })
    + event({ tool_calls: [{ index: 0, id: 'mutation-1', type: 'function', function: { name: 'create_', arguments: '{"name":' } }] })
    + event({ tool_calls: [{ index: 0, function: { name: 'schedule', arguments: '"提醒"}' } }] }) + event({}, 'tool_calls') + receipt + done)
    : response(event({ content: '提醒已创建。' }, 'stop') + receipt + done));
  const ctx = context();
  ctx.onReplyProgress = text => { progress.push(text); };
  ctx.avatar = { onPhase: phase => { phases.push(phase); }, onExpression() {} };
  ctx.workspace = { identity: { mainPrompt: '', soul: '', memory: '', revision: 1, updatedAt: new Date().toISOString(), memoryUpdatedAt: null }, definitions: [{ type: 'function', function: { name: 'create_schedule', description: 'Create a reminder', parameters: { type: 'object', properties: {} } } }],
    execute: async (name, args, id) => { actions.push({ name, args, id }); return { scheduleId: 'saved-schedule' }; }, onTool() {} };
  assert.equal(await createReplyProvider(config).generate(ctx), '提醒已创建。');
  assert.deepEqual(actions, [{ name: 'create_schedule', args: { name: '提醒' }, id: 'mutation-1' }]);
  assert(progress.indexOf('') > progress.indexOf('第一段候选。'));
  assert.equal(progress.at(-1), '提醒已创建。');
  assert.deepEqual(phases, ['thinking', 'responding', 'thinking', 'tool', 'thinking', 'responding']);
  assert.equal(requests, 2);
});

test('preview and final retain identical paragraph-boundary spaces and Markdown hard line breaks', async t => {
  const paragraph = '第一行保留硬换行  \n第二行保留尾空格 ';
  const progress: string[] = [];
  t.mock.method(globalThis, 'fetch', async () => response(event({ content: `[Corn] ${paragraph}\n\n最后一段` }) + event({ content: '完成。' }, 'stop') + done));
  const ctx = context(); ctx.onReplyProgress = text => { progress.push(text); };
  const final = await createReplyProvider(config).generate(ctx);
  assert.equal(progress[0], paragraph);
  assert.equal(final, `${paragraph}\n\n最后一段完成。`);
  assert.deepEqual(messageParagraphs(progress[0]), messageParagraphs(final).slice(0, 1));
});

test('internal split markup retracts progress before one bounded format repair, without publishing reasoning or markup', async t => {
  const progress: string[] = [], settled: unknown[] = [];
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => ++requests === 1 ? response(event({ content: '第一段候选。\n\n下一段' })
    + event({ content: '<｜DS' }) + event({ content: 'ML｜function_calls><｜DSML｜invoke>SECRET_INTERNAL' }) + event({}, 'stop') + receipt + done)
    : response(event({ content: '目前只完成查询，余票未确认。' }, 'stop') + receipt + done));
  const ctx = context(); ctx.onReplyProgress = text => { progress.push(text); };
  const billing = { begin: async () => ({ finish: async (input: unknown) => { settled.push(input); } }) } as unknown as BillingService;
  assert.equal(await createReplyProvider(config, billing).generate(ctx), '目前只完成查询，余票未确认。');
  assert(progress.indexOf('') > progress.indexOf('第一段候选。'));
  assert(progress.every(text => !text.includes('SECRET') && !text.includes('<｜')));
  assert.equal(requests, 2);
  assert.deepEqual(settled, [{ usage, failed: true }, { usage, failed: false }], 'each physical request uses its own actual receipt, including the invalid-output request');
});

test('invalid stop/internal markup and an interrupted stream retract provisional progress instead of becoming final body', async t => {
  for (const body of [event({ content: '第一段候选。\n\n最后未完成' }), event({ content: '第一段候选。\n\n<think>SECRET' }, 'stop') + done, event({ content: '第一段候选。\n\n最后未完成' }, 'length') + done])
    await t.test(body.includes('think') ? 'internal' : body.includes('length') ? 'truncated' : 'disconnect', async t => {
      const progress: string[] = [];
      t.mock.method(globalThis, 'fetch', async () => response(body));
      const ctx = context(); ctx.onReplyProgress = text => { progress.push(text); };
      await assert.rejects(createReplyProvider(config).generate(ctx), { message: '这次回复没能完成，请稍后再试' });
      assert.equal(progress.at(-1), '');
      assert(progress.every(text => !text.includes('SECRET')));
    });
});
