import test from 'node:test';
import assert from 'node:assert/strict';
import { chatCompletionOptions } from './provider-chat-options.js';
test('DeepSeek Flash tool history explicitly uses its supported non-thinking protocol, including fallback', () => {
  for (const model of ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro']) {
    assert.deepEqual(chatCompletionOptions('https://api.deepseek.com/v1', model, 'high'), { thinking: { type: 'disabled' } });
  }
  assert.deepEqual(chatCompletionOptions('https://compatible.example/v1', 'deepseek-flash', 'high'), { reasoning_effort: 'high' });
  assert.deepEqual(chatCompletionOptions('https://api.openai.com/v1', 'gpt-6.1-terra'), {});
});
