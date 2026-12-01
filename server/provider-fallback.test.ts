import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { createReplyProvider, type ProviderConfig, type ReplyContext } from './provider.js';
import { createSeed } from './seed.js';
import { canFailOverModel, ModelRequestError } from './model-request.js';
import { chatProviderConfig, proactiveProviderConfig } from './provider-config.js';

const response = (output: unknown[]) => `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } })}\n\n`;
const answer = (text: string) => ({ choices: [{ finish_reason: 'stop', message: { content: text } }] });
function context(): ReplyContext {
  const seed = createSeed(), conversation = seed.conversations.find(c => c.id === 'direct-corn')!;
  const source = { id: 'fallback-source', conversationId: conversation.id, senderId: 'me', text: '执行工具并告诉我结果', createdAt: new Date().toISOString(), reactions: {} };
  return { agent: seed.principals.find(p => p.id === 'corn')!, conversation, source, principals: seed.principals, messages: [source] };
}
type MockReply = { status?: number; body: unknown; sse?: boolean };
async function fixture(t: TestContext, handler: (path: string, body: any) => MockReply | Promise<MockReply>, options: Partial<ProviderConfig> = {}) {
  const requests: { path: string; body: any; key: string }[] = [];
  const gateway = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ path: req.url!, body, key: req.headers.authorization! });
    const reply = await handler(req.url!, body);
    res.statusCode = reply.status ?? 200;
    res.setHeader('Content-Type', reply.sse ? 'text/event-stream' : 'application/json');
    res.end(reply.sse ? reply.body as string : JSON.stringify(reply.body));
  });
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { gateway.closeAllConnections(); gateway.close(() => resolve()); }));
  const address = gateway.address(); assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const provider = createReplyProvider({ baseUrl: `${base}/primary`, apiKey: 'openai-test', model: 'gpt-6.1-terra', protocol: 'responses',
    fallback: { baseUrl: `${base}/fallback`, apiKey: 'deepseek-test', model: 'deepseek-flash', outputMaxTokens: 2048, contextWindowTokens: 32768 }, ...options });
  return { provider, requests };
}

test('failover keeps completed tool receipts, bills the actual model, clears partial output and skips the failing provider during cooldown', async t => {
  let primaryCalls = 0, tools = 0;
  const receipts: string[] = [], progress: string[] = [];
  const f = await fixture(t, path => {
    if (path.startsWith('/primary')) {
      primaryCalls++;
      if (primaryCalls === 1) return { sse: true, body: response([
        { type: 'reasoning', id: 'reasoning-private', summary: [], encrypted_content: 'never-send-to-deepseek' },
        { type: 'function_call', namespace: 'mewa', call_id: 'tool_once', name: 'write_fixture', arguments: '{}' },
      ]) };
      return { sse: true, body: `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '这段未完成输出。\n\n' })}\n\n` };
    }
    return { body: answer('工具已经完成。') };
  }, { onRequest: r => receipts.push(r.model) });
  const ctx = context();
  ctx.onReplyProgress = text => { progress.push(text); };
  ctx.workspace = {
    identity: { mainPrompt: '', soul: '', memory: '', revision: 1, updatedAt: ctx.source.createdAt, memoryUpdatedAt: null },
    definitions: [{ type: 'function', function: { name: 'write_fixture', description: 'Write once', parameters: { type: 'object', properties: {} } } }],
    execute: async () => { tools++; return { receipt: 'operation-completed' }; }, onTool() {},
  };
  assert.equal(await f.provider.generate(ctx), '工具已经完成。');
  assert.equal(tools, 1);
  assert.equal(primaryCalls, 2);
  const fallback = f.requests.find(r => r.path.startsWith('/fallback'))!;
  assert.equal(fallback.key, 'Bearer deepseek-test');
  assert.equal(fallback.body.model, 'deepseek-flash');
  assert.equal(fallback.body.max_tokens, 2048);
  assert(fallback.body.messages.some((m: any) => m.role === 'tool' && m.content.includes('operation-completed')));
  assert(!JSON.stringify(fallback.body).includes('never-send-to-deepseek'));
  assert(!JSON.stringify(fallback.body).includes('responses_output'));
  assert(progress.includes(''));
  assert.deepEqual(receipts, ['gpt-6.1-terra', 'gpt-6.1-terra', 'deepseek-flash']);
  await f.provider.generate(context());
  assert.equal(primaryCalls, 2, 'next request uses the fallback during cooldown');
});

test('HTTP availability failures switch once; validation, refusal, budget and cancellation never switch', async t => {
  for (const status of [401, 403, 408, 429, 500, 502, 503, 504]) {
    const f = await fixture(t, path => path.startsWith('/primary') ? { status, body: {} } : { body: answer('可用') });
    assert.equal(await f.provider.generate(context()), '可用');
    assert.equal(f.requests.length, 2);
  }
  for (const status of [400, 404, 413, 422]) {
    const f = await fixture(t, () => ({ status, body: {} }));
    await assert.rejects(f.provider.generate(context()), (e: unknown) => e instanceof ModelRequestError && e.status === status);
    assert.equal(f.requests.length, 1);
  }
  for (const error of [new Error('budget'), new DOMException('cancelled', 'AbortError'), new ModelRequestError('MODEL_RESPONSES_REFUSAL'), new ModelRequestError('MODEL_INVALID_TOOL_CALL'), new ModelRequestError('CHATGPT_PLAN_LIMIT_EXCEEDED')])
    assert.equal(canFailOverModel(error), false);
  const f = await fixture(t, () => ({ body: answer('unreachable') }));
  const aborted = AbortSignal.abort();
  await assert.rejects(f.provider.generate(context(), aborted));
  assert.equal(f.requests.length, 0);
});

test('primary is tried again after cooldown and OpenAI SSE server errors can fail over', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  let healthy = false;
  const f = await fixture(t, path => path.startsWith('/primary')
    ? { sse: true, body: healthy ? response([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '恢复' }] }])
      : `data: ${JSON.stringify({ type: 'response.failed', response: { error: { code: 'server_error' } } })}\n\n` }
    : { body: answer('降级') }, { fallbackCooldownMs: 100 });
  assert.equal(await f.provider.generate(context()), '降级');
  healthy = true;
  t.mock.timers.setTime(1101);
  assert.equal(await f.provider.generate(context()), '恢复');
  assert.equal(f.requests.length, 3);
});

test('fallback configs are independently resolved for chat and proactive, never using the OpenAI secret', () => {
  const env = { MEWA_AI_PROVIDER: 'openai', MEWA_AI_MODEL: 'gpt-6.1-terra', OPENAI_API_KEY: 'openai', DEEPSEEK_API_KEY: 'deepseek',
    MEWA_AI_FALLBACK_PROVIDER: 'deepseek', MEWA_AI_FALLBACK_MODEL: 'deepseek-flash',
    MEWA_PROACTIVE_AI_PROVIDER: 'openai', MEWA_PROACTIVE_AI_MODEL: 'gpt-6-luna',
    MEWA_PROACTIVE_AI_FALLBACK_PROVIDER: 'deepseek', MEWA_PROACTIVE_AI_FALLBACK_MODEL: 'deepseek-flash' };
  const chat = chatProviderConfig(env), proactive = proactiveProviderConfig(chat, env);
  assert.equal(chat.fallback?.apiKey, 'deepseek');
  assert.equal(proactive.fallback?.apiKey, 'deepseek');
  assert.equal(proactive.fallback?.protocol, 'chat-completions');
  assert.throws(() => chatProviderConfig({ ...env, DEEPSEEK_API_KEY: '' }), /Incomplete/);
  assert.throws(() => createReplyProvider({ authMode: 'chatgpt-plan', protocol: 'responses', model: 'gpt-6.1-terra', fallback: chat.fallback }), /never falls back/);
});

test('a stalled primary fails over within the configured inactivity limit instead of retrying it three times', async t => {
  const f = await fixture(t, async path => {
    if (path.startsWith('/primary')) await new Promise(resolve => setTimeout(resolve, 200));
    return { body: answer('可用') };
  }, { fallbackAfterMs: 25 });
  assert.equal(await f.provider.generate(context(), AbortSignal.timeout(2000)), '可用');
  assert.equal(f.requests.filter(r => r.path.startsWith('/primary')).length, 1);
  assert.equal(f.requests.filter(r => r.path.startsWith('/fallback')).length, 1);
});

test('failed Responses with missing/new codes and output truncation reach the fallback once', async t => {
  for (const event of [
    { type: 'response.failed', response: { status: 'failed', error: null } },
    { type: 'response.failed', response: { error: { code: 'new_provider_failure' } } },
    { type: 'error', code: 'server_is_overloaded' },
    { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_messages' } } },
    { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } },
    { type: 'response.completed', response: { status: 'failed', output: [], error: null } },
  ]) {
    const f = await fixture(t, path => path.startsWith('/primary')
      ? { sse: true, body: `data: ${JSON.stringify(event)}\n\n` } : { body: answer('降级完成') });
    assert.equal(await f.provider.generate(context()), '降级完成');
    assert.deepEqual(f.requests.map(r => r.body.model), ['gpt-6.1-terra', 'deepseek-flash']);
  }
});

test('failed and incomplete Responses preserve refusal, input, quota, cancellation and unknown-incomplete stop states', async t => {
  for (const [response, code] of [
    [{ error: { code: 'content_filter' } }, 'MODEL_RESPONSES_REFUSAL'],
    [{ error: { code: 'bio_policy' } }, 'MODEL_RESPONSES_REFUSAL'],
    [{ error: { code: 'misalignment_policy_violation' } }, 'MODEL_RESPONSES_REFUSAL'],
    [{ incomplete_details: { reason: 'content_filter' } }, 'MODEL_RESPONSES_REFUSAL'],
    [{ output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'private' }] }] }, 'MODEL_RESPONSES_REFUSAL'],
    [{ error: { code: 'invalid_prompt' } }, 'MODEL_INVALID_REQUEST'],
    [{ error: { code: 'new_code', type: 'invalid_request_error' } }, 'MODEL_INVALID_REQUEST'],
    [{ error: { code: 'image_too_large' } }, 'MODEL_INVALID_REQUEST'],
    [{ error: { code: 'context_length_exceeded' } }, 'MODEL_INVALID_REQUEST'],
    [{ error: { code: 'insufficient_quota' } }, 'MODEL_UPSTREAM_LIMIT'],
    [{ error: { code: 'project_spend_limit_exceeded' } }, 'MODEL_UPSTREAM_LIMIT'],
    [{ error: { code: 'subscription_sharing_usage_limit_exceeded' } }, 'CHATGPT_PLAN_LIMIT_EXCEEDED'],
    [{ status: 'cancelled' }, 'MODEL_RESPONSES_CANCELLED'],
    [{ incomplete_details: { reason: 'steered' } }, 'MODEL_RESPONSES_CANCELLED'],
    [{ incomplete_details: { reason: 'unknown_reason' } }, 'MODEL_RESPONSES_INCOMPLETE'],
  ] as const) {
    const event = { type: 'incomplete_details' in response ? 'response.incomplete' : 'response.failed', response };
    const f = await fixture(t, () => ({ sse: true, body: `data: ${JSON.stringify(event)}\n\n` }));
    await assert.rejects(f.provider.generate(context()), (e: unknown) => {
      assert(e instanceof ModelRequestError); assert.equal(e.code, code); assert.equal(e.attempts, 1);
      assert.equal(e.diagnostics.eventType, event.type); assert.equal(e.status, 200); return true;
    });
    assert.equal(f.requests.length, 1);
  }
});

test('an unclassified Responses failure after a completed mutation preserves receipts without replaying the tool', async t => {
  let primaryCalls = 0, mutations = 0;
  const f = await fixture(t, path => path.startsWith('/primary')
    ? { sse: true, body: ++primaryCalls === 1 ? response([{ type: 'function_call', namespace: 'mewa', call_id: 'mutation_once', name: 'write_fixture', arguments: '{}' }])
      : `data: ${JSON.stringify({ type: 'response.failed', response: { error: null } })}\n\n` }
    : { body: answer('操作完成') });
  const ctx = context(); ctx.workspace = {
    identity: { mainPrompt: '', soul: '', memory: '', revision: 1, updatedAt: ctx.source.createdAt, memoryUpdatedAt: null },
    definitions: [{ type: 'function', function: { name: 'write_fixture', description: 'Write once', parameters: { type: 'object', properties: {} } } }],
    execute: async () => { mutations++; return { receipt: 'durable-mutation' }; }, onTool() {},
  };
  assert.equal(await f.provider.generate(ctx), '操作完成'); assert.equal(mutations, 1);
  assert.deepEqual(f.requests.map(r => r.body.model), ['gpt-6.1-terra', 'gpt-6.1-terra', 'deepseek-flash']);
  assert(f.requests[2].body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === 'mutation_once' && m.content.includes('durable-mutation')));
});


test('failover logs bounded upstream diagnostics without copying error messages', async t => {
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });
  const event = { type: 'response.failed', response: { status: 'failed', error: { code: 'new_provider_failure', type: 'server_error', message: 'PRIVATE_PROMPT' } } };
  const f = await fixture(t, path => path.startsWith('/primary')
    ? { sse: true, body: `data: ${JSON.stringify(event)}\n\n` } : { body: answer('已恢复') });
  assert.equal(await f.provider.generate(context()), '已恢复');
  const entry = warnings.find(args => args[0] === 'Agent model failover')?.[1] as any;
  assert.equal(entry.sourceId, 'fallback-source');
  assert.equal(entry.diagnostics.upstreamCode, 'new_provider_failure');
  assert.equal(entry.diagnostics.upstreamType, 'server_error');
  assert.equal(entry.diagnostics.eventType, 'response.failed');
  assert(!JSON.stringify(warnings).includes('PRIVATE_PROMPT'));
});

test('recoverable Responses failures use bounded same-model retries when no fallback is configured', async t => {
  let calls = 0;
  const f = await fixture(t, () => ({ sse: true, body: ++calls === 1
    ? `data: ${JSON.stringify({ type: 'response.failed', response: { error: null } })}\n\n`
    : response([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '恢复完成' }] }]) }), { fallback: undefined });
  assert.equal(await f.provider.generate(context()), '恢复完成');
  assert.deepEqual(f.requests.map(r => r.body.model), ['gpt-6.1-terra', 'gpt-6.1-terra']);
  const truncated = await fixture(t, () => ({ sse: true, body: `data: ${JSON.stringify({ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } })}\n\n` }), { fallback: undefined });
  await assert.rejects(truncated.provider.generate(context()), { code: 'MODEL_OUTPUT_TRUNCATED', attempts: 1 });
  assert.equal(truncated.requests.length, 1);
});
