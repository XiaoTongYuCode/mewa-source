import { createHash, randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Database } from './seed.js';
import type { CommerceAccount } from '../src/commerce-types.js';
import type { Conversation, Message } from '../src/types.js';
import { OFFICIAL_ID, OFFICIAL_NAME, OFFICIAL_AVATAR, type OfficialRecipient, type OfficialSendResult } from '../src/official-types.js';
import { HttpError } from './http-error.js';
import type { StateCommands, SyncResult } from './state-commands.js';
import { publicBillingMessage } from './billing-notice.js';

export interface OfficialState {
  welcomes: Record<string, { messageId: string; periodId: string }>;
  sends: Record<string, OfficialSendResult & { signature: string; operator: string }>;
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const invalid = (message: string, code = 'OFFICIAL_INPUT_INVALID') => new HttpError(400, message, code);
const pageSize = 30;

export function officialWelcomeText(account: CommerceAccount): string {
  const days = (Date.parse(account.period.end) - Date.parse(account.period.start)) / 86_400_000;
  const expires = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(account.period.end));
  const credits = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(account.rights.credits);
  return `嗨，欢迎来到 Mewa 👋\n\n给您准备了一份见面礼：${days} 天 Pro，已经到账啦\n这次有 ${credits} 积分，可以用到 ${expires}\n\n先和你的 AI 伙伴认识一下吧🎉 想做的事、冒出来的点子，都可以交给 TA 一起琢磨\n\n有问题或想提建议，可以直接在这里给我留言，您的每一个反馈对我们都十分重要～`;
}

export function createOfficialMessages(db: Database, commit: () => void) {
  const writeState = () => db.officialMessages ??= { welcomes: {}, sends: {} };
  const recipients = (): OfficialRecipient[] => {
    const people = new Map(db.principals.filter(p => p.kind === 'human' && p.id !== OFFICIAL_ID).map(p => [p.id, p]));
    return Object.values(db.auth?.accounts ?? {}).flatMap(account => {
    const person = people.get(account.id);
    return person ? [{ id: account.id, name: person.name, avatar: person.avatar, account: account.phone ?? account.email ?? '', onboarded: account.onboarded }] : [];
  }).sort((a, b) => a.id.localeCompare(b.id));
  };
  const recipient = (id: string) => {
    const found = recipients().find(item => item.id === id);
    if (!found) throw new HttpError(404, '没有找到这位用户', 'OFFICIAL_RECIPIENT_NOT_FOUND');
    return found;
  };
  const existingChat = (ownerId: string) => db.conversations.find(c => c.kind === 'direct' && !c.thread && c.memberIds.length === 2 && c.memberIds.includes(OFFICIAL_ID) && c.memberIds.includes(ownerId));
  const ensureChat = (ownerId: string) => {
    if (!db.principals.some(p => p.id === OFFICIAL_ID)) db.principals.push({ id: OFFICIAL_ID, name: OFFICIAL_NAME, avatar: OFFICIAL_AVATAR, kind: 'human', official: true, bio: 'Mewa 团队在这里，有问题或想法，随时给我们留言', online: false });
    const existing = existingChat(ownerId);
    if (existing) return existing;
    const chat: Conversation = { id: randomUUID(), name: OFFICIAL_NAME, kind: 'direct', memberIds: [ownerId, OFFICIAL_ID], createdAt: new Date().toISOString() };
    db.conversations.push(chat);
    return chat;
  };
  const append = (chat: Conversation, text: string, at: string): Message => {
    const message: Message = { id: randomUUID(), conversationId: chat.id, senderId: OFFICIAL_ID, text, createdAt: at, reactions: {}, recipientIds: chat.memberIds.filter(id => id !== OFFICIAL_ID), readBy: {} };
    db.messages.push(message);
    return message;
  };
  const ensureConversation = (ownerId: string) => {
    recipient(ownerId);
    if (!existingChat(ownerId)) { ensureChat(ownerId); commit(); }
  };
  const needsWelcome = (ownerId: string) => !db.officialMessages?.welcomes[ownerId] && Object.values(db.auth?.accounts ?? {}).some(a => a.id === ownerId && a.registrationTrial);
  const welcome = (ownerId: string, account: CommerceAccount) => {
    if (!needsWelcome(ownerId) || !account.enabled || !account.registrationTrial || account.plan !== 'pro' || account.period.id !== `registration:${ownerId}`) return;
    // Called only after commerce.account() has committed the real grant. The
    // message and receipt share one durable application commit; failures retry.
    const message = append(ensureChat(ownerId), officialWelcomeText(account), new Date().toISOString());
    writeState().welcomes[ownerId] = { messageId: message.id, periodId: account.period.id };
    commit();
  };
  const parsePage = (value: unknown) => {
    const page = value === undefined ? 1 : Number(value);
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw invalid('页码无效');
    return page;
  };
  const searchText = (value: unknown) => {
    if (value !== undefined && (typeof value !== 'string' || value.length > 200)) throw invalid('搜索内容太长了');
    return String(value ?? '').trim().normalize('NFKC').toLowerCase();
  };
  const matches = (person: OfficialRecipient, q: string) => [person.name, person.account, person.id].some(v => v.normalize('NFKC').toLowerCase().includes(q));
  const listRecipients = (search: unknown, pageValue: unknown) => {
    const q = searchText(search), page = parsePage(pageValue), all = recipients(), selected = all.filter(p => matches(p, q));
    return { recipients: selected.slice((page - 1) * pageSize, page * pageSize), total: selected.length, allTotal: all.length, page, pageSize, audienceVersion: hash(all.map(p => p.id)) };
  };
  const inbox = (search: unknown, pageValue: unknown) => {
    const q = searchText(search), page = parsePage(pageValue);
    const chats = new Map(db.conversations.filter(c => c.kind === 'direct' && !c.thread && c.memberIds.length === 2 && c.memberIds.includes(OFFICIAL_ID)).map(c => [c.memberIds.find(id => id !== OFFICIAL_ID)!, c]));
    const chatIds = new Set([...chats.values()].map(c => c.id));
    const activity = new Map<string, { lastMessage: Message; unread: number }>();
    for (const message of db.messages) {
      if (!chatIds.has(message.conversationId) || message.deletedAt) continue;
      const unread = Number(message.senderId !== OFFICIAL_ID && !!message.recipientIds?.includes(OFFICIAL_ID) && !message.readBy?.[OFFICIAL_ID]);
      activity.set(message.conversationId, { lastMessage: publicBillingMessage(message, ''), unread: (activity.get(message.conversationId)?.unread ?? 0) + unread });
    }
    const all = recipients().flatMap(person => {
      const chat = chats.get(person.id);
      return chat ? [{ recipient: person, conversationId: chat.id, lastMessage: activity.get(chat.id)?.lastMessage, unread: activity.get(chat.id)?.unread ?? 0 }] : [];
    });
    const selected = all.filter(t => matches(t.recipient, q)).sort((a, b) => (b.lastMessage?.createdAt ?? '').localeCompare(a.lastMessage?.createdAt ?? '') || a.recipient.id.localeCompare(b.recipient.id));
    return { threads: selected.slice((page - 1) * pageSize, page * pageSize), total: selected.length, unread: all.reduce((n, t) => n + t.unread, 0), page, pageSize, revision: db.revision ?? 0 };
  };
  const thread = (ownerId: string, before?: unknown) => {
    const person = recipient(ownerId), chat = existingChat(ownerId);
    if (!chat) throw new HttpError(404, '这位用户还没有官方会话', 'OFFICIAL_CONVERSATION_NOT_FOUND');
    let messages = db.messages.filter(m => m.conversationId === chat.id);
    if (before !== undefined) {
      const index = messages.findIndex(m => m.id === before);
      if (index < 0) throw invalid('消息分页位置已失效');
      messages = messages.slice(0, index);
    }
    return { recipient: person, conversation: chat, messages: messages.slice(-100).map(message => publicBillingMessage(message, '')), hasMore: messages.length > 100 };
  };
  const markRead = (ownerId: string, through: unknown) => {
    const { conversation: chat } = thread(ownerId);
    const index = db.messages.findIndex(m => m.id === through && m.conversationId === chat.id);
    if (index < 0) throw invalid('无法更新已读状态，请重新打开会话');
    const at = new Date().toISOString();
    let updatedCount = 0;
    for (const message of db.messages.slice(0, index + 1)) {
      if (message.conversationId !== chat.id || message.deletedAt || message.senderId === OFFICIAL_ID || !message.recipientIds?.includes(OFFICIAL_ID) || message.readBy?.[OFFICIAL_ID]) continue;
      (message.readBy ??= {})[OFFICIAL_ID] = at;
      updatedCount++;
    }
    if (updatedCount) commit();
    return { updatedCount };
  };
  const send = (input: Record<string, unknown>, operator = "system"): OfficialSendResult => {
    if (typeof input.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(input.requestId)) throw invalid('发送标识无效，请刷新后重试');
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.trim().length > 8000) throw invalid('请填写 1 到 8000 字的消息');
    if (input.audience !== 'selected' && input.audience !== 'all') throw invalid('请选择收件人');
    const text = input.text.trim();
    let ids: string[] = [];
    if (input.audience === 'selected') {
      if (!Array.isArray(input.recipientIds) || !input.recipientIds.length || input.recipientIds.length > 1000 || input.recipientIds.some(id => typeof id !== 'string')) throw invalid('请选择 1 到 1000 位用户');
      ids = [...new Set(input.recipientIds as string[])].sort();
    } else if (typeof input.audienceVersion !== 'string' || input.recipientIds !== undefined) throw invalid('请先确认群发范围');
    const signature = hash([text, input.audience, ids, input.audience === 'all' ? input.audienceVersion : null]);
    const previous = db.officialMessages?.sends[input.requestId];
    if (previous) {
      if (previous.signature !== signature) throw new HttpError(409, '这次发送的内容或收件人已变化，请重新确认', 'OFFICIAL_REQUEST_CONFLICT');
      const { signature: _signature, operator: _operator, ...result } = previous;
      return result;
    }
    const all = recipients();
    if (input.audience === 'all') {
      if (hash(all.map(p => p.id)) !== input.audienceVersion) throw new HttpError(409, '用户范围有变化，请刷新后重新确认群发', 'OFFICIAL_AUDIENCE_CHANGED');
      ids = all.map(p => p.id);
    }
    if (!ids.length) throw invalid('还没有可以接收消息的用户');
    const allowed = new Set(all.map(p => p.id));
    if (ids.some(id => !allowed.has(id))) throw invalid('部分用户已不可用，请重新选择');
    // No await between validation, appending and commit: all recipients and the
    // idempotency receipt persist atomically under the existing coordinator.
    const sentAt = new Date().toISOString();
    const conversationIds = ids.map(id => { const chat = ensureChat(id); append(chat, text, sentAt); return chat.id; });
    const result = { requestId: input.requestId, count: ids.length, sentAt, conversationIds };
    writeState().sends[input.requestId] = { ...result, signature, operator };
    commit();
    return result;
  };
  return { ensureConversation, needsWelcome, welcome, listRecipients, inbox, thread, markRead, send };
}

/** Mount only inside the existing authenticated admin router. */
export function createOfficialMessagesRouter(service: ReturnType<typeof createOfficialMessages>, commands?: StateCommands) {
  const router = Router();
  const mutate = async <T>(work: () => SyncResult<T>): Promise<T> => commands ? commands.mutate(work) : work();
  router.get('/recipients', (req, res) => res.json(service.listRecipients(req.query.search, req.query.page)));
  router.get('/inbox', (req, res) => res.json(service.inbox(req.query.search, req.query.page)));
  router.get('/conversations/:ownerId', (req, res) => res.json(service.thread(String(req.params.ownerId), req.query.before)));
  router.post('/conversations/:ownerId/read', async (req, res) => res.json(await mutate(() => service.markRead(String(req.params.ownerId), req.body.throughMessageId))));
  router.post('/send', async (req, res) => res.json(await mutate(() => service.send(req.body, res.locals.adminEmail))));
  return router;
}
