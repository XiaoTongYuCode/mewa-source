import { getLocale } from './i18n';
import type { Message } from '../types';

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

export function formatConversationTime(timestamp: string, now = new Date()): string {
  const date = new Date(timestamp);
  const locale = getLocale();
  const clock = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  if (sameDay(date, now)) return clock;
  if (locale === 'zh-CN') return `${date.getFullYear() === now.getFullYear() ? '' : `${date.getFullYear()}年`}${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
  return new Intl.DateTimeFormat(locale, { ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' as const } : {}), month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}

export function startsMessageInterval(message: Pick<Message, 'createdAt'>, previous?: Pick<Message, 'createdAt'>): boolean {
  if (!previous) return true;
  const date = new Date(message.createdAt);
  const before = new Date(previous.createdAt);
  return !sameDay(date, before) || date.getTime() - before.getTime() >= 5 * 60_000;
}

export function isMessageUnread(message: Message, actorId: string, legacySeen = '0'): boolean {
  if (message.system || message.deletedAt || message.senderId === actorId) return false;
  if (message.recipientIds) return message.recipientIds.includes(actorId) && !message.readBy?.[actorId];
  return message.createdAt > legacySeen;
}

export interface ReadAttempt { key: string; throughMessageId: string }
/** A snapshot caused by a read receipt must not start the same write again. */
export class ReadReceiptCoordinator {
  private pending = new Map<string, ReadAttempt>();
  private completed = new Map<string, string>();
  begin(actorId: string, conversationId: string, throughMessageId: string, generation = 0): ReadAttempt | null {
    const key = JSON.stringify([actorId, conversationId, generation]);
    if (this.pending.has(key) || this.completed.get(key) === throughMessageId) return null;
    const attempt = { key, throughMessageId };
    this.pending.set(key, attempt);
    return attempt;
  }
  finish(attempt: ReadAttempt, succeeded: boolean): void {
    if (this.pending.get(attempt.key) !== attempt) return;
    this.pending.delete(attempt.key);
    if (succeeded) this.completed.set(attempt.key, attempt.throughMessageId);
  }
}
