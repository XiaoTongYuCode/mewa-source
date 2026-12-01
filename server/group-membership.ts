import { randomUUID } from "node:crypto";
import type { Conversation, Principal } from "../src/types.js";
import type { Database } from "./seed.js";

/** Call after permission/capacity checks, then commit membership and notice together. */
export function joinGroup(db: Database, chat: Conversation, inviter: Principal, member: Principal, createdAt = new Date().toISOString()) {
  if (chat.memberIds.includes(member.id)) return;
  chat.memberIds.push(member.id);
  db.messages.push({
    id: randomUUID(), conversationId: chat.id, senderId: "system",
    text: `${inviter.name} 邀请 ${member.name} 加入了群聊`,
    createdAt, reactions: {}, recipientIds: [], readBy: {},
    system: {
      type: "member_joined",
      inviterId: inviter.id, inviterName: inviter.name,
      memberId: member.id, memberName: member.name,
    },
  });
}
