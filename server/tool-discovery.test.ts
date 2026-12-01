import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverTools } from './tool-discovery.js';
const tools = Array.from({ length: 12 }, (_, i) => ({ type: 'function' as const, function: { name: `tool_${i}`, description: 'Read data; use tool_11 for final output', parameters: { type: 'object', properties: {} } } }));
test('exact tool names win over description mentions and multilingual separators are supported', () => {
  assert.equal(discoverTools(tools, 'tool_11')[0].function.name, 'tool_11');
  assert.deepEqual(discoverTools(tools, 'tool_9，tool_10、tool_11').slice(0, 3).map(t => t.function.name), ['tool_9', 'tool_10', 'tool_11']);
  assert.equal(discoverTools(tools, '全部工具').length, 8);
  assert.equal(discoverTools(tools, 'missing').length, 0);
});
