import type { Conversation, Message, Principal } from "../src/types.js";

/** Membership bounds access; the group owner is not necessarily the agent owner. */
export function ownerConversation(agent: Principal, conversation: Conversation): boolean {
  return agent.kind === "agent" && !!agent.ownerId
    && conversation.memberIds.includes(agent.id) && conversation.memberIds.includes(agent.ownerId)
    && (conversation.kind === "group" || conversation.kind === "direct" && conversation.memberIds.length === 2);
}

/** Authority comes from the actual sender, never an @ mention, quote, or another member. */
export function ownerRequest(agent: Principal, conversation: Conversation, source: Message): boolean {
  return ownerConversation(agent, conversation) && source.senderId === agent.ownerId
    && source.conversationId === conversation.id && !source.deletedAt;
}

/** Private identity is automatically included only in the owner's one-to-one chat. */
export function ownerDirect(agent: Principal, conversation: Conversation, source: Message): boolean {
  return conversation.kind === "direct" && ownerRequest(agent, conversation, source);
}
