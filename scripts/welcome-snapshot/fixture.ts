import type { Bootstrap, Message } from '../../src/types';

export const actorId = 'welcome-you';
export const initialConversationId = 'welcome-tonight';
const xiaId = 'welcome-xia';
const mewaId = 'welcome-mewa';
const createdAt = '2026-10-19T13:32:00.000Z';
const groupIds = [xiaId, actorId, mewaId];

function message(id: string, senderId: string, text: string, seconds: number, conversationId = initialConversationId): Message {
  const at = new Date(Date.parse(createdAt) + seconds * 1000).toISOString();
  const recipients = (conversationId === 'welcome-private' ? [actorId, mewaId] : groupIds).filter(id => id !== senderId);
  return {
    id, conversationId, senderId, text, createdAt: at,
    reactions: {}, recipientIds: recipients,
    readBy: Object.fromEntries(recipients.map(id => [id, new Date(Date.parse(at) + 2000).toISOString()])),
  };
}

// Fictional, intentionally public dialogue. These are fixture records, never
// an export of an account, a database, or actual AI replies.
export const initialFixture: Bootstrap = {
  version: 1,
  revision: 1,
  provider: 'demo',
  principals: [
    { id: actorId, name: '你', kind: 'human', avatar: '', bio: '', online: true },
    { id: xiaId, name: '小夏', kind: 'human', avatar: '', bio: '今晚再聊一会儿。', online: true },
    { id: mewaId, name: 'Mewa', kind: 'agent', avatar: '', bio: '和你一起，把想法接着聊下去。', online: true, ownerId: actorId, avatarAppearance: { shape: 'cercle', color: 'bleu' } },
  ],
  friendIds: [xiaId, mewaId],
  conversations: [
    { id: initialConversationId, name: '今晚不早睡', kind: 'group', memberIds: groupIds, ownerId: actorId, createdAt },
    { id: 'welcome-ideas', name: '给灵感留个位置', kind: 'group', memberIds: groupIds, ownerId: actorId, createdAt },
    { id: 'welcome-private', name: '和 Mewa 聊聊', kind: 'direct', memberIds: [actorId, mewaId], ownerId: actorId, createdAt },
  ],
  messages: [
    message('welcome-message-1', xiaId, '来个海龟汤？别恐怖的，我一个人在家。', 0),
    message('welcome-message-2', actorId, '@Mewa 你当主持吧，我俩都想猜。', 18),
    message('welcome-message-3', mewaId, '一个人推着车来到旅馆前，发现自己破产了。为什么？你们问，我只回答“是”“不是”或“不重要”。', 28),
    message('welcome-message-4', xiaId, '@Mewa 车坏了，修车太贵？', 52),
    message('welcome-message-5', mewaId, '不是。', 55),
    message('welcome-message-6', actorId, '等等，@Mewa 这个车能拿在手里吗？', 72),
    message('welcome-message-7', mewaId, '是。', 76),
    message('welcome-message-8', xiaId, '先别说答案，我好像懂了！', 93),
    message('welcome-ideas-1', xiaId, '今晚的月亮，也有名字了。', -300, 'welcome-ideas'),
    message('welcome-private-1', mewaId, '先给自己留一点空白。', -600, 'welcome-private'),
  ],
  replying: [],
  agentRequests: [],
  avatarActivities: [],
  avatarEvents: [],
  agentActivities: [],
};

// Explicit locale affects only these fictional records; actual chat content is never translated.
export const snapshotLocale = new URLSearchParams(location.search).get('lang') === 'en' ? 'en' : 'zh-CN';
if (snapshotLocale === 'en') {
  const names: Record<string, string> = { [actorId]: 'You', [xiaId]: 'Summer', [mewaId]: 'Mewa' };
  initialFixture.principals.forEach(person => { person.name = names[person.id]; person.bio = ''; });
  initialFixture.conversations[0].name = 'Not sleeping yet';
  initialFixture.conversations[1].name = 'Room for an idea';
  initialFixture.conversations[2].name = 'Chat with Mewa';
  const lines = [
    'A mystery puzzle? Nothing scary. I’m home alone.',
    '@Mewa You host. We both want to guess.',
    'Someone pushes a car to a hotel and realizes they’re bankrupt. Why? Ask me anything. I can only say “yes,” “no,” or “irrelevant.”',
    '@Mewa Did the car break down? Repairs too expensive?',
    'No.',
    'Wait, @Mewa could you hold this car in your hand?',
    'Yes.',
    'Don’t tell us yet. I think I’ve got it!',
    'Tonight’s moon has a name now.',
    'Leave a little room for yourself.',
  ];
  initialFixture.messages.forEach((item, index) => { item.text = lines[index]; });
}
