import type { Bootstrap, Conversation, Message } from '../types';

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';
const upsert = <T extends { id: string }>(items: T[], item: T): T[] => items.some(current => current.id === item.id)
  ? items.map(current => current.id === item.id ? item : current) : [...items, item];

/** Only endpoint contracts returning a complete committed entity may patch a snapshot. */
export function committedSnapshotUpdate(path: string, method: string, result: unknown, actorId: string): ((snapshot: Bootstrap) => Bootstrap) | undefined {
  if (!record(result) || typeof result.id !== 'string') return;
  if ((path === '/messages' && method === 'POST' || ['/reactions', '/reaction'].includes(path) && method === 'POST'
    || /^\/messages\/[^/]+$/.test(path) && method === 'DELETE')
    && typeof result.conversationId === 'string' && typeof result.senderId === 'string' && typeof result.text === 'string'
    && typeof result.createdAt === 'string' && record(result.reactions)) {
    const message = result as unknown as Message;
    return snapshot => snapshot.conversations.some(conversation => conversation.id === message.conversationId)
      ? { ...snapshot, messages: upsert(snapshot.messages, message) } : snapshot;
  }
  if ((path === '/conversations' && method === 'POST' || /^\/conversations\/[^/]+$/.test(path) && method === 'PATCH'
    || /^\/conversations\/[^/]+\/members$/.test(path) && method === 'POST')
    && ['direct', 'group'].includes(String(result.kind)) && typeof result.name === 'string'
    && typeof result.createdAt === 'string' && Array.isArray(result.memberIds) && result.memberIds.every(id => typeof id === 'string')) {
    const conversation = result as unknown as Conversation;
    return snapshot => conversation.memberIds.includes(actorId)
      ? { ...snapshot, conversations: upsert(snapshot.conversations, conversation) }
      : removeConversation(snapshot, conversation.id);
  }
  if (/^\/conversations\/[^/]+$/.test(path) && method === 'DELETE' && typeof result.parentId === 'string') {
    return snapshot => removeConversation(snapshot, result.id as string);
  }
}

function removeConversation(snapshot: Bootstrap, id: string): Bootstrap {
  return { ...snapshot, conversations: snapshot.conversations.filter(item => item.id !== id),
    messages: snapshot.messages.filter(item => item.conversationId !== id),
    replying: snapshot.replying?.filter(item => item.conversationId !== id),
    agentActivities: snapshot.agentActivities?.filter(item => item.conversationId !== id),
    avatarActivities: snapshot.avatarActivities?.filter(item => item.conversationId !== id),
  };
}
