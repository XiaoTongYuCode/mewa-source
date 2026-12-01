import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentIdeasService, type AgentIdeasState } from './agent-ideas.js';
import { createAgentWakeService, type AgentWakeState } from './agent-wake.js';

const scope = { ownerId: 'owner', agentId: 'agent', conversationId: 'private' };
const input = () => ({ topicKey: 'mail-delivery', title: '核对投递配置', summary: '已发现投递设置的新变化', reason: '对应你上次反馈的验证码问题', nextStep: '核实投递记录并交付检查清单', evidence: '主人提到验证码未收到；仍需核对具体记录', category: 'work', sourceMessageIds: ['source'], assessment: { relevance: 3, value: 3, novelty: 3, confidence: 3, timing: 3 }, notify: true, notificationReason: '即将上线，当前需要核实' });
function fixture() {
  const state: AgentIdeasState = { items: [] };
  let now = Date.parse('2026-10-21T04:00:00Z'), sourceExists = true, fail = false;
  const service = createAgentIdeasService({ state: () => state, now: () => now, validSource: (id, s) => sourceExists && id === 'source' && s.ownerId === scope.ownerId && s.conversationId === scope.conversationId, commit() { if (fail) throw Error('disk'); } });
  return { service, state, advance: (ms: number) => { now += ms; }, removeSource: () => { sourceExists = false; }, fail: (v: boolean) => { fail = v; } };
}
test('ideas require scoped source evidence and usefulness; saving does not authorize execution', () => {
  const f = fixture();
  assert.throws(() => f.service.save(input(), { ...scope, ownerId: 'other' }, '1', true));
  assert.throws(() => f.service.save({ ...input(), sourceMessageIds: ['fabricated'] }, scope, '1', true));
  assert.equal(f.service.save({ ...input(), assessment: { ...input().assessment, value: 1 } }, scope, '1', true).saved, false);
  const ordinary = f.service.save(input(), scope, '2', false).idea!;
  assert.equal(ordinary.status, 'suggested'); assert.equal(ordinary.workId, undefined);
  assert.equal(ordinary.delivery, 'ideas'); assert.equal(f.service.notification('2', scope), undefined);
  assert.deepEqual(f.service.list({ ...scope, agentId: 'other' }), []);
});
test('delivery revalidates expiry, deleted evidence and dismissal; dedupe persists across runs', () => {
  for (const invalidate of ['expire', 'source', 'dismiss']) {
    const f = fixture(); const idea = f.service.save(input(), scope, '1', true).idea!;
    assert.equal(f.service.notification('1', scope), undefined);
    const checked = f.service.review(idea.id, scope, '1', { verdict: 'notify', reason: '来源已核实', message: '你关心的事情有了新进展。', sourceUrls: [] });
    assert.equal(f.service.notification('1', scope)?.id, idea.id);
    assert.equal(f.service.save(input(), scope, '2', true).saved, false);
    if (invalidate === 'expire') f.advance(8 * 86_400_000);
    if (invalidate === 'source') f.removeSource();
    if (invalidate === 'dismiss') f.service.dismiss(idea.id, scope, checked.revision);
    assert.equal(f.service.canNotify(idea.id, scope), false);
    assert.equal(f.service.list(scope).length, 0);
    if (invalidate === 'dismiss') assert.equal(f.service.save({ ...input(), summary: '模型尝试换一种说法' }, scope, '3', true).saved, false);
  }
});
test('accept retries recover the same goal after a persistence failure and reject stale revisions', () => {
  const f = fixture(); const idea = f.service.save(input(), scope, '1', false).idea!;
  assert.throws(() => f.service.accept(idea.id, scope, 0, () => ({ id: 'bad' })));
  const created = new Map<string, { id: string }>();
  const create = (item: { id: string }) => { if (!created.has(item.id)) created.set(item.id, { id: 'goal-1' }); return created.get(item.id)!; };
  f.fail(true); assert.throws(() => f.service.accept(idea.id, scope, idea.revision, create));
  assert.equal(f.service.get(idea.id, scope).status, 'suggested');
  f.fail(false); const accepted = f.service.accept(idea.id, scope, idea.revision, create);
  assert.equal(f.service.accept(idea.id, scope, idea.revision, create).workId, accepted.workId);
  assert.equal(created.size, 1); assert.equal(f.service.canNotify(idea.id, scope), false);
});

test('expired suggestions can be revalidated without resurrecting accepted or dismissed ideas', () => {
  for (const status of ['suggested', 'dismissed', 'accepted']) {
    const f = fixture(); const idea = f.service.save(input(), scope, 'old', false).idea!;
    if (status === 'dismissed') f.service.dismiss(idea.id, scope, idea.revision);
    if (status === 'accepted') f.service.accept(idea.id, scope, idea.revision, () => ({ id: 'work' }));
    f.advance(8 * 86_400_000);
    const saved = f.service.save(input(), scope, 'fresh', true);
    assert.equal(saved.saved, status === 'suggested');
    assert.equal(f.service.list(scope).length, 0, 'renewal still needs a fresh evidence review');
    if (saved.saved) {
      f.service.review(idea.id, scope, 'fresh', { verdict: 'idea', reason: '仍是有效的下一步', message: '', sourceUrls: [] });
      assert.equal(f.service.list(scope).length, 1);
    }
  }
});
test('discovery has a separate daily budget, cannot execute every tick and rechecks notification eligibility', async () => {
  let now = Date.parse('2026-10-21T04:00:00Z'), calls = 0, deliveries = 0;
  const state: AgentWakeState = { events: [], policies: {} };
  const service = createAgentWakeService({ state: () => state, commit() {}, now: () => now, valid: () => true, busy: () => false,
    candidates: () => [{ ...scope, discovery: true, lastHumanAt: now - 600_000, fingerprint: String(calls), hasOpenWork: true }],
    execute: async () => { calls++; return { text: 'new finding', ideaId: 'idea', revisitAfterSeconds: 21600 }; }, deliverable: () => false, deliver: () => { deliveries++; } });
  service.policy('agent').quietStart = service.policy('agent').quietEnd = 0;
  for (let i = 0; i < 8; i++) { await service.tick(true); await new Promise<void>(resolve => setImmediate(resolve)); now += 60_000; }
  assert.equal(calls, 4); assert.equal(deliveries, 0);
  assert(!state.events.some(e => e.status === "pending"));
  service.close();
});


test('failed read-only discovery retries once after backoff in the same daily slot and rechecks cancellation', async () => {
 for (const stop of [false,true]) {
  let now=Date.parse('2026-10-21T04:00:00Z'),calls=0,valid=true;
  const state:AgentWakeState={events:[],policies:{}};
  const service=createAgentWakeService({state:()=>state,commit(){},now:()=>now,valid:()=>valid,busy:()=>false,candidates:()=>[],execute:async()=>{calls++;throw Error('transient');},deliver(){throw Error('must not notify');}});
  service.enqueue({...scope,id:'retry',eventId:'retry',kind:'heartbeat',discovery:true,occurredAt:new Date(now).toISOString(),summary:'review'});
  const policy=service.policy('agent');policy.discoveryDay='2026-10-21';policy.discoveryCount=3;
  await service.tick(false);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);assert.equal(policy.discoveryCount,4);assert.equal(state.events[0].status,'failed');
  now+=299999;await service.tick(false);assert.equal(calls,1);
  if(stop)valid=false;
  now++;await service.tick(false);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,stop?1:2);assert.equal(policy.discoveryCount,4);
  now+=600000;await service.tick(false);assert.equal(calls,stop?1:2);service.close();
 }
});

test('bundle selection limits the accepted work and rejects changed or invalid retries', () => {
  const f = fixture();
  const components = [
    { id: 'compare', title: '比较方法', description: '列出可行选择', instruction: '仅比较两种公开资料整理方法' },
    { id: 'watch', title: '持续关注', description: '检查新资料', instruction: '每周检查资料更新' },
  ];
  const idea = f.service.save({ ...input(), components, howItWorks: '先选要做的内容，再开始。' }, scope, 'bundle', false).idea!;
  let calls = 0;
  const create = (item: typeof idea) => { calls++; assert.equal(item.nextStep, '比较方法\n仅比较两种公开资料整理方法'); assert.deepEqual(item.acceptedComponentIds, ['compare']); return { id: 'selected-work' }; };
  for (const ids of [[], ['other'], ['compare', 'compare'], 'compare', [1]]) assert.throws(() => f.service.accept(idea.id, scope, idea.revision, create, ids));
  assert.throws(() => f.service.accept(idea.id, { ...scope, ownerId: 'stranger' }, idea.revision, create, ['compare']));
  const accepted = f.service.accept(idea.id, scope, idea.revision, create, ['compare']);
  assert.deepEqual(accepted.acceptedComponentIds, ['compare']);
  assert.equal(f.service.accept(idea.id, scope, idea.revision, create, ['compare']).workId, 'selected-work');
  assert.throws(() => f.service.accept(idea.id, scope, idea.revision, create, ['watch']));
  assert.equal(calls, 1);
  assert.throws(() => fixture().service.save({ ...input(), components: [components[0], components[0]] }, scope, 'bad', false));
  assert.throws(() => fixture().service.save({ ...input(), components: components.map(c => ({ ...c, injected: true })) }, scope, 'bad', false));
});

test('more-like feedback is owner scoped, durable, idempotent and never starts work', () => {
  const f = fixture(); const idea = f.service.save(input(), scope, 'first', false).idea!;
  assert.throws(() => f.service.moreLike(idea.id, { ...scope, ownerId: 'stranger' }, idea.revision));
  assert.throws(() => f.service.moreLike(idea.id, scope, 0));
  f.fail(true); assert.throws(() => f.service.moreLike(idea.id, scope, idea.revision));
  assert.equal(f.service.get(idea.id, scope).moreLikeAt, undefined);
  f.fail(false); const liked = f.service.moreLike(idea.id, scope, idea.revision);
  assert(liked.moreLikeAt); assert.equal(liked.status, 'suggested'); assert.equal(liked.workId, undefined);
  assert.equal(f.service.moreLike(idea.id, scope, idea.revision).revision, liked.revision);
  const revised = f.service.save({ ...input(), summary: '新的一轮有不同依据' }, scope, 'next', false).idea!;
  assert.equal(revised.moreLikeAt, liked.moreLikeAt);
});
