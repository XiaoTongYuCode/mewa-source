import test from 'node:test';
import assert from 'node:assert/strict';
import { createInvitations } from './invitations.js';
import { createSeed } from './seed.js';

function fixture() {
  const db = createSeed();
  db.auth = { accounts: Object.fromEntries(['me', 'xia', 'chen'].map(id => [id, { id, email: `${id}@example.test`, onboarded: true, createdAt: Date.now() }])), sessions: {}, challenges: {}, limits: {} };
  const group = db.conversations.find(c => c.kind === 'group')!;
  group.ownerId = 'me';
  group.memberIds = ['me', 'xia'];
  let commits = 0;
  const invitations = createInvitations(db, () => { commits++; });
  const link = invitations.create('me', group.id);
  const token = new URL(link.path, 'https://mewa.test').searchParams.get('invite')!;
  return { db, group, invitations, token, commits: () => commits };
}
test('invite survives reload, rejects a full or unavailable group before writing friendships', () => {
  const f = fixture();
  const reloaded = JSON.parse(JSON.stringify(f.db));
  assert.equal(createInvitations(reloaded, () => {}).preview(f.token).group?.name, f.group.name);
  f.group.memberIds = ['me', 'xia', ...Array.from({ length: 18 }, (_, i) => `full-${i}`)];
  const before = JSON.stringify(f.db);
  assert.throws(() => f.invitations.accept(f.token, 'chen'), { code: 'MEMBER_LIMIT' });
  assert.equal(JSON.stringify(f.db), before);
  assert.equal(f.commits(), 1);
  // Existing members can still establish mutual friendships even when full.
  f.invitations.accept(f.token, 'xia');
  assert.equal(f.group.memberIds.length, 20);
  f.group.ownerId = 'xia';
  assert(f.invitations.preview(f.token).group, 'ownership changes keep a current member’s link valid');
  f.group.memberIds = f.group.memberIds.filter(id => id !== 'me');
  assert.throws(() => f.invitations.preview(f.token), { code: 'INVITATION_EXPIRED' });
  assert.throws(() => f.invitations.accept(f.token, 'chen'), { code: 'INVITATION_EXPIRED' });
  f.db.conversations = [];
  assert.throws(() => f.invitations.accept(f.token, 'chen'), { code: 'INVITATION_EXPIRED' });
});
test('ordinary members can invite; joins persist one notice and leaving revokes their links', () => {
  const f = fixture();
  const link = f.invitations.create('xia', f.group.id);
  const token = new URL(link.path, 'https://mewa.test').searchParams.get('invite')!;
  assert.throws(() => f.invitations.create('chen', f.group.id), { code: 'FORBIDDEN' });
  const before = f.db.messages.length;
  f.invitations.accept(token, 'chen');
  f.invitations.accept(token, 'chen');
  assert.equal(f.db.messages.length, before + 1);
  assert.equal(f.group.memberIds.filter(id => id === 'chen').length, 1);
  const notice = f.db.messages.at(-1)!;
  assert.equal(notice.system?.inviterId, 'xia');
  assert.equal(notice.system?.memberId, 'chen');
  assert.equal(notice.senderId, 'system');
  assert.deepEqual(notice.recipientIds, []);
  f.group.memberIds = f.group.memberIds.filter(id => id !== 'xia');
  assert.throws(() => f.invitations.preview(token), { code: 'INVITATION_EXPIRED' });
  assert.throws(() => f.invitations.accept(token, 'chen'), { code: 'INVITATION_EXPIRED' });
});
test('invite creation is bounded per account and expired links are pruned', () => {
  const f = fixture();
  for (let i = 0; i < 19; i++) f.invitations.create('me');
  assert.throws(() => f.invitations.create('me'), { code: 'RATE_LIMITED' });
  const later = createInvitations(f.db, () => {}, () => Date.now() + 8 * 86_400_000);
  later.create('me');
  assert.equal(Object.keys(f.db.invitations!).length, 1);
  assert.throws(() => later.preview(f.token), { code: 'INVITATION_EXPIRED' });
});
