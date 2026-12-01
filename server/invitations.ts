import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Database } from './seed.js';
import type { Conversation } from '../src/types.js';
import type { InvitationPreview } from '../invitation-types.js';
import { isInvitationToken } from '../invitation-types.js';
import { HttpError } from './http-error.js';
import { joinGroup } from './group-membership.js';

export interface StoredInvitation {
  inviterId: string;
  conversationId?: string;
  createdAt: string;
  expiresAt: string;
}
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const invalid = () => new HttpError(410, '邀请链接已失效，请向朋友索取新链接。', 'INVITATION_EXPIRED');

/** The bearer token grants only a preview; joining requires an onboarded session. */
export function createInvitations(db: Database, commit: () => void, now = Date.now) {
  function resolve(token: string) {
    if (!isInvitationToken(token)) throw invalid();
    const invitation = db.invitations?.[digest(token)];
    if (!invitation || Date.parse(invitation.expiresAt) <= now()) throw invalid();
    const inviter = db.principals.find(p => p.id === invitation.inviterId && p.kind === 'human');
    if (!inviter || !Object.values(db.auth?.accounts ?? {}).some(a => a.id === inviter.id && a.onboarded)) throw invalid();
    const chat = invitation.conversationId ? db.conversations.find(c => c.id === invitation.conversationId) : undefined;
    // Leaving, removal, or group deletion invalidates outstanding links too.
    if (invitation.conversationId && (!chat || chat.kind !== 'group' || !chat.memberIds.includes(inviter.id))) throw invalid();
    return { invitation, inviter, chat };
  }
  return {
    create(inviterId: string, conversationId?: string) {
      if (!Object.values(db.auth?.accounts ?? {}).some(a => a.id === inviterId && a.onboarded)) throw new HttpError(403, '请先完成个人资料。', 'ONBOARDING_REQUIRED');
      if (conversationId !== undefined) {
        const chat = db.conversations.find(c => c.id === conversationId);
        if (!chat || chat.kind !== 'group' || !chat.memberIds.includes(inviterId)) throw new HttpError(403, '只有群成员可以生成群邀请链接。', 'FORBIDDEN');
      }
      const time = now();
      const recent = Object.values(db.invitations ?? {}).filter(i => i.inviterId === inviterId && Date.parse(i.createdAt) > time - 3_600_000);
      if (recent.length >= 20) throw new HttpError(429, '生成邀请有点频繁，请稍后再试。', 'RATE_LIMITED');
      const token = randomBytes(32).toString('base64url');
      const invitation: StoredInvitation = { inviterId, ...(conversationId ? { conversationId } : {}), createdAt: new Date(time).toISOString(), expiresAt: new Date(time + 7 * 86_400_000).toISOString() };
      db.invitations ??= {};
      for (const [key, item] of Object.entries(db.invitations)) if (Date.parse(item.expiresAt) <= time) delete db.invitations[key];
      db.invitations[digest(token)] = invitation;
      commit();
      return { path: `/?invite=${token}`, expiresAt: invitation.expiresAt };
    },
    preview(token: string): InvitationPreview {
      const { invitation, inviter, chat } = resolve(token);
      // No email, member list, private profile, or conversation history in previews.
      return { inviter: { id: inviter.id, name: inviter.name }, ...(chat ? { group: { name: chat.name } } : {}), expiresAt: invitation.expiresAt };
    },
    accept(token: string, actorId: string) {
      const { inviter, chat } = resolve(token);
      const member = db.principals.find(p => p.id === actorId && p.kind === 'human');
      if (!member || !Object.values(db.auth?.accounts ?? {}).some(a => a.id === actorId && a.onboarded)) throw new HttpError(403, '请先完成个人资料。', 'ONBOARDING_REQUIRED');
      if (actorId === inviter.id) throw new HttpError(400, '这是你自己的邀请链接，请分享给朋友。', 'SELF_INVITATION');
      if (chat && !chat.memberIds.includes(actorId) && chat.memberIds.length >= 20) throw new HttpError(409, '群聊最多 20 位成员', 'MEMBER_LIMIT');
      // Validate everything before changing either side; one durable commit covers
      // both friendships and group membership, including retries after a lost response.
      for (const [left, right] of [[actorId, inviter.id], [inviter.id, actorId]]) db.friendsByActor[left] = [...new Set([...(db.friendsByActor[left] ?? []), right])];
      let target: Conversation | undefined = chat;
      if (target) joinGroup(db, target, inviter, member);
      else {
        target = db.conversations.find(c => c.kind === 'direct' && !c.thread && c.memberIds.length === 2 && c.memberIds.includes(actorId) && c.memberIds.includes(inviter.id));
        if (!target) {
          target = { id: randomUUID(), kind: 'direct', name: inviter.name, memberIds: [inviter.id, actorId], createdAt: new Date(now()).toISOString() };
          db.conversations.unshift(target);
        }
      }
      commit();
      return { conversationId: target.id };
    },
  };
}
