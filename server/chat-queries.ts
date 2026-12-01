import { cloneStateValue } from "./clone-state-value.js";
import { publicBillingMessage } from "./billing-notice.js";
import { Pool } from 'pg';
import type { Database } from './seed.js';
import type { Message, Principal } from '../src/types.js';
import type { ConversationSearchResult, ConversationSummary, MessagePage } from '../src/list-types.js';
import { HttpError } from './http-error.js';

export const MESSAGE_PAGE_SIZE = 50;
export const MAX_MESSAGE_PAGE_SIZE = 100;
export interface MessagePageQuery { limit?: unknown; before?: unknown; after?: unknown; around?: unknown; q?: unknown }
interface Bound { time: string; id: string }
interface ParsedQuery { limit: number; before?: Bound; after?: Bound; around?: string; q: string }
const invalid = (): never => { throw new HttpError(400, '消息分页参数无效', 'MESSAGE_CURSOR_INVALID'); };
const missing = (): never => { throw new HttpError(404, '没有找到这段聊天', 'CONVERSATION_NOT_FOUND'); };
export const compareMessages = (a: Pick<Message, 'createdAt' | 'id'>, b: Pick<Message, 'createdAt' | 'id'>) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
function cursor(actorId: string, conversationId: string, q: string, message: Pick<Message, 'id' | 'createdAt'>) {
  return Buffer.from(JSON.stringify({ v: 1, a: actorId, c: conversationId, q, t: message.createdAt, i: message.id })).toString('base64url');
}
function parseQuery(actorId: string, conversationId: string, query: MessagePageQuery): ParsedQuery {
  const limit = query.limit === undefined ? MESSAGE_PAGE_SIZE : typeof query.limit === 'string' && /^\d+$/.test(query.limit) ? Number(query.limit) : query.limit;
  if (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > MAX_MESSAGE_PAGE_SIZE) invalid();
  if (query.q !== undefined && (typeof query.q !== 'string' || query.q.length > 200 || query.q.includes('\0'))) invalid();
  const q = typeof query.q === 'string' ? query.q.trim() : '';
  const decode = (value: unknown): Bound | undefined => {
    if (value === undefined) return;
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,3000}$/.test(value)) return invalid();
    try {
      const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
      if (parsed.v !== 1 || parsed.a !== actorId || parsed.c !== conversationId || parsed.q !== q || typeof parsed.t !== 'string' || !Number.isFinite(Date.parse(parsed.t)) || typeof parsed.i !== 'string' || !parsed.i || parsed.i.length > 200) return invalid();
      return { time: parsed.t, id: parsed.i };
    } catch { return invalid(); }
  };
  const before = decode(query.before), after = decode(query.after);
  if ([before, after, query.around].filter(value => value !== undefined).length > 1) invalid();
  if (query.around !== undefined && (typeof query.around !== 'string' || !query.around || query.around.length > 200 || q)) invalid();
  return { limit: Number(limit), before, after, around: query.around as string | undefined, q };
}
function publicMessage(message: Message, actorId: string): Message {
  if (!message.deletedAt) return cloneStateValue(publicBillingMessage(message, actorId));
  const { attachment: _attachment, artifacts: _artifacts, replyOptions: _options, ...tombstone } = message;
  return { ...cloneStateValue(publicBillingMessage(tombstone, actorId)), text: '', reactions: {} };
}
function publicPerson(person: Principal, actorId: string): Principal {
  if (person.ownerId === actorId) return cloneStateValue(person);
  const { soul: _soul, ...view } = person;
  return cloneStateValue(view);
}
function page(actorId: string, conversationId: string, q: string, revision: number, items: Message[], related: Message[], principals: Principal[], older: boolean, newer: boolean): MessagePage {
  const rows = items.map(message => publicMessage(message, actorId)).sort(compareMessages);
  return { conversationId, items: rows, relatedMessages: related.filter(message => message.conversationId === conversationId).map(message => publicMessage(message, actorId)), principals: principals.map(person => publicPerson(person, actorId)), revision,
    nextCursor: older && rows.length ? cursor(actorId, conversationId, q, rows[0]) : null,
    nextAfterCursor: newer && rows.length ? cursor(actorId, conversationId, q, rows.at(-1)!) : null };
}
/** Synchronous fallback for local/demo snapshots; production HTTP uses the indexed repository below. */
export function messagePage(database: Readonly<Database>, actorId: string, conversationId: string, query: MessagePageQuery = {}): MessagePage {
  const parsed = parseQuery(actorId, conversationId, query);
  if (!database.conversations.some(chat => chat.id === conversationId && chat.memberIds.includes(actorId))) missing();
  const rows = database.messages.filter(message => message.conversationId === conversationId && !message.generating && (!parsed.q || !message.deletedAt && [message.text, message.attachment?.name ?? message.attachmentRemoved?.name, message.system?.inviterName, message.system?.memberName].filter(Boolean).join(' ').toLocaleLowerCase().includes(parsed.q.toLocaleLowerCase()))).sort(compareMessages);
  let start = Math.max(0, rows.length - parsed.limit), end = rows.length;
  if (parsed.before) { end = rows.findIndex(message => compareMessages(message, { createdAt: parsed.before!.time, id: parsed.before!.id }) >= 0); if (end < 0) end = rows.length; start = Math.max(0, end - parsed.limit); }
  if (parsed.after) { start = rows.findIndex(message => compareMessages(message, { createdAt: parsed.after!.time, id: parsed.after!.id }) > 0); if (start < 0) start = rows.length; end = Math.min(rows.length, start + parsed.limit); }
  if (parsed.around) { const index = rows.findIndex(message => message.id === parsed.around); if (index < 0) throw new HttpError(404, '没有找到这条消息', 'MESSAGE_NOT_FOUND'); start = Math.max(0, index - Math.floor(parsed.limit / 2)); end = Math.min(rows.length, index + parsed.limit - Math.floor(parsed.limit / 2)); }
  const ownRequests = new Map(Object.entries(database.requests).filter(([key]) => key.startsWith(`${actorId}:`)).map(([key, receipt]) => [receipt.messageId, key.slice(actorId.length + 1)]));
  const items = rows.slice(start, end).map(message => message.senderId === actorId && ownRequests.has(message.id) ? { ...message, clientRequestId: ownRequests.get(message.id) } : message);
  const relatedIds = new Set(items.flatMap(message => message.replyToId ? [message.replyToId] : []));
  const related = database.messages.filter(message => message.conversationId === conversationId && relatedIds.has(message.id));
  const people = new Set([...items, ...related].flatMap(message => [message.senderId, ...(message.recipientIds ?? []), ...Object.values(message.reactions).flat()]));
  return page(actorId, conversationId, parsed.q, database.revision ?? 0, items, related, database.principals.filter(person => people.has(person.id)), start > 0, end < rows.length);
}
export function conversationSummaries(database: Readonly<Database>, actorId: string, legacySeen: Record<string, string> = {}): ConversationSummary[] {
  const summaries = new Map(database.conversations.filter(chat => chat.memberIds.includes(actorId)).map(chat => [chat.id, { conversationId: chat.id, unreadCount: 0, unreadSenderIds: [], legacyUnreadCount: 0, legacyUnreadSenderIds: [] } as ConversationSummary]));
  for (const message of database.messages) {
    const summary = summaries.get(message.conversationId);
    if (!summary || message.generating) continue;
    if (!summary.lastMessage || compareMessages(summary.lastMessage, message) < 0) summary.lastMessage = { id: message.id, conversationId: message.conversationId, senderId: message.senderId, createdAt: message.createdAt, text: message.deletedAt ? '' : message.text.slice(0, 600), reactions: {}, ...(message.deletedAt ? { deletedAt: message.deletedAt } : {}), ...(message.system ? { system: message.system } : {}), ...(message.attachmentRemoved ? { attachmentRemoved: message.attachmentRemoved } : {}), ...(!message.deletedAt && message.attachment ? { attachment: { name: message.attachment.name.slice(0, 250), type: message.attachment.type, url: '' } } : {}) };
    if (summary.lastMessage?.id === message.id) {
      const billingNotice = publicBillingMessage(message, actorId).billingNotice;
      if (billingNotice) summary.lastMessage.billingNotice = billingNotice;
    }
    if (message.system || message.deletedAt || message.senderId === actorId) continue;
    if (message.recipientIds) {
      if (!message.recipientIds.includes(actorId) || message.readBy?.[actorId]) continue;
      summary.unreadCount++; if (!summary.unreadSenderIds.includes(message.senderId)) summary.unreadSenderIds.push(message.senderId);
    } else if (message.createdAt > (legacySeen[message.conversationId] ?? '0')) {
      summary.legacyUnreadCount!++;
      if (!summary.legacyUnreadSenderIds!.includes(message.senderId)) summary.legacyUnreadSenderIds!.push(message.senderId);
      if (!summary.legacyNewestAt || summary.legacyNewestAt < message.createdAt) summary.legacyNewestAt = message.createdAt;
    }
  }
  return [...summaries.values()];
}

function searchInput(query: unknown, parentId?: unknown): { query: string; parentId?: string } {
  if (typeof query !== 'string' || !query.trim() || query.length > 200 || query.includes('\0')) invalid();
  if (parentId !== undefined && (typeof parentId !== 'string' || !parentId || parentId.length > 200)) invalid();
  return { query: (query as string).trim(), parentId: parentId as string | undefined };
}
export function searchConversations(database: Readonly<Database>, actorId: string, query: unknown, parentId?: unknown): ConversationSearchResult {
  const input=searchInput(query,parentId), needle=input.query.toLocaleLowerCase();
  const allowed=database.conversations.filter(chat=>chat.memberIds.includes(actorId) && (!input.parentId || chat.thread?.parentId===input.parentId && chat.ownerId===actorId));
  const matched=new Set(allowed.filter(chat=>chat.name.toLocaleLowerCase().includes(needle)).map(chat=>chat.id));
  const ids=new Set(allowed.map(chat=>chat.id));
  for(const message of database.messages) if(ids.has(message.conversationId) && !message.deletedAt && !message.generating && [message.text,message.attachment?.name??message.attachmentRemoved?.name,message.system?.inviterName,message.system?.memberName].filter(Boolean).join(' ').toLocaleLowerCase().includes(needle)) matched.add(message.conversationId);
  const ordered=[...matched].sort();
  return {conversationIds:ordered.slice(0,100),truncated:ordered.length>100,revision:database.revision??0};
}

export const CHAT_QUERY_SCHEMA = `
ALTER TABLE mewa_messages
  ADD COLUMN IF NOT EXISTS created_at text GENERATED ALWAYS AS (payload->>'createdAt') STORED,
  ADD COLUMN IF NOT EXISTS search_text text GENERATED ALWAYS AS (text || ' ' || coalesce(payload#>>'{attachment,name}',payload#>>'{attachmentRemoved,name}','') || ' ' || coalesce(payload#>>'{system,inviterName}','') || ' ' || coalesce(payload#>>'{system,memberName}','')) STORED;
CREATE INDEX IF NOT EXISTS mewa_messages_cursor ON mewa_messages(conversation_id, created_at COLLATE "C", id COLLATE "C");
CREATE INDEX IF NOT EXISTS mewa_requests_message ON mewa_state_entries((payload->>'messageId'), key) WHERE collection='requests';`;

/** ACL, revision and bounded rows come from one PostgreSQL statement/snapshot. */
export async function createPostgresChatQueries(options: { pool?: Pool; connectionString?: string }) {
  const ownPool = !options.pool;
  const pool = options.pool ?? new Pool({ connectionString: options.connectionString, max: 2, connectionTimeoutMillis: 5000, statement_timeout: 5000, application_name: 'mewa-chat-queries' });
  if (ownPool) pool.on('error', () => console.error('Mewa chat query connection failed'));
  const setup = await pool.connect().catch(async error => { if (ownPool) await pool.end(); throw error; });
  try {
    await setup.query('BEGIN');
    await setup.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('mewa-chat-queries-schema'))");
    await setup.query(CHAT_QUERY_SCHEMA); await setup.query('COMMIT');
  } catch (error) { await setup.query('ROLLBACK').catch(() => {}); if (ownPool) { setup.release(); await pool.end(); } else setup.release(); throw error; }
  setup.release();
  return {
    async messages(actorId: string, conversationId: string, query: MessagePageQuery = {}): Promise<MessagePage> {
      const input = parseQuery(actorId, conversationId, query);
      const mode = input.around ? 'around' : input.after ? 'after' : 'before';
      const bound = input.before ?? input.after;
      const pattern = input.q ? `%${input.q.replace(/[\\%_]/g, value => `\\${value}`)}%` : null;
      const result = await pool.query(`WITH authorized AS (
        SELECT 1 FROM mewa_conversation_members members JOIN mewa_conversations chats ON chats.id=members.conversation_id
        WHERE members.principal_id=$1 AND members.conversation_id=$2
      ), anchor AS (
        SELECT created_at,id FROM mewa_messages WHERE conversation_id=$2 AND id=$8 AND EXISTS(SELECT 1 FROM authorized)
      ), older AS (
        SELECT payload,created_at,id FROM mewa_messages WHERE conversation_id=$2 AND EXISTS(SELECT 1 FROM authorized)
          AND ($7::text IS NULL OR (coalesce(payload->>'deletedAt','')='' AND search_text ILIKE $7))
          AND CASE WHEN $3='around' THEN (created_at COLLATE "C",id COLLATE "C") <= (SELECT created_at COLLATE "C",id COLLATE "C" FROM anchor)
                   ELSE $4::text IS NULL OR (created_at COLLATE "C",id COLLATE "C") < ($4 COLLATE "C",$5 COLLATE "C") END
        ORDER BY created_at COLLATE "C" DESC,id COLLATE "C" DESC LIMIT CASE WHEN $3='after' THEN 0 WHEN $3='around' THEN ($6::integer/2)+1 ELSE $6::integer END
      ), newer AS (
        SELECT payload,created_at,id FROM mewa_messages WHERE conversation_id=$2 AND EXISTS(SELECT 1 FROM authorized)
          AND ($7::text IS NULL OR (coalesce(payload->>'deletedAt','')='' AND search_text ILIKE $7))
          AND CASE WHEN $3='around' THEN (created_at COLLATE "C",id COLLATE "C") > (SELECT created_at COLLATE "C",id COLLATE "C" FROM anchor) ELSE (created_at COLLATE "C",id COLLATE "C") > ($4 COLLATE "C",$5 COLLATE "C") END
        ORDER BY created_at COLLATE "C",id COLLATE "C" LIMIT CASE WHEN $3='before' THEN 0 WHEN $3='around' THEN $6::integer-($6::integer/2)-1 ELSE $6::integer END
      ), selected AS (SELECT * FROM older UNION ALL SELECT * FROM newer), related AS (
        SELECT payload FROM mewa_messages WHERE conversation_id=$2 AND id IN (SELECT payload->>'replyToId' FROM selected)
      ), people AS (
        SELECT DISTINCT jsonb_array_elements_text(jsonb_build_array(payload->>'senderId') || coalesce(payload->'recipientIds','[]'::jsonb) ||
          coalesce((SELECT jsonb_agg(recipient) FROM jsonb_each(coalesce(payload->'reactions','{}'::jsonb)) reaction, jsonb_array_elements_text(reaction.value) recipient),'[]'::jsonb)) AS id
        FROM (SELECT payload FROM selected UNION ALL SELECT payload FROM related) bodies
      ) SELECT EXISTS(SELECT 1 FROM authorized) AS authorized,
        (SELECT revision FROM mewa_state_revision WHERE singleton) AS revision,
        ($8::text IS NULL OR EXISTS(SELECT 1 FROM anchor)) AS found,
        coalesce((SELECT jsonb_agg(CASE WHEN payload->>'senderId'=$1 AND receipt.key IS NOT NULL THEN payload || jsonb_build_object('clientRequestId',substring(receipt.key FROM length($1)+2)) ELSE payload END ORDER BY selected.created_at COLLATE "C",selected.id COLLATE "C")
          FROM selected LEFT JOIN LATERAL (SELECT key FROM mewa_state_entries WHERE collection='requests' AND payload->>'messageId'=selected.id AND left(key,length($1)+1)=$1||':' LIMIT 1) receipt ON true),'[]'::jsonb) AS items,
        coalesce((SELECT jsonb_agg(payload) FROM related),'[]'::jsonb) AS related,
        coalesce((SELECT jsonb_agg(payload) FROM mewa_principals WHERE id IN(SELECT id FROM people)),'[]'::jsonb) AS principals,
        EXISTS(SELECT 1 FROM mewa_messages WHERE conversation_id=$2 AND ($7::text IS NULL OR (coalesce(payload->>'deletedAt','')='' AND search_text ILIKE $7)) AND (created_at COLLATE "C",id COLLATE "C") < (SELECT created_at COLLATE "C",id COLLATE "C" FROM selected ORDER BY created_at COLLATE "C",id COLLATE "C" LIMIT 1)) AS older,
        EXISTS(SELECT 1 FROM mewa_messages WHERE conversation_id=$2 AND ($7::text IS NULL OR (coalesce(payload->>'deletedAt','')='' AND search_text ILIKE $7)) AND (created_at COLLATE "C",id COLLATE "C") > (SELECT created_at COLLATE "C",id COLLATE "C" FROM selected ORDER BY created_at COLLATE "C" DESC,id COLLATE "C" DESC LIMIT 1)) AS newer`,
      [actorId, conversationId, mode, bound?.time ?? null, bound?.id ?? null, input.limit, pattern, input.around ?? null]);
      const row = result.rows[0];
      if (!row.authorized) missing();
      if (!row.found) throw new HttpError(404, '没有找到这条消息', 'MESSAGE_NOT_FOUND');
      return page(actorId, conversationId, input.q, Number(row.revision), row.items, row.related, row.principals, row.older, row.newer);
    },
    async searchConversations(actorId: string, query: unknown, parentId?: unknown): Promise<ConversationSearchResult> {
      const input=searchInput(query,parentId), pattern=`%${input.query.replace(/[\\%_]/g,value=>`\\${value}`)}%`;
      const result=await pool.query(`WITH matches AS (
        SELECT chats.id FROM mewa_conversations chats JOIN mewa_conversation_members members ON members.conversation_id=chats.id AND members.principal_id=$1
        WHERE ($3::text IS NULL OR (chats.payload#>>'{thread,parentId}'=$3 AND chats.payload->>'ownerId'=$1))
          AND (chats.payload->>'name' ILIKE $2 OR EXISTS(SELECT 1 FROM mewa_messages messages WHERE messages.conversation_id=chats.id
            AND coalesce(messages.payload->>'deletedAt','')='' AND coalesce(messages.payload->>'generating','false')<>'true'
            AND messages.search_text ILIKE $2))
        ORDER BY chats.id COLLATE "C" LIMIT 101
      ) SELECT (SELECT revision FROM mewa_state_revision WHERE singleton) AS revision,coalesce((SELECT jsonb_agg(id ORDER BY id COLLATE "C") FROM matches),'[]'::jsonb) AS ids`,[actorId,pattern,input.parentId??null]);
      const ids=result.rows[0].ids as string[];
      return {conversationIds:ids.slice(0,100),truncated:ids.length>100,revision:Number(result.rows[0].revision)};
    },
    async close() { if (ownPool) await pool.end(); },
  };
}
