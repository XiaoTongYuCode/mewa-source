import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentProgressTracker } from './agent-progress.js';

test('fresh evidence and actual file changes can continue indefinitely', () => {
  const progress = createAgentProgressTracker();
  for (let index = 0; index < 500; index++) {
    assert.equal(progress.observe('web_fetch', { url: `https://example.test/${index}` }, { text: `new evidence ${index}` }), false);
    assert.equal(progress.observe('write_file', { name: 'report.md', content: `completed section ${index}`, revision: index }, { saved: true, fileId: 'report' }), false);
  }
});

test('alternating old reads, fresh receipt IDs and changed search wording cannot hide a repeated evidence cycle', () => {
  const progress = createAgentProgressTracker();
  const observe = (index: number) => progress.observe('web_search', { query: `rephrased ${index}` }, {
    query: `rephrased ${index}`, results: [{ title: `fact ${index % 2}`, text: 'same evidence' }],
    resultRef: { id: `receipt-${index}` }, fetchedAt: new Date(index).toISOString(), reused: !!index,
  });
  assert.equal(observe(0), false); assert.equal(observe(1), false);
  for (let index = 2; index < 6; index++) assert.equal(observe(index), false);
  assert.equal(observe(6), true);
  const saved = progress.checkpoint('no_progress');
  assert.equal(saved.reason, 'no_progress');
  assert.equal(saved.observations.length, 7);
  assert.match(JSON.stringify(saved), /same evidence/);
});

test('new evidence resets stagnation and different pages remain real progress', () => {
  const progress = createAgentProgressTracker();
  for (let index = 0; index < 100; index++) {
    assert.equal(progress.observe('read_tool_result', { resultId: 'original', offset: index }, { content: `page ${index}`, offset: index }), false);
    for (let repeat = 0; repeat < 2; repeat++) assert.equal(progress.observe('read_tool_result', { resultId: 'original', offset: index }, { content: `page ${index}`, offset: index }), false);
  }
});

test('clock changes and repeated errors do not manufacture progress', () => {
  const progress = createAgentProgressTracker();
  assert.equal(progress.observe('web_fetch', {}, { error: 'unavailable', code: 'FETCH_FAILED' }), false);
  for (let index = 0; index < 2; index++) assert.equal(progress.observe('get_current_time', {}, { now: Date.now() + index }), false);
  assert.equal(progress.observe('get_current_time', {}, { now: Date.now() + 20 }), true);
});
