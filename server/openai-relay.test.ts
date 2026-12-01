import assert from 'node:assert/strict';
import test from 'node:test';
import { proxyOpenAI } from '../services/google-proxy/lib/openai.js';
import { createModelTransport } from './model-transport.js';
const secret = 'relay-secret-with-at-least-32-characters';
function request(extra: Record<string, string> = {}, body: unknown = { model: 'gpt-6.1-terra', stream: true, input: 'test' }) {
  return new Request('https://relay.example/api/openai', { method: 'POST', body: JSON.stringify(body), headers: {
    authorization: `Bearer ${secret}`, 'x-mewa-openai-key': 'openai-test-key', 'x-mewa-openai-endpoint': '/v1/responses', ...extra,
  } });
}
test('relay requires its own credential and allows only fixed inference endpoints', async () => {
  let calls = 0;
  const upstream: typeof fetch = async () => { calls++; return new Response('unexpected'); };
  for (const [req, expected] of [
    [request({ authorization: 'Bearer wrong' }), 401],
    [request({ 'x-mewa-openai-endpoint': 'https://evil.example' }), 400],
    [request({ 'x-mewa-openai-endpoint': '/v1/files' }), 400],
    [request({}, { model: 'gpt-6-luna', stream: false }), 400],
    [request({ 'content-length': String(5 * 1024 * 1024) }), 413],
  ] as const) assert.equal((await proxyOpenAI(req, secret, upstream)).status, expected);
  assert.equal(calls, 0);
});
test('relay streams immediately, preserves retry status, separates credentials and propagates cancellation', async () => {
  const controller = new AbortController();
  let seenSignal: AbortSignal | undefined;
  let finish!: () => void;
  const upstream: typeof fetch = async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer openai-test-key');
    assert(!JSON.stringify(init?.headers).includes(secret));
    assert.equal(init?.redirect, 'error');
    assert.equal(JSON.parse(init?.body as string).store, false);
    seenSignal = init?.signal as AbortSignal;
    return new Response(new ReadableStream({ start(stream) {
      stream.enqueue(new TextEncoder().encode('data: first\n\n'));
      finish = () => stream.close();
    } }), { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'fixture', 'set-cookie': 'never-forward' } });
  };
  const req = new Request(request(), { signal: controller.signal });
  const response = await proxyOpenAI(req, secret, upstream);
  const reader = response.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: first\n\n');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(response.headers.get('x-request-id'), 'fixture');
  controller.abort(); assert.equal(seenSignal?.aborted, true); finish();
  const failed = await proxyOpenAI(request(), secret, async () => new Response('{}', { status: 429, headers: { 'retry-after': '2' } }));
  assert.equal(failed.status, 429); assert.equal(failed.headers.get('retry-after'), '2');
});
test('model transport relays only official OpenAI and keeps original streaming body and signal', async () => {
  const signal = new AbortController().signal;
  let calls = 0;
  const transport = createModelTransport({ proxyUrl: 'https://relay.example/api/openai', proxySecret: secret }, async (url, init) => {
    calls++; assert.equal(url, 'https://relay.example/api/openai');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), `Bearer ${secret}`);
    assert.equal(headers.get('x-mewa-openai-key'), 'project-key');
    assert.equal(init?.body, 'payload'); assert.equal(init?.signal, signal);
    return new Response('ok');
  });
  await transport('https://api.openai.com/v1/responses', { method: 'POST', headers: { Authorization: 'Bearer project-key' }, body: 'payload', signal });
  assert.throws(() => transport('https://api.deepseek.com/chat/completions', {}), /only accepts official/);
  assert.equal(calls, 1);
});
