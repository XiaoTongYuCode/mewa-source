import type { Message } from "../types";
import { isMessageUnread } from "./message-presentation";

export type AvatarUnreadConversations = ReadonlyMap<string, ReadonlySet<string>>;

/** Keep notification defaults scoped to the sender and this viewer's receipts. */
export function avatarUnreadConversations(messages: Message[], actorId: string, seen: Record<string, string>): AvatarUnreadConversations {
  const unread = new Map<string, Set<string>>();
  for (const message of messages) {
    if (message.generating || !isMessageUnread(message, actorId, seen[message.conversationId] || "0")) continue;
    let conversations = unread.get(message.senderId);
    if (!conversations) unread.set(message.senderId, conversations = new Set());
    conversations.add(message.conversationId);
  }
  return unread;
}
