import type { Conversation, Message, Principal } from "../types";

/** Only an untouched, untitled task thread is a reusable new conversation. */
export function reusableSideChat(conversations: readonly Conversation[], messages: readonly Message[], parent: Conversation, ownerId: string, preferredId?: string): Conversation | undefined {
  const used = new Set(messages.map(message => message.conversationId));
  return conversations.filter(chat => chat.kind === "direct" && chat.ownerId === ownerId
    && chat.memberIds.length === parent.memberIds.length && chat.memberIds.every(id => parent.memberIds.includes(id))
    && chat.thread?.parentId === parent.id && chat.thread.purpose === "task" && chat.thread.autoTitle
    && !chat.thread.category && !chat.thread.sourceMessageId && !chat.thread.workId && !used.has(chat.id))
    .sort((a, b) => Number(b.id === preferredId) - Number(a.id === preferredId) || b.createdAt.localeCompare(a.createdAt))[0];
}

export function ownCompanionConversations(conversations: Conversation[], principals: Principal[], actorId: string) {
  const agent = principals.find(person => person.kind === "agent" && person.ownerId === actorId);
  const belongs = (chat: Conversation) => chat.kind === "direct" && chat.memberIds.length === 2
    && chat.memberIds.includes(actorId) && !!agent && chat.memberIds.includes(agent.id);
  const main = conversations.find(chat => !chat.thread && belongs(chat));
  const threads = main ? conversations.filter(chat => chat.thread?.parentId === main.id && chat.ownerId === actorId && belongs(chat)) : [];
  return { main, threads };
}

export function sideChatMatchesSearch(chat: Conversation, messages: Message[], search: string) {
  const query = search.trim().toLocaleLowerCase();
  return !query || chat.name.toLocaleLowerCase().includes(query) || messages.some(message => !message.deletedAt && !message.generating
    && !message.system && `${message.text} ${message.attachment?.name ?? ""}`.toLocaleLowerCase().includes(query));
}
