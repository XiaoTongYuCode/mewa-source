import type { Message } from '../src/types.js';
import { validTimeZone } from '../src/lib/timezone.js';

type TimeContext = { timeZone?: string; source: Message; messages: Message[] };

export function conversationTimeZone(context: TimeContext): string | undefined {
  const explicit = validTimeZone(context.timeZone) ?? validTimeZone(context.source.timeZone);
  if (explicit) return explicit;
  // Wake-ups and background tasks inherit the owner's last known zone in this chat.
  for (let i = context.messages.length - 1; i >= 0; i--) {
    const message = context.messages[i];
    if (message.senderId !== context.source.senderId || message.conversationId !== context.source.conversationId || message.deletedAt) continue;
    const zone = validTimeZone(message.timeZone);
    if (zone) return zone;
  }
  return undefined;
}

export function currentTimeContext(context: TimeContext, now = new Date()): string {
  const timeZone = conversationTimeZone(context);
  if (!timeZone) return `当前服务端时间（UTC）：${now.toISOString()}。用户所在时区未知；不要把 UTC 当作用户当地时间，也不要据此推断凌晨、熬夜或作息。需要当地时间时先询问时区。`;
  const local = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' }).format(now);
  return `当前当地时间：${local}；会话时区：${timeZone}。同一时刻的 UTC：${now.toISOString()}。日期和昼夜判断使用当地时间，不能把 UTC 小时当作当地小时。此时区来自设备或任务设置，不代表用户的永久所在地；用户明确指定其他时区时以其要求为准。get_current_time 省略 timezone 时使用此会话时区。`;
}
