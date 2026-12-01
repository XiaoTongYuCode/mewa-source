import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { chatProviderConfig, proactiveProviderConfig } from './provider-config.js';
import { createRoutedReplyProvider, type ReplyContext } from './provider.js';
import { createSeed } from './seed.js';

test('OpenAI uses its dedicated key and Responses; legacy compatible settings remain supported', () => {
  const openai = chatProviderConfig({ MEWA_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'openai-test', MEWA_AI_MODEL: 'gpt-6.1-terra' });
  assert.equal(openai.apiKey, 'openai-test');
  assert.equal(openai.baseUrl, 'https://api.openai.com/v1');
  assert.equal(openai.protocol, 'responses');
  assert.equal(chatProviderConfig({ MEWA_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'global', MEWA_AI_API_KEY: 'scoped' }).apiKey, 'scoped');
  const legacy = chatProviderConfig({ MEWA_AI_BASE_URL: 'https://api.deepseek.com', MEWA_AI_API_KEY: 'legacy', MEWA_AI_MODEL: 'deepseek-flash' });
  assert.equal(legacy.apiKey, 'legacy');
  assert.equal(legacy.protocol, undefined);
  assert.equal(proactiveProviderConfig(legacy, {}), legacy);
  assert.equal(chatProviderConfig({ MEWA_AI_PROVIDER: 'openai', MEWA_AI_AUTH_MODE: 'chatgpt-plan', OPENAI_API_KEY: 'api' }).apiKey, undefined);
});

test('model-only wake overrides inherit the connection and allow independent budgets', () => {
  const chat = chatProviderConfig({ MEWA_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'test', MEWA_AI_MODEL: 'gpt-6.1-terra', MEWA_AI_OUTPUT_MAX_TOKENS: '8192' });
  const wake = proactiveProviderConfig(chat, { MEWA_PROACTIVE_AI_MODEL: 'gpt-6-luna', MEWA_PROACTIVE_AI_OUTPUT_MAX_TOKENS: '2048', MEWA_PROACTIVE_AI_REASONING_EFFORT: 'low' });
  assert.equal(wake.model, 'gpt-6-luna');
  assert.equal(wake.apiKey, chat.apiKey);
  assert.equal(wake.protocol, 'responses');
  assert.equal(wake.outputMaxTokens, 2048);
  assert.equal(chat.outputMaxTokens, 8192);
});

test('independent vendors never inherit chat credentials, endpoint or protocol', () => {
  const chat = chatProviderConfig({ MEWA_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'openai-test', MEWA_AI_MODEL: 'gpt-6.1-terra' });
  const env = { MEWA_PROACTIVE_AI_PROVIDER: 'deepseek', MEWA_PROACTIVE_AI_MODEL: 'deepseek-flash', DEEPSEEK_API_KEY: 'deepseek-test' };
  const wake = proactiveProviderConfig(chat, env);
  assert.equal(wake.apiKey, 'deepseek-test');
  assert.equal(wake.baseUrl, 'https://api.deepseek.com');
  assert.equal(wake.protocol, 'chat-completions');
  assert.throws(() => proactiveProviderConfig(chat, { ...env, DEEPSEEK_API_KEY: '' }), /Incomplete/);
  assert.throws(() => proactiveProviderConfig(chat, { MEWA_PROACTIVE_AI_BASE_URL: 'https://gateway.example/v1', MEWA_PROACTIVE_AI_MODEL: 'custom' }), /Incomplete/);
  assert.throws(() => chatProviderConfig({ MEWA_AI_PROVIDER: 'typo' }), /Invalid/);
});

test('global vendor keys are not sent to custom or lookalike endpoints', () => {
  for (const baseUrl of ['https://gateway.example/v1', 'https://api.openai.com.evil.example/v1', 'http://api.openai.com/v1', 'https://user@api.openai.com/v1', 'https://api.openai.com:8443/v1']) {
    const config = chatProviderConfig({ MEWA_AI_PROVIDER: 'openai', MEWA_AI_BASE_URL: baseUrl, OPENAI_API_KEY: 'private' });
    assert.equal(config.apiKey, undefined);
  }
});

test('chat and delegated work use the main model; every wake and review uses its own wire protocol and key', async t => {
  const requests: { path: string; key: string; model: string }[] = [];
  const gateway = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      requests.push({ path: req.url!, key: req.headers.authorization!, model: body.model });
      if (req.url === '/wake/responses') {
        const review = body.tools?.[0]?.tools?.some((tool: { name: string }) => tool.name === 'submit_idea_review');
        const output = review ? [{ type: 'function_call', namespace: 'mewa', call_id: 'review_1', name: 'submit_idea_review', arguments: JSON.stringify({ verdict: 'idea', reason: 'fixture', message: '', sourceUrls: [] }) }]
          : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已核实。' }] }];
        res.setHeader('content-type', 'text/event-stream');
        res.end(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } })}\n\n`);
      } else {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '已核实。' } }] }));
      }
    });
  });
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { gateway.closeAllConnections(); gateway.close(() => resolve()); }));
  const address = gateway.address(); assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const provider = createRoutedReplyProvider(
    { baseUrl: `${origin}/chat`, apiKey: 'main-key', model: 'main-model' },
    { baseUrl: `${origin}/wake`, apiKey: 'wake-key', model: 'gpt-6-luna', protocol: 'responses' },
  );
  const seed = createSeed(), conversation = seed.conversations.find(c => c.id === 'direct-corn')!;
  const source = { id: 'routing-fixture', conversationId: conversation.id, senderId: 'me', text: '你好', createdAt: new Date().toISOString(), reactions: {} };
  const context: ReplyContext = { agent: seed.principals.find(p => p.id === 'corn')!, conversation, source, principals: seed.principals, messages: [source] };
  await provider.generate(context);
  await provider.generate({ ...context, executionMode: 'background' });
  for (const kind of ['heartbeat', 'reaction', 'connector', 'schedule', 'task_completed', 'memory_review'] as const) {
    await provider.generate({ ...context, wake: { kind, eventId: kind, summary: 'fixture', occurredAt: source.createdAt } });
  }
  await provider.generate({ ...context, memoryReview: { messages: [], memory: '', revision: 1 } });
  let reviewed = false;
  await provider.generate({ ...context, ideaReview: { idea: {} as never, messages: [], evidence: [] }, onIdeaReview: () => { reviewed = true; } });
  assert(reviewed);
  assert.equal(requests.length, 10);
  assert(requests.slice(0, 2).every(r => r.path === '/chat/chat/completions' && r.key === 'Bearer main-key' && r.model === 'main-model'));
  assert(requests.slice(2).every(r => r.path === '/wake/responses' && r.key === 'Bearer wake-key' && r.model === 'gpt-6-luna'));
});

test('explicit providers can independently disable proactive work without affecting chat', () => {
  const provider = createRoutedReplyProvider({ baseUrl: 'https://api.openai.com/v1', apiKey: 'test', model: 'gpt-6.1-terra' }, {});
  assert.equal(provider.mode, 'openai-compatible');
  assert.equal(provider.proactiveMode, 'demo');
});
