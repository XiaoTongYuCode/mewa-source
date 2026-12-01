import test from 'node:test';
import assert from 'node:assert/strict';
import { personActivityLabel, personPresence } from './agent-presence.js';
import type { AgentStatusActivity } from '../agent-status-types.js';
const now = Date.parse('2026-10-12T00:00:00Z');
const activity = (phase: AgentStatusActivity['phase'], fields: Partial<AgentStatusActivity> = {}): AgentStatusActivity => ({ id: 'run', principalId: 'corn', conversationId: 'private', source: 'chat', phase, startedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), tools: [], ...fields });

test('connecting hides stale activity without reporting a network failure', () => {
  const presence = personPresence([activity('failed')], 'connecting', true, now);
  assert.equal(presence.label, '正在连接…');
  assert.equal(presence.tone, 'resting');
  assert.equal(presence.hasCurrentActivity, false);
  assert.equal(personPresence([], false, true, now).label, '暂时联系不上');
});

test('presence uses a closed human vocabulary even for unknown tools or private task text', () => {
  assert.equal(personActivityLabel(activity('thinking')), '在想事情');
  assert.equal(personActivityLabel(activity('tool', { toolName: 'web_search' })), '在查资料');
  assert.equal(personActivityLabel(activity('tool', { toolName: 'google_mail_read' })), '在看邮件');
  assert.equal(personActivityLabel(activity('tool', { toolName: 'future_secret_tool', title: 'PRIVATE_TASK_SECRET' })), '在忙事情');
  assert.equal(personActivityLabel(activity('responding', { source: 'heartbeat' })), '在整理想法');
  for (const phase of ['queued','thinking','tool','responding','running','waiting','waiting_approval','waiting_input','paused','blocked','completed','failed','cancelled'] as const) {
    const label = personActivityLabel(activity(phase));
    assert(label.length <= 8);
    assert(!/AI|bot|agent|工具|任务|模型|生成|后台|执行|推理|token|PRIVATE/i.test(label));
  }
});
test('current conversation comes first while simultaneous work and approvals remain visible', () => {
  const result = personPresence([activity('thinking', { id: 'background', source: 'background' }), activity('waiting_approval', { id: 'approval', source: 'approval' }), activity('tool', { toolName: 'web_search' })], true, true, now);
  assert.equal(result.label, '在查资料'); assert.equal(result.activeCount, 2); assert.equal(result.activities.length, 3);
  assert.equal(personPresence([activity('waiting_approval'), activity('thinking', { source: 'background' })], true, true, now).label, '等你确认');
});
test('disconnection masks stale activity and completed presence returns to availability', () => {
  assert.equal(personPresence([activity('tool')], false, true, now).label, '暂时联系不上');
  assert.equal(personPresence([activity('completed')], true, true, now + 11_000).label, '在这里');
  assert.equal(personPresence([activity('failed')], true, true, now + 30_000).label, '没能办好');
  assert.equal(personPresence([], true, false, now).label, '暂时不在');
});

test('old blocked work stays in details without permanently overriding current availability', () => {
  const blocked = activity('blocked', { id: 'work:old', source: 'work', updatedAt: new Date(now - 120_000).toISOString() });
  const presence = personPresence([blocked], true, true, now);
  assert.equal(presence.label, '在这里'); assert.equal(presence.tone, 'available');
  assert.equal(presence.activities[0].phase, 'blocked');
  assert.equal(presence.hasCurrentActivity, false);
  assert.equal(personPresence([blocked, activity('completed')], true, true, now).label, '刚忙完');
  assert.equal(personPresence([blocked, activity('tool', { toolName: 'run_code' })], true, true, now).label, '在算东西');
  assert.equal(personPresence([activity('blocked', { source: 'work' })], true, true, now).label, '遇到点困难');
  assert.equal(personPresence([blocked, activity('waiting_approval', { source: 'approval' })], true, true, now).label, '等你确认');
});
