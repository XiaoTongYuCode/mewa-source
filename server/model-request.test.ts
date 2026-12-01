import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelRequestError, retryAfterMs, retryModelRequest } from './model-request.js';

test('transient model failures retry twice, while permanent failures and cancellation stop', async () => {
  let calls = 0;
  await assert.rejects(retryModelRequest(async () => {
    calls++;
    throw new ModelRequestError('MODEL_HTTP_ERROR', true, 503);
  }, { signal: AbortSignal.timeout(5000), onRetry() {} }), (error: unknown) =>
    error instanceof ModelRequestError && error.attempts === 3 && error.status === 503);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(retryModelRequest(async () => {
    calls++;
    throw new ModelRequestError('MODEL_HTTP_ERROR', false, 401);
  }, { signal: AbortSignal.timeout(5000), onRetry() { assert.fail('401 must not retry'); } }));
  assert.equal(calls, 1);
  const controller = new AbortController();
  calls = 0;
  await assert.rejects(retryModelRequest(async () => {
    calls++;
    throw new ModelRequestError('MODEL_HTTP_ERROR', true, 429, 60_000);
  }, { signal: controller.signal, onRetry() { controller.abort(); } }));
  assert.equal(calls, 1);
});

test('a stalled physical request can time out and retry inside the overall deadline', async () => {
  let calls = 0;
  const result = await retryModelRequest(async signal => {
    if (++calls > 1) return 'recovered';
    await new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('request was not aborted')), 2000);
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
    return 'unreachable';
  }, { signal: AbortSignal.timeout(3000), attemptTimeoutMs: 20, onRetry(error) { assert.equal(error.code, 'MODEL_REQUEST_TIMEOUT'); } });
  assert.equal(result, 'recovered');
  assert.equal(calls, 2);
  assert.equal(retryAfterMs('2'), 2000);
  assert.equal(retryAfterMs('invalid'), 0);
});


test('physical response activity renews inactivity timeout without a total request deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const result = await retryModelRequest(async (signal, activity) => {
    for (let step = 0; step < 6; step++) {
      t.mock.timers.tick(20); activity(); assert.equal(signal.aborted, false);
    }
    return 'complete';
  }, { signal: controller.signal, attemptTimeoutMs: 50, onRetry() { assert.fail('healthy response must not retry'); } });
  assert.equal(result, 'complete');
});

test('failure diagnostics retain bounded machine fields and user messages distinguish failure causes', async () => {
  const { canFailOverModel, replyFailureMessage } = await import('./model-request.js');
  const error = new ModelRequestError('MODEL_OUTPUT_TRUNCATED', false, 200, 0, {
    eventType: 'response.incomplete', incompleteReason: 'max_output_tokens', requestId: 'req_fixture',
    upstreamCode: 'sk-secret', upstreamType: 'private message\nAuthorization: secret',
    responseStatus: 'x'.repeat(97),
    ...{ message: 'private prompt', body: 'private body' },
  });
  assert.deepEqual(error.diagnostics, { eventType: 'response.incomplete', incompleteReason: 'max_output_tokens', requestId: 'req_fixture' });
  assert(canFailOverModel(error));
  assert.match(replyFailureMessage(error), /长度上限/);
  for (const code of ['MODEL_RESPONSES_REFUSAL', 'MODEL_INVALID_REQUEST', 'MODEL_UPSTREAM_LIMIT', 'MODEL_RESPONSES_CANCELLED', 'MODEL_RESPONSES_INCOMPLETE']) {
    const stopped = new ModelRequestError(code);
    assert.equal(canFailOverModel(stopped), false);
    assert(!replyFailureMessage(stopped).includes('格式异常'));
  }
});
