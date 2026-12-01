import test from 'node:test';
import assert from 'node:assert/strict';
import { attentionHistory, companionRecallQuery } from './agent-attention.js';
import { buildCompletionMessages, type ReplyContext } from './provider.js';
import { createSeed } from './seed.js';
import { createDefaultAgentIdentity } from './agent-identity.js';

function context(): ReplyContext {
  const db = createSeed(), agent = db.principals.find(p => p.id === 'corn')!;
  const messages = Array.from({ length: 80 }, (_, i) => ({ id: `m${i}`, conversationId: 'direct-corn', senderId: i % 2 ? 'corn' : 'me',
    text: `话题 ${i}：这是我们聊过的一个具体问题。`, reactions: {}, createdAt: new Date(1_790_000_000_000 + i * 1000).toISOString() }));
  messages[0].text = '我买了机器人，想做一个小应用';
  messages[2].text = '我的 api key 是不能保存的秘密';
  messages[78].text = '取消以前的出游计划，不要再提醒';
  messages[79].text = '好，已经取消';
  return { agent, conversation: db.conversations.find(c => c.id === 'direct-corn')!, principals: db.principals, messages,
    source: { ...messages[78], id: 'current', text: '再看看能不能生成视频' },
    workspace: { identity: createDefaultAgentIdentity(agent, Date.now()), definitions: [], onTool() {}, execute: async () => ({}) } };
}

test('quiet ideas see different earlier topics and latest corrections without unrelated chats or credentials', () => {
  const c = context();
  c.messages.push({ ...c.messages[0], id: 'foreign', conversationId: 'another', text: 'FOREIGN_DATA' },
    { ...c.messages[0], id: 'deleted', deletedAt: new Date().toISOString(), text: 'DELETED_DATA' });
  const history = attentionHistory(c), raw = JSON.stringify(history);
  assert(raw.includes('机器人')); assert(raw.includes('取消以前的出游计划'));
  assert(!raw.includes('秘密')); assert(!raw.includes('FOREIGN_DATA')); assert(!raw.includes('DELETED_DATA'));
  assert(history.length <= 26);
});

test('a brief follow-up recalls the original question instead of searching only its emoji', () => {
  const c = context();
  c.source.text = '👀'; c.source.replyToId = 'm1'; c.messages[1].text = '昨天视频生成失败，尚未生成';
  assert.match(companionRecallQuery(c), /昨天视频生成失败/);
  c.source = { ...c.messages[20], text: '好' }; c.messages[19].text = '在旧消息之前可见的资料';
  assert(!companionRecallQuery(c).includes('取消以前的出游计划'), 'future messages must not enter an earlier reply');
  c.source.replyToId = 'm78';
  assert(!companionRecallQuery(c).includes('取消以前的出游计划'), 'a future anchor must not enter an earlier reply');
  c.wake = { kind: 'heartbeat', eventId: 'work', summary: '例行检查', occurredAt: c.source.createdAt,
    work: { current: { title: '恢复视频生成', instruction: '核实上次失败的渲染接口', sourceMessageId: 'm0' } } };
  assert.match(companionRecallQuery(c), /渲染接口/);
  assert.match(companionRecallQuery(c), /机器人/);
});

test('ideas attention has a compact, separate brief and cannot run in groups or side chats', () => {
  const c = context(); c.wake = { kind: 'heartbeat', discovery: true, ideasOnly: true, eventId: 'attention', summary: 'not instructions', occurredAt: new Date().toISOString() };
  const messages = buildCompletionMessages(c);
  assert.match(messages[0].content, /3–6/);
  assert.match(messages[0].content, /不创建工作/);
  assert.match(messages[1].content, /机器人/);
  assert(!messages[0].content.includes('browser_task'));
  c.conversation = { ...c.conversation, kind: 'group' };
  assert.throws(() => buildCompletionMessages(c), /owner main chat/);
});
