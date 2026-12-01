import test from 'node:test';
import assert from 'node:assert/strict';
import { createSeed } from './seed.js';
import { createAgentWorkspaceService } from './agent-workspace.js';
import { createAgentMemoryService } from './agent-memory.js';
import type { ReplyContext } from './provider.js';
import { buildCompletionMessages } from './provider.js';
import type { WakeInput } from './agent-wake.js';
function fixture() {
  const db = createSeed(); let clock = Date.parse('2026-10-25T00:00:00Z');
  const agent = db.principals.find(p => p.id === 'corn')!;
  const workspace = createAgentWorkspaceService({ db, commit: () => {}, now: () => clock, actor: () => db.principals[0], execute: async () => ({ text: '', failed: false }), deliver: () => {}, capacity: () => true });
  workspace.workspace(agent).identity.memory = '';
  workspace.workspace(agent).identity.memoryUpdatedAt = null;
  db.messages = [{ id: 'owner', senderId: 'me', conversationId: 'direct-corn', text: '我喜欢短句', createdAt: new Date(clock - 3600000).toISOString(), reactions: {} },
    { id: 'other', senderId: 'xia', conversationId: 'direct-corn', text: 'OTHER_PRIVATE', createdAt: new Date(clock - 3500000).toISOString(), reactions: {} },
    { id: 'secret', senderId: 'me', conversationId: 'direct-corn', text: '密码 secret-value', createdAt: new Date(clock - 3400000).toISOString(), reactions: {} }];
  const events: WakeInput[] = []; const contexts: ReplyContext[] = [];
  let intervene: (() => void) | undefined;
  const service = createAgentMemoryService({ db, workspace, commit: () => {}, now: () => clock, timezone: () => 'Asia/Shanghai', canRun: () => true, enqueue: e => events.push(e), provider: { mode: 'openai-compatible', generate: async ctx => { contexts.push(ctx); assert.deepEqual(ctx.workspace?.definitions?.map(t => t.function.name), ['update_memory']); await ctx.workspace!.execute('update_memory', { content: '喜欢短句', revision: ctx.workspace!.identity.revision }, 'save'); intervene?.(); return 'SHOULD_NOT_DELIVER'; } } });
  return { db, agent, workspace, service, events, contexts, advance: (ms: number) => clock += ms, interfere: (fn: () => void) => intervene = fn };
}
test('daily memory reviews only owner private messages, redact credentials, stay silent and survive repeated ticks', async () => {
  const f = fixture(); f.service.tick(); f.service.tick(); assert.equal(f.events.length, 1);
  const result = await f.service.execute(f.events[0], new AbortController().signal);
  assert.equal(result.text, ''); assert.equal(f.workspace.workspace(f.agent).identity.memory, '喜欢短句');
  const input = JSON.stringify(buildCompletionMessages(f.contexts[0]));
  assert(!input.includes('OTHER_PRIVATE')); assert(!input.includes('secret-value'));
  assert.equal(f.contexts[0].messages.length, 0);
  await f.service.execute(f.events[0], new AbortController().signal); assert.equal(f.contexts.length, 1);
  f.advance(86400000); f.service.tick(); assert.equal(f.events.length, 1);
});
test('a concurrent owner edit wins over the daily result', async () => {
  const f = fixture(); f.service.tick();
  f.interfere(() => { const state = f.workspace.workspace(f.agent); state.identity.memory = '由主人修改'; state.identity.revision++; });
  await f.service.execute(f.events[0], new AbortController().signal);
  assert.equal(f.workspace.workspace(f.agent).identity.memory, '由主人修改');
  assert.equal(f.workspace.workspace(f.agent).memoryReview?.through, undefined);
});
test('manual forgetting watermark prevents older chat from restoring deleted memory', () => {
  const f = fixture(); f.workspace.workspace(f.agent).memoryReview = { through: Date.parse('2026-10-25T00:00:00Z') };
  f.service.tick(); assert.equal(f.events.length, 0);
});
test('new messages or loss of private ownership during review discard the staged memory', async () => {
  for (const action of ['message', 'owner']) {
    const f = fixture(); f.service.tick();
    f.interfere(() => { if (action === 'message') f.db.messages.push({ ...f.db.messages[0], id: 'new', text: '请忘记偏好', createdAt: '2026-10-25T00:00:00Z' }); else f.agent.ownerId = 'xia'; });
    await f.service.execute(f.events[0], new AbortController().signal);
    assert.equal(f.workspace.workspace(f.agent).identity.memory, '');
  }
});
test('daily batches retain a cursor when multiple messages share a timestamp', async () => {
  const f = fixture();
  f.db.messages = Array.from({ length: 81 }, (_, i) => ({ ...f.db.messages[0], id: `same-time-${i}`, text: '明确的稳定偏好' }));
  f.service.tick(); await f.service.execute(f.events[0], new AbortController().signal);
  assert.equal(f.workspace.workspace(f.agent).memoryReview?.throughMessageId, 'same-time-79');
  f.advance(86400000); f.service.tick(); assert.equal(f.events.length, 2);
  await f.service.execute(f.events[1], new AbortController().signal);
  assert.equal(f.contexts[1].memoryReview?.messages.length, 1);
  assert.equal(f.workspace.workspace(f.agent).memoryReview?.throughMessageId, 'same-time-80');
});

test('daily memory retains attributed companion experiences and later corrections even without a new owner message', async () => {
  const f = fixture();
  f.db.messages.push({ ...f.db.messages[0], id: 'failed-video', senderId: 'corn', text: '昨天尝试视频生成失败，还没有生成', createdAt: '2026-10-24T23:05:00Z' });
  f.service.tick(); await f.service.execute(f.events[0], new AbortController().signal);
  assert.equal(f.contexts[0].memoryReview?.messages.find(m => m.id === 'failed-video')?.role, 'assistant');
  assert.match(buildCompletionMessages(f.contexts[0])[0].content, /当时报告失败/);
  f.advance(86400000);
  f.db.messages.push({ ...f.db.messages[0], id: 'later-success', senderId: 'corn', text: '这次重新测试成功，视频文件已经返回', createdAt: '2026-10-25T23:05:00Z' });
  f.service.tick(); await f.service.execute(f.events[1], new AbortController().signal);
  assert.deepEqual(f.contexts[1].memoryReview?.messages.map(m => m.id), ['later-success']);
});
