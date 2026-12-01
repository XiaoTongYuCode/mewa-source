import assert from 'node:assert/strict';
import test from 'node:test';
import { concreteGoal, sideChatIntent, goalSetupGuidance } from './side-chats.js';
import type { Conversation, Message } from '../src/types.js';

test('only explicit new commissions automatically leave the main chat', () => {
  for (const text of ['我想设定一个职业目标', '帮我制定一个健康目标', 'I would like to set a Career goal']) assert.equal(sideChatIntent(text)?.purpose, 'goal', text);
  for (const text of ['帮我研究 Reachy Mini 的应用生态', '帮我制定一份转岗路线图', '帮我做一份进度 Excel', 'Could you write a Python exercise']) assert.equal(sideChatIntent(text)?.purpose, 'task', text);
  for (const text of ['hi', '在干嘛', '我想学吉他，最近太忙了', '你觉得设定职业目标有用吗？', '他说“帮我研究一下这个产品”', '查一下天气', '今天好累']) assert.equal(sideChatIntent(text), undefined, text);
});

test('a category or acknowledgement is not a concrete saved goal', () => {
  for (const text of ['我想设定一个职业目标', '我想设定一个health目标', 'I would like to set a Health goal', '好的', '开始吧', '10小时', 'https://example.com']) assert.equal(concreteGoal(text), undefined, text);
  assert.equal(concreteGoal('大模型算法工程师'), '大模型算法工程师');
  assert.equal(concreteGoal('我想设定一个目标：学大模型基础，手搓小 GPT'), '学大模型基础，手搓小 GPT');
});

test('goal guidance advances from one focused clarification into a saved goal and first action', () => {
  const chat: Conversation = { id: 'side', kind: 'direct', ownerId: 'me', memberIds: ['me', 'agent'], name: '学习目标', createdAt: new Date().toISOString(), thread: { parentId: 'main', purpose: 'goal', requestId: '1', requestSignature: 'hash', workId: 'saved-goal' } };
  const question: Message = { id: 'q', conversationId: 'side', senderId: 'agent', text: '你想达成什么？', createdAt: chat.createdAt, reactions: {} };
  const text = goalSetupGuidance(chat, [question]).join('\n');
  assert.match(text, /workId=saved-goal/);
  assert.match(text, /已经问过目标澄清/);
  assert.match(text, /今天可做的第一步/);
  assert.match(text, /不能因你交了一份计划就标记完成/);
  assert.deepEqual(goalSetupGuidance({ ...chat, thread: undefined }, [question]), []);
});
