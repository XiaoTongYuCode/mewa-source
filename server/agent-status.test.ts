import test from 'node:test';
import assert from 'node:assert/strict';
import { advanceAgentStatus, finishAgentTool } from './agent-status.js';
import type { AgentStatusActivity } from '../src/agent-status-types.js';

test('tool receipts survive later thinking and unsuccessful calls never become successful at run completion', () => {
  const initial: AgentStatusActivity = { id: 'run', principalId: 'corn', conversationId: 'chat', source: 'chat', phase: 'thinking', startedAt: '2026-10-12T00:00:00Z', updatedAt: '2026-10-12T00:00:00Z', tools: [] };
  let run = advanceAgentStatus(initial, 'tool', { toolName: 'web_fetch', toolId: 'first' });
  run = finishAgentTool(run, { toolName: 'web_fetch', toolId: 'first' }, false);
  run = advanceAgentStatus(run, 'thinking');
  assert.equal(run.toolName, undefined); assert.equal(run.tools[0].status, 'failed');
  run = advanceAgentStatus(run, 'tool', { toolName: 'calculate', toolId: 'second' });
  run = advanceAgentStatus(run, 'completed');
  assert.deepEqual(run.tools.map(tool => tool.status), ['failed', 'cancelled']);
});
