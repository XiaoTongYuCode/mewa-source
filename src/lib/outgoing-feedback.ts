import type { Message } from '../types';
import type { MessagePayload } from './ui-state';

export interface OutgoingMessage {
  requestId: string;
  message: Message;
  startedAt: number;
  pending: boolean;
}
export interface OutgoingReaction { emoji: string | null; pending: boolean; startedAt: number }

export function optimisticMessage(payload: MessagePayload, requestId: string, now = Date.now()): OutgoingMessage {
  const { actorId, ...content } = payload;
  return { requestId, startedAt: now, pending: true, message: {
    ...content, id: `pending:${requestId}`, clientRequestId: requestId,
    senderId: actorId, createdAt: new Date(now).toISOString(), reactions: {},
  } };
}

/** The request identity remains stable when a local bubble becomes a server message. */
export function messageRenderKey(message: Message): string {
  return message.clientRequestId ? JSON.stringify([message.senderId, message.clientRequestId]) : message.id;
}

export function unconfirmedMessages(messages: Message[], outgoing: OutgoingMessage[]): OutgoingMessage[] {
  const confirmed = new Set(messages.map(messageRenderKey));
  const ids = new Set(messages.map(message => message.id));
  return outgoing.filter(item => !confirmed.has(messageRenderKey(item.message)) && !ids.has(item.message.id));
}

export function reactionChoice(message: Message, actorId: string): string | null {
  return Object.entries(message.reactions).find(([, ids]) => ids.includes(actorId))?.[0] ?? null;
}

/** Overlay only this person's choice, retaining concurrent reactions from everyone else. */
export function withReaction(message: Message, actorId: string, change?: OutgoingReaction): Message {
  if (!change || message.deletedAt || reactionChoice(message, actorId) === change.emoji) return message;
  const reactions = Object.fromEntries(Object.entries(message.reactions)
    .map(([emoji, ids]) => [emoji, ids.filter(id => id !== actorId)] as const).filter(([, ids]) => ids.length));
  if (change.emoji) reactions[change.emoji] = [...(reactions[change.emoji] ?? []), actorId];
  return { ...message, reactions };
}
