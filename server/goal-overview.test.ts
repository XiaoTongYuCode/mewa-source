import assert from 'node:assert/strict';
import test from 'node:test';
import { goalOverview } from './goal-overview.js';
import { createAgentWorkService, type AgentWorkState } from './agent-work.js';
import { goalGroups } from '../src/lib/goal-presentation.js';
import type { AgentSchedule } from '../src/agent-details-types.js';

test('future schedules and overall goals form separate nonempty groups without creating work', () => {
  const now = Date.parse('2026-10-21T04:00:00Z'), state: AgentWorkState = { items: [] };
  const service = createAgentWorkService({ state: () => state, commit() {}, now: () => now });
  const work = service.create({ title: '手搓 GPT', instruction: '先完成 attention 练习' }, { ownerId: 'me', agentId: 'corn', conversationId: 'learning', sourceKey: 'request' });
  const schedule: AgentSchedule = { id: 'reminder', agentId: 'corn', title: '续费前提醒', prompt: '到期前提醒我',
    schedule: { kind: 'once', runAt: '2026-11-06T02:00:00Z', timezone: 'Asia/Shanghai' }, status: 'active', nextRunAt: '2026-11-06T02:00:00Z',
    lastRunAt: null, lastRunStatus: null, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), revision: 1, running: false };
  const before = JSON.stringify({ state, schedule });
  const groups = goalGroups(goalOverview(state.items, [{ schedule, conversationId: 'direct-corn' }]));
  assert.deepEqual(groups.map(group => [group.kind, group.items.map(item => item.title)]), [['tracking', ['续费前提醒']], ['goals', ['手搓 GPT']]]);
  assert(work.nextReviewAt, 'internal review time is not a scheduled task');
  assert.equal(groups[1].items[0].id, work.id);
  assert.equal(groups[0].items[0].schedule?.nextRunAt, schedule.nextRunAt);
  assert.equal(JSON.stringify({ state, schedule }), before, 'overview reads must not create or mutate tasks');
  assert.deepEqual(goalGroups([work]).map(group => group.kind), ['goals']);
  assert.deepEqual(goalGroups([]), []);
  assert.deepEqual(goalGroups([work], true), []);
});

test('recurring executions stay one active tracking row with bounded history until the timer actually ends', () => {
  const state: AgentWorkState = { items: [] };
  const service = createAgentWorkService({ state: () => state, commit() {} });
  for (let i = 0; i < 3; i++) {
    const work = service.create({ title: '库存监控', instruction: '有货再提醒' }, { ownerId: 'me', agentId: 'corn', conversationId: 'direct-corn', sourceKey: `occurrence-${i}`, scheduleId: 'stock' });
    state.items[i].taskHistory = Array.from({ length: 3 }, (_, j) => ({ taskId: `task-${i}-${j}`, step: j + 1, status: 'completed', result: 'x'.repeat(4000) }));
    service.update(work.id, { revision: work.revision, action: 'complete', evidence: '本次已检查' }, { ownerId: 'me', agentId: 'corn', conversationId: 'direct-corn' });
  }
  const schedule: AgentSchedule = { id: 'stock', agentId: 'corn', title: '库存监控', prompt: '有货再提醒', schedule: { kind: 'interval', minutes: 60, timezone: 'Asia/Shanghai' },
    status: 'active', nextRunAt: '2026-11-06T02:00:00Z', lastRunAt: '2026-11-06T01:00:00Z', lastRunStatus: 'completed', createdAt: '2026-10-21T04:00:00Z', updatedAt: '2026-11-06T01:00:00Z', revision: 7, running: false };
  const items = goalOverview(state.items, [{ schedule, conversationId: 'direct-corn' }]);
  assert.equal(items.length, 1); assert.equal(items[0].status, 'waiting'); assert.equal(items[0].revision, 7);
  assert.equal(items[0].taskHistory.length, 5); assert(items[0].taskHistory.every(task => task.result!.length === 800));
  assert.deepEqual(goalGroups(items, true), []);
  schedule.status = 'completed'; schedule.nextRunAt = null;
  const ended = goalOverview(state.items, [{ schedule, conversationId: 'direct-corn' }]);
  assert.deepEqual(goalGroups(ended), []);
  assert.equal(goalGroups(ended, true)[0].items.length, 1);
});
