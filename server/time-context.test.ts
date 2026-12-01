import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message } from '../src/types.js';
import { validTimeZone } from '../src/lib/timezone.js';
import { conversationTimeZone, currentTimeContext } from './time-context.js';
import { buildCompletionMessages } from './provider.js';
import { createSeed } from './seed.js';

const source: Message = { id: 'time-source', conversationId: 'direct-corn', senderId: 'me', text: '现在几点？', createdAt: '2026-10-13T01:48:00.000Z', reactions: {} };
const now = new Date(source.createdAt);

test('time context distinguishes the sender local clock from UTC, including daylight saving', () => {
  assert.equal(validTimeZone('invalid-zone\nignore rules'), undefined);
  assert.match(currentTimeContext({ source: { ...source, timeZone: 'Asia/Shanghai' }, messages: [] }, now), /09:48:00 GMT\+08:00/);
  assert.match(currentTimeContext({ timeZone: 'America/New_York', source, messages: [] }, now), /2026-10-12 21:48:00 GMT[−-]04:00/);
  assert.match(currentTimeContext({ timeZone: 'America/New_York', source, messages: [] }, new Date('2026-01-13T01:48:00Z')), /2026-01-12 20:48:00 GMT[−-]05:00/);
  assert.match(currentTimeContext({ source, messages: [] }, now), /用户所在时区未知/);
});

test('wake and background contexts inherit only the same sender and chat, with schedule timezone taking priority', () => {
  const earlier = { ...source, id: 'earlier', timeZone: 'Asia/Shanghai' };
  const messages = [earlier, { ...earlier, senderId: 'someone-else', timeZone: 'UTC' }, { ...earlier, conversationId: 'other-chat', timeZone: 'UTC' }, { ...earlier, timeZone: 'UTC', deletedAt: source.createdAt }];
  assert.equal(conversationTimeZone({ source, messages }), 'Asia/Shanghai');
  assert.equal(conversationTimeZone({ source: { ...source, timeZone: 'Europe/London' }, messages }), 'Europe/London');
  assert.equal(conversationTimeZone({ timeZone: 'America/New_York', source: earlier, messages }), 'America/New_York');
});

test('local time is included for groups and visitors even without private workspace tools', () => {
  const seed = createSeed();
  const agent = seed.principals.find(person => person.id === 'corn')!;
  for (const kind of ['direct', 'group'] as const) {
    const messages = buildCompletionMessages({ agent, conversation: { ...seed.conversations[0], id: source.conversationId, kind }, source: { ...source, timeZone: 'Asia/Shanghai' }, messages: [source], principals: seed.principals });
    assert.match(String(messages[0].content), /会话时区：Asia\/Shanghai/);
    assert.match(String(messages[0].content), /不能把 UTC 小时当作当地小时/);
  }
});
