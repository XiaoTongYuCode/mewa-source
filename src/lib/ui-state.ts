import { t } from './i18n';
import type { Message, MessageAttachment } from '../types';

export interface IdentitySession {
  actorId: string;
  generation: number;
}
export interface SnapshotRequest {
  session: IdentitySession;
  id: number;
  websocketSerial: number;
}

/** Orders HTTP and WebSocket snapshots within a single identity session. */
export class SnapshotCoordinator {
  private generation = 0;
  private session: IdentitySession | null = null;
  private revision = -1;
  private minimumRevision = -1;
  private websocketSerial = 0;
  private requestSerial = 0;
  private acceptedRequest = 0;

  start(actorId: string): IdentitySession {
    this.session = { actorId, generation: ++this.generation };
    this.revision = -1;
    this.minimumRevision = -1;
    this.websocketSerial = 0;
    this.requestSerial = 0;
    this.acceptedRequest = 0;
    return this.session;
  }
  current(actorId: string): IdentitySession | null {
    return this.session?.actorId === actorId ? this.session : null;
  }
  isCurrent(session: IdentitySession): boolean {
    return this.session?.actorId === session.actorId && this.session.generation === session.generation;
  }
  end(session: IdentitySession): void {
    if (this.isCurrent(session)) this.session = null;
  }
  hasRevision(session: IdentitySession, revision: number): boolean {
    return this.isCurrent(session) && this.revision >= revision;
  }
  /** Acknowledged writes fence out older reads without claiming a full snapshot. */
  acceptMutation(session: IdentitySession, revision: number): boolean {
    if (!this.isCurrent(session) || !Number.isSafeInteger(revision) || revision < 0) return false;
    const apply = revision >= this.minimumRevision && revision > this.revision;
    this.minimumRevision = Math.max(this.minimumRevision, revision);
    return apply;
  }
  beginRequest(session: IdentitySession): SnapshotRequest {
    return { session, id: ++this.requestSerial, websocketSerial: this.websocketSerial };
  }
  acceptHttp(request: SnapshotRequest, snapshot: { revision?: number }): boolean {
    if (!this.isCurrent(request.session)) return false;
    const revision = snapshot.revision;
    if (revision !== undefined) {
      if (!Number.isSafeInteger(revision) || revision < 0 || revision < Math.max(this.revision, this.minimumRevision)) return false;
      if (request.websocketSerial !== this.websocketSerial && revision <= this.revision) return false;
      this.revision = revision;
    } else if (this.revision >= 0 || this.minimumRevision >= 0 || request.id < this.acceptedRequest || request.websocketSerial !== this.websocketSerial) {
      return false;
    }
    this.acceptedRequest = Math.max(this.acceptedRequest, request.id);
    return true;
  }
  acceptWebSocket(session: IdentitySession, snapshot: { revision?: number }): boolean {
    if (!this.isCurrent(session)) return false;
    const revision = snapshot.revision;
    if (revision !== undefined) {
      if (!Number.isSafeInteger(revision) || revision < 0 || revision < Math.max(this.revision, this.minimumRevision)) return false;
      this.revision = revision;
    } else if (this.revision >= 0 || this.minimumRevision >= 0) return false;
    this.websocketSerial += 1;
    return true;
  }
}

export class StaleIdentityError extends Error {
  constructor() { super(t("账号已切换，请在当前账号下重试。")); this.name = 'StaleIdentityError'; }
}
export const isStaleIdentityError = (error: unknown): error is StaleIdentityError => error instanceof StaleIdentityError;

export interface SeenState { actorId: string; values: Record<string, string> }
export const canMarkConversationRead = (activeVisible: boolean, visibility: string): boolean => activeVisible && visibility === 'visible';
export function parseSeenValues(raw: string | null): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, value]) => typeof value === 'string' && Number.isFinite(Date.parse(value))));
  } catch { return {}; }
}
/** Reading another tab's state may only advance a conversation's read position. */
export function mergeSeenValues(current: Record<string, string>, incoming: Record<string, string>): Record<string, string> {
  let next = current;
  for (const [id, createdAt] of Object.entries(incoming)) {
    if ((current[id] || '') >= createdAt) continue;
    if (next === current) next = { ...current };
    next[id] = createdAt;
  }
  return next;
}
export function mergeSeenState(state: SeenState, actorId: string, incoming: Record<string, string>): SeenState {
  if (state.actorId !== actorId) return state;
  const values = mergeSeenValues(state.values, incoming);
  return values === state.values ? state : { actorId, values };
}
export function recordSeen(state: SeenState, actorId: string, conversationId: string, createdAt: string): SeenState {
  if (state.actorId !== actorId || (state.values[conversationId] || '') >= createdAt) return state;
  return { actorId, values: { ...state.values, [conversationId]: createdAt } };
}

/** UTF-16 range of the selected @name; the following space is not part of it. */
export interface ComposerAgentMention { id: string; name: string; start: number; end: number }
export interface ComposerState {
  draft: string;
  agentMentions?: ComposerAgentMention[];
  reply: Message | null;
  attachment?: MessageAttachment;
  draftEdit: number;
  replyEdit: number;
  attachmentEdit: number;
}
export function createComposerState(): ComposerState {
  return { draft: '', reply: null, attachment: undefined, draftEdit: 0, replyEdit: 0, attachmentEdit: 0 };
}
function validAgentMentions(draft: string, value: unknown): ComposerAgentMention[] {
  if (!Array.isArray(value)) return [];
  const mentions: ComposerAgentMention[] = [];
  for (const item of value.slice(0, 8000)) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 200
      || typeof item.name !== 'string' || !item.name || item.name.length > 100 || /[\x00-\x1f\x7f]/.test(item.name)
      || !Number.isSafeInteger(item.start) || !Number.isSafeInteger(item.end) || item.start < 0 || item.end <= item.start || item.end > draft.length
      || draft.slice(item.start, item.end) !== `@${item.name}`
      || /[\p{L}\p{N}_@]$/u.test(draft.slice(0, item.start)) || /^[\p{L}\p{N}_@]/u.test(draft.slice(item.end))) continue;
    mentions.push({ id: item.id, name: item.name, start: item.start, end: item.end });
  }
  const selected: ComposerAgentMention[] = [];
  for (const item of mentions.sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (!selected.length || item.start >= selected.at(-1)!.end) selected.push(item);
  }
  return selected;
}
/** Only still-visible selected tokens influence exact agent routing. */
export function composerAgentMentionIds(state: ComposerState): string[] | undefined {
  const ids = [...new Set(validAgentMentions(state.draft, state.agentMentions).map(item => item.id))].slice(0, 2);
  return ids.length ? ids : undefined;
}
export function editDraft(state: ComposerState, draft: string, caret?: number): ComposerState {
  let start = 0, oldEnd = state.draft.length, newEnd = draft.length;
  while (start < oldEnd && start < newEnd && state.draft[start] === draft[start]) start++;
  let suffix = 0;
  while (suffix < oldEnd && suffix < newEnd && state.draft[oldEnd - suffix - 1] === draft[newEnd - suffix - 1]) suffix++;
  const difference = draft.length - state.draft.length;
  // The post-edit caret identifies pure insertions/deletions, including which
  // of two identical @names was removed. Verify the inferred change first.
  const hintedStart = typeof caret === 'number' ? caret - Math.max(difference, 0) : -1;
  const hintedOldEnd = hintedStart + Math.max(-difference, 0);
  if (difference && Number.isSafeInteger(caret) && hintedStart >= 0 && hintedOldEnd <= state.draft.length && caret! <= draft.length
    && state.draft.slice(0, hintedStart) === draft.slice(0, hintedStart) && state.draft.slice(hintedOldEnd) === draft.slice(caret)) {
    start = hintedStart; oldEnd = hintedOldEnd; newEnd = caret!;
  } else if (draft === state.draft) {
    oldEnd = newEnd = start;
  } else if (start + suffix > Math.min(oldEnd, newEnd)) {
    // Without a caret, repeated text has several possible edit ranges. Drop
    // bindings throughout that ambiguous range rather than guessing an owner.
    const latest = start;
    start = Math.min(oldEnd, newEnd) - suffix;
    oldEnd = latest + Math.max(-difference, 0); newEnd = latest + Math.max(difference, 0);
  } else { oldEnd -= suffix; newEnd -= suffix; }
  return applyDraftEdit(state, draft, start, oldEnd, newEnd);
}
function applyDraftEdit(state: ComposerState, draft: string, start: number, oldEnd: number, newEnd: number): ComposerState {
  const shift = newEnd - oldEnd;
  const mentions = validAgentMentions(draft, validAgentMentions(state.draft, state.agentMentions).flatMap(item =>
    item.end <= start ? [item] : item.start >= oldEnd ? [{ ...item, start: item.start + shift, end: item.end + shift }] : []));
  const composer = { ...state, draft, draftEdit: state.draftEdit + 1 };
  if (mentions.length) composer.agentMentions = mentions; else delete composer.agentMentions;
  return composer;
}
export function chooseComposerMention(state: ComposerState, caret: number, principal: { id: string; name: string; kind: 'agent' | 'human' }): { composer: ComposerState; caret: number } {
  const inserted = insertMention(state.draft, caret, principal.name);
  const composer = applyDraftEdit(state, inserted.text, mentionQueryAt(state.draft, caret)?.start ?? caret, caret, inserted.caret);
  const mention = { id: principal.id, name: principal.name, start: inserted.caret - principal.name.length - 2, end: inserted.caret - 1 };
  // Choosing another same-name agent can leave the token text unchanged. Its
  // identity still replaces the previous selection and changes the send key.
  const mentions = validAgentMentions(inserted.text, [...(composer.agentMentions ?? []).filter(item => item.end <= mention.start || item.start >= mention.end), ...(principal.kind === 'agent' ? [mention] : [])]);
  if (mentions.length) composer.agentMentions = mentions; else delete composer.agentMentions;
  return { composer, caret: inserted.caret };
}
export function chooseAgentMention(state: ComposerState, caret: number, principal: { id: string; name: string }): { composer: ComposerState; caret: number } {
  return chooseComposerMention(state, caret, { ...principal, kind: 'agent' });
}
export function editReply(state: ComposerState, reply: Message | null): ComposerState {
  return { ...state, reply, replyEdit: state.replyEdit + 1 };
}
export function editAttachment(state: ComposerState, attachment: MessageAttachment | undefined): ComposerState {
  return { ...state, attachment, attachmentEdit: state.attachmentEdit + 1 };
}
/** An acknowledgement only consumes fields that were not edited after submission. */
export function acknowledgeComposer(current: ComposerState, sent: ComposerState): ComposerState {
  const acknowledged = {
    ...current,
    draft: current.draftEdit === sent.draftEdit ? '' : current.draft,
    reply: current.replyEdit === sent.replyEdit ? null : current.reply,
    attachment: current.attachmentEdit === sent.attachmentEdit ? undefined : current.attachment,
  };
  if (current.draftEdit === sent.draftEdit) delete acknowledged.agentMentions;
  return acknowledged;
}

export interface MessagePayload {
  actorId: string;
  conversationId: string;
  text: string;
  replyToId?: string;
  agentMentionIds?: string[];
  attachment?: MessageAttachment;
}
export interface SendAttempt { requestId: string; signature: string; pending: boolean }
/** Keeps a failed submission's idempotency key until its payload changes. */
export class SendCoordinator {
  private attempt: SendAttempt | null = null;
  restore(payload: MessagePayload, requestId: string): void {
    this.attempt = { requestId, signature: messagePayloadSignature(payload), pending: false };
  }
  retryId(payload: MessagePayload): string | undefined {
    return this.attempt?.signature === messagePayloadSignature(payload) ? this.attempt.requestId : undefined;
  }
  begin(payload: MessagePayload, createId: () => string): SendAttempt | null {
    if (this.attempt?.pending) return null;
    const signature = messagePayloadSignature(payload);
    const requestId = this.attempt?.signature === signature ? this.attempt.requestId : createId();
    this.attempt = { requestId, signature, pending: true };
    return this.attempt;
  }
  failed(attempt: SendAttempt): void {
    if (this.attempt === attempt) attempt.pending = false;
  }
  succeeded(attempt: SendAttempt): void {
    if (this.attempt === attempt) this.attempt = null;
  }
}

function messagePayloadSignature(payload: MessagePayload): string {
  return JSON.stringify({
    actorId: payload.actorId, conversationId: payload.conversationId, text: payload.text,
    replyToId: payload.replyToId,
    agentMentionIds: payload.agentMentionIds,
    attachment: payload.attachment && {
      name: payload.attachment.name, url: payload.attachment.url,
      type: payload.attachment.type, size: payload.attachment.size,
    },
  });
}

export interface ConversationDraft {
  /** Transient feedback survives navigation, but is never restored as pending on reload. */
  outgoing?: import('./outgoing-feedback').OutgoingMessage[];
  reactions?: Record<string, import('./outgoing-feedback').OutgoingReaction>;
  composer: ComposerState;
  sends: SendCoordinator;
  sending: boolean;
  storageWarning: boolean;
}
type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const draftPayload = (actorId: string, conversationId: string, composer: ComposerState): MessagePayload => ({
  actorId, conversationId, text: composer.draft.trim(),
  agentMentionIds: composerAgentMentionIds(composer),
  replyToId: composer.reply?.id, attachment: composer.attachment,
});

/** A room's draft and in-flight send survive navigation, scoped to this tab and identity. */
export class ConversationDraftStore {
  private entries = new Map<string, ConversationDraft>();
  private listeners = new Set<() => void>();
  constructor(private storage?: DraftStorage) {}
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private key(actorId: string, conversationId: string): string {
    return `mewa-draft-v1:${JSON.stringify([actorId, conversationId])}`;
  }
  get(actorId: string, conversationId: string): ConversationDraft {
    const key = this.key(actorId, conversationId);
    const existing = this.entries.get(key);
    if (existing) return existing;
    const entry: ConversationDraft = { composer: createComposerState(), sends: new SendCoordinator(), sending: false, storageWarning: false };
    try {
      const saved = JSON.parse(this.storage?.getItem(key) || 'null');
      if (saved && typeof saved.draft === 'string' && saved.draft.length <= 8000) {
        entry.composer.draft = saved.draft;
        const mentions = validAgentMentions(saved.draft, saved.agentMentions);
        if (mentions.length) entry.composer.agentMentions = mentions;
        if (saved.reply?.conversationId === conversationId && typeof saved.reply.id === 'string' && typeof saved.reply.text === 'string') entry.composer.reply = saved.reply;
        if (saved.attachment && typeof saved.attachment.name === 'string' && typeof saved.attachment.url === 'string' && ['image', 'file'].includes(saved.attachment.type)) entry.composer.attachment = saved.attachment;
        if (typeof saved.requestId === 'string') entry.sends.restore(draftPayload(actorId, conversationId, entry.composer), saved.requestId);
      }
    } catch { entry.storageWarning = true; }
    this.entries.set(key, entry);
    return entry;
  }
  update(actorId: string, conversationId: string, update: (entry: ConversationDraft) => ConversationDraft): void {
    const entry = update(this.get(actorId, conversationId));
    const key = this.key(actorId, conversationId);
    this.entries.set(key, entry);
    const { draft, reply, attachment } = entry.composer;
    const mentions = validAgentMentions(draft, entry.composer.agentMentions);
    try {
      if (!draft && !reply && !attachment) this.storage?.removeItem(key);
      else this.storage?.setItem(key, JSON.stringify({ draft, reply, attachment, ...(mentions.length ? { agentMentions: mentions } : {}), requestId: entry.sends.retryId(draftPayload(actorId, conversationId, entry.composer)) }));
      entry.storageWarning = false;
    } catch {
      entry.storageWarning = true;
      // Do not restore an older version of a draft if this write exceeded the quota.
      try { this.storage?.removeItem(key); } catch { /* Storage can also be disabled. */ }
    }
    for (const listener of this.listeners) listener();
  }
}

export interface MentionQuery { start: number; end: number; query: string }
export function mentionQueryAt(text: string, caret: number): MentionQuery | null {
  const before = text.slice(0, caret);
  const match = /(?<![\p{L}\p{N}_@])@([\p{L}\p{N}_-]*)$/u.exec(before);
  return match ? { start: caret - match[1].length - 1, end: caret, query: match[1] } : null;
}
export function insertMention(text: string, caret: number, name: string): { text: string; caret: number } {
  const query = mentionQueryAt(text, caret);
  const start = query?.start ?? caret;
  const prefix = !query && start > 0 && /[\p{L}\p{N}_@]$/u.test(text.slice(0, start)) ? ' ' : '';
  const token = `${prefix}@${name} `;
  return { text: text.slice(0, start) + token + text.slice(caret), caret: start + token.length };
}
export function shouldSendOnEnter(event: { key: string; shiftKey: boolean; isComposing: boolean; keyCode?: number }): boolean {
  return event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229;
}

export function messagePreview(message: Message): string {
  if (message.system?.type === "member_joined") return t("{0} 邀请 {1} 加入了群聊", { 0: message.system.inviterName, 1: message.system.memberName });
  if (message.deletedAt) return t("消息已删除");
  if (message.text) return message.text;
  if (message.attachmentRemoved) return t("附件已清理：{0}", { 0: message.attachmentRemoved.name });
  if (message.attachment?.type === 'image') return t("[图片]");
  if (message.attachment) return t("[文件] {0}", { 0: message.attachment.name });
  return '';
}
