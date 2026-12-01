import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildResponsesRequest, responsesInput, readResponsesResponse, responsesBillingUsage } from './provider-responses.js';
import { normalizeModelUsage, priceModel } from './billing.js';
import { createReplyProvider, type ModelRequestReceipt, type ReplyContext } from './provider.js';
import { chatgptPlanAccessToken } from './chatgpt-plan.js';
import { createSeed } from './seed.js';

const call = { type: 'function_call', namespace: 'mewa', call_id: 'call_1', name: 'read_fixture', arguments: '{}', status: 'completed' };
const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque-continuation' };
const answer = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '核实了：42。' }] };
const usage = { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 10 } };

test('priced OpenAI requests declare 30-minute caching and settle aggregate cache writes without double charging', () => {
  const raw = { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 200, cache_write_tokens: 300 } };
  for (const model of ['gpt-6.1-terra', 'gpt-6-luna']) {
    const body = buildResponsesRequest({ model, messages: [], tools: [], toolChoice: 'auto', outputMaxTokens: 1000, chatgptPlan: false });
    assert.deepEqual(body.prompt_cache_options, { mode: 'implicit', ttl: '30m' });
    const normalized = normalizeModelUsage(responsesBillingUsage(raw, model, false))!;
    assert.equal(normalized.cacheWrite30mTokens, 300);
    assert.equal(normalized.cacheWrite12hTokens, 0);
    assert.equal(priceModel(normalized, { input: 1, cachedInput: .05, output: 5, cacheWrite30m: 1.25, version: 'fixture' }), .1385);
  }
  assert(!('cache_write_tokens_details' in raw.input_tokens_details));
  assert.equal(responsesBillingUsage(raw, 'custom-model', false), raw);
  assert.equal(responsesBillingUsage(raw, 'gpt-6.1-terra', true), raw);
  const mixed = { ...raw, input_tokens_details: { ...raw.input_tokens_details, cache_write_tokens_details: { ttl_30m_tokens: 100, ttl_12h_tokens: 200 } } };
  assert.equal(responsesBillingUsage(mixed, 'gpt-6.1-terra', false), mixed);
});
const event = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`;
const completed = (output = [answer]) => ({ type: 'response.completed', response: { status: 'completed', output, usage } });
function stream(events: unknown[], fragmented = false) {
  const bytes = new TextEncoder().encode(events.map(event).join(''));
  return new Response(new ReadableStream({ start(controller) {
    if (fragmented) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    else controller.enqueue(bytes);
    controller.close();
  } }), { headers: { 'Content-Type': 'text/event-stream' } });
}

test('plan payload uses developer role, array input and namespaced tools without API-only fields', () => {
  const body = buildResponsesRequest({ model: 'gpt-6.1-terra', messages: [
    { role: 'system', content: 'instructions' },
    { role: 'user', content: [{ type: 'text', text: 'read image' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] },
  ], tools: [{ type: 'function', function: { name: 'read_fixture', description: 'read', parameters: { type: 'object', properties: {} } } }],
    toolChoice: 'auto', reasoningEffort: 'low', outputMaxTokens: 4096, chatgptPlan: true });
  assert.equal(body.input[0].role, 'developer');
  assert.equal(body.input[1].content[1].type, 'input_image');
  assert.equal(body.tools[0].type, 'namespace');
  assert.equal(body.tools[0].tools[0].name, 'read_fixture');
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  assert(!('max_output_tokens' in body));
  assert(!('previous_response_id' in body));
  assert.deepEqual(responsesInput([{ role: 'assistant', content: '', responses_output: [reasoning, call] },
    { role: 'tool', tool_call_id: 'call_1', content: '{"value":42}' }]),
    [reasoning, call, { type: 'function_call_output', call_id: 'call_1', output: '{"value":42}' }]);
});

test('fragmented UTF-8 SSE displays text but never reasoning or function arguments', async () => {
  const progress: string[] = [];
  const result = await readResponsesResponse(stream([
    { type: 'response.reasoning_text.delta', delta: 'PRIVATE' },
    { type: 'response.output_text.delta', delta: '核实了：' },
    { type: 'response.output_text.delta', delta: '42。' }, completed(),
  ], true), { signal: new AbortController().signal, onContent: text => { progress.push(text); } });
  assert.deepEqual(progress, ['核实了：', '核实了：42。']);
  assert.equal(result.choices?.[0].message?.content, '核实了：42。');
  assert.deepEqual(result.usage, usage);
  const tools = await readResponsesResponse(stream([completed([reasoning, call] as any)]), { signal: new AbortController().signal });
  assert.deepEqual(tools.responsesOutput, [reasoning, call]);
  assert.equal(tools.choices?.[0].finish_reason, 'tool_calls');
});

test('partial, failed, foreign-namespace, duplicate and oversized tool streams are rejected', async () => {
  for (const events of [
    [{ type: 'response.output_item.added', item: call }],
    [{ type: 'response.incomplete', response: { usage } }],
    [completed([{ ...call, namespace: 'foreign' }] as any)],
    [completed([call, call] as any)],
    [completed([{ ...call, arguments: 'x'.repeat(257) }] as any)],
  ]) await assert.rejects(readResponsesResponse(stream(events), { signal: new AbortController().signal, toolArgumentLimit: 256 }));
  await assert.rejects(readResponsesResponse(stream([completed()]), { signal: new AbortController().signal, maxBytes: 10 }), { code: 'MODEL_BODY_TOO_LARGE' });
});

test('SIWC SSE without Content-Type is accepted only with framed terminal completion', async () => {
  const sse = stream([completed()]);
  const result = await readResponsesResponse(new Response(sse.body), { signal: new AbortController().signal });
  assert.equal(result.choices?.[0].message?.content, '核实了：42。');
  await assert.rejects(readResponsesResponse(new Response(new TextEncoder().encode(JSON.stringify(completed().response))), { signal: new AbortController().signal }), { code: 'MODEL_SSE_INCOMPLETE' });
});

test('SIWC compact terminal receipts replay only finalized output items and still require completion', async () => {
  const finalized = { ...call, id: 'fc_1' };
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { ...finalized, status: 'in_progress', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{partial' },
    { type: 'response.output_item.done', output_index: 0, item: finalized },
  ];
  const result = await readResponsesResponse(stream([...events, completed([])]), { signal: new AbortController().signal });
  assert.deepEqual(result.responsesOutput, [finalized]);
  assert.equal(result.choices?.[0].finish_reason, 'tool_calls');
  await assert.rejects(readResponsesResponse(stream(events), { signal: new AbortController().signal }), { code: 'MODEL_SSE_INCOMPLETE' });
  await assert.rejects(readResponsesResponse(stream([events[0], completed([])]), { signal: new AbortController().signal }), { code: 'MODEL_SSE_INCOMPLETE' });
});

test('cancellation releases a stream even while a consumer callback is stalled', async () => {
  const controller = new AbortController();
  await assert.rejects(readResponsesResponse(stream([{ type: 'response.output_text.delta', delta: 'hi' }]), {
    signal: controller.signal,
    onContent: () => { queueMicrotask(() => controller.abort()); return new Promise<void>(() => {}); },
  }), { code: 'MODEL_STREAM_ABORTED' });
});

test('a plan limit arriving after stream start remains a quota failure', async () => {
  await assert.rejects(readResponsesResponse(stream([
    { type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' }, usage } },
  ]), { signal: new AbortController().signal }), { code: 'CHATGPT_PLAN_LIMIT_EXCEEDED', usage });
});

test('Responses provider executes an authorized tool once and replays its encrypted continuation', async t => {
  const requests: any[] = [], receipts: ModelRequestReceipt[] = [];
  const gateway = createServer((req, res) => {
    assert.equal(req.url, '/v1/responses');
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      requests.push(JSON.parse(raw));
      res.setHeader('content-type', 'text/event-stream');
      res.end(event(completed(requests.length === 1 ? [reasoning, call] as any : [answer])));
    });
  });
  await new Promise<void>(done => gateway.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>(done => { gateway.closeAllConnections(); gateway.close(() => done()); }));
  const address = gateway.address(); assert(address && typeof address !== 'string');
  const seed = createSeed(), conversation = seed.conversations.find(c => c.id === 'direct-corn')!;
  const source = { id: 'responses-fixture', conversationId: conversation.id, senderId: 'me', text: '读取测试数据', createdAt: new Date().toISOString(), reactions: {} };
  let calls = 0;
  const context: ReplyContext = { agent: seed.principals.find(p => p.id === 'corn')!, conversation, source, principals: seed.principals, messages: [source], workspace: {
    identity: { mainPrompt: '', soul: '', memory: '', revision: 1, updatedAt: source.createdAt, memoryUpdatedAt: null },
    definitions: [{ type: 'function', function: { name: 'read_fixture', description: 'Read fixture', parameters: { type: 'object', properties: {} } } }],
    execute: async () => { calls++; return { value: 42 }; }, onTool() {},
  } };
  const provider = createReplyProvider({ protocol: 'responses', apiKey: 'test-only', model: 'fixture', baseUrl: `http://127.0.0.1:${address.port}/v1`, onRequest: r => receipts.push(r) });
  assert.equal(await provider.generate(context), '核实了：42。');
  assert.equal(calls, 1);
  assert.equal(requests.length, 2);
  assert(requests[1].input.some((item: any) => item.encrypted_content === reasoning.encrypted_content));
  assert(requests[1].input.some((item: any) => item.type === 'function_call_output' && item.call_id === call.call_id && item.output.includes('42')));
  assert.equal(receipts.length, 2);
  assert(receipts.every(r => !r.failed && r.durationMs >= 0 && r.usage));
});

test('plan configuration cannot mix API keys, arbitrary endpoints or missing permissions', async t => {
  const plan = { protocol: 'responses' as const, authMode: 'chatgpt-plan' as const, model: 'gpt-6.1-terra' };
  assert.throws(() => createReplyProvider({ ...plan, apiKey: 'forbidden' }));
  assert.throws(() => createReplyProvider({ ...plan, baseUrl: 'https://example.com/v1' }));
  assert.throws(() => createReplyProvider({ ...plan, protocol: 'chat-completions' }));
  const directory = await mkdtemp(join(tmpdir(), 'mewa-plan-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'profile.json');
  await assert.rejects(chatgptPlanAccessToken(path), /CHATGPT_LOGIN_REQUIRED/);
  await writeFile(path, JSON.stringify({ client_id: 'fixture', access_token: 'fake', refresh_token: 'fake', scopes: ['openid'], expires_at: Date.now() + 3600000 }), { mode: 0o600 });
  await assert.rejects(chatgptPlanAccessToken(path), /CHATGPT_PLAN_PERMISSION_REQUIRED/);
});

test('Responses failures preserve safe event diagnostics and classify terminal completion consistently', async () => {
  const fixtures = [
    [{ type: 'response.failed', response: { status: 'failed', error: null, usage } }, 'MODEL_UPSTREAM_UNAVAILABLE'],
    [{ type: 'error', code: 'new_provider_failure', message: 'PRIVATE' }, 'MODEL_UPSTREAM_UNAVAILABLE'],
    [{ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage } }, 'MODEL_OUTPUT_TRUNCATED'],
    [{ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'unknown_reason' }, usage } }, 'MODEL_RESPONSES_INCOMPLETE'],
    [{ type: 'response.completed', response: { status: 'failed', error: { code: 'new_provider_failure', message: 'PRIVATE' }, usage } }, 'MODEL_UPSTREAM_UNAVAILABLE'],
    [{ type: 'response.completed', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage } }, 'MODEL_OUTPUT_TRUNCATED'],
  ] as const;
  for (const [value, expected] of fixtures) {
    const input = stream([value]); input.headers.set('x-request-id', 'req_failure_fixture');
    await assert.rejects(readResponsesResponse(input, { signal: new AbortController().signal }), (error: any) => {
      assert.equal(error.code, expected);
      assert.equal(error.diagnostics.eventType, value.type);
      assert.equal(error.diagnostics.requestId, 'req_failure_fixture');
      assert.deepEqual(error.usage, 'response' in value ? usage : undefined);
      if ('code' in value) assert.equal(error.diagnostics.upstreamCode, value.code);
      if ('response' in value && 'incomplete_details' in value.response) assert.equal(error.diagnostics.incompleteReason, value.response.incomplete_details.reason);
      assert(!JSON.stringify(error).includes('PRIVATE'));
      return true;
    });
  }
});

test('refusal already seen in a stream stays a refusal even if the terminal response fails', async () => {
  for (const refusal of [
    { type: 'response.refusal.delta', delta: 'private refusal' },
    { type: 'response.refusal.done', refusal: 'private refusal' },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_refusal', type: 'message', content: [{ type: 'refusal', refusal: 'private refusal' }] } },
  ]) await assert.rejects(readResponsesResponse(stream([refusal,
    { type: 'response.failed', response: { status: 'failed', error: null } },
  ]), { signal: new AbortController().signal }), { code: 'MODEL_RESPONSES_REFUSAL' });
});
