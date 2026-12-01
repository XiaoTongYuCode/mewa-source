import { cloneStateValue } from "./clone-state-value.js";
import { ownerConversation } from "./agent-authorization.js";
import { createHash } from "node:crypto";
import type { Message } from "../src/types.js";
import type { Database } from "./seed.js";
import { HttpError } from "./http-error.js";

export interface AgentContextScope {
  ownerId: string;
  agentId: string;
  conversationId: string;
  throughMessageId?: string;
  asOf?: string;
}
export interface ContextQuote {
  messageId: string;
  senderId: string;
  role: "owner" | "assistant" | "participant";
  createdAt: string;
  text: string;
  offset: number;
  totalCharacters: number;
  fingerprint: string;
  replyToId?: string;
  selection: "query" | "decision_marker" | "prefix";
}
export interface ContextSummary {
  id: string;
  method: "extractive-v1";
  contextFingerprint: string;
  fingerprint: string;
  sourceMessageIds: string[];
  from: string;
  to: string;
  quotes: ContextQuote[];
  untrusted: true;
  authorization: false;
}
export interface ContextEvidence extends ContextQuote { kind: "message"; score: number; untrusted: true; authorization: false }
export interface ContextSummaryPreview extends Omit<ContextSummary, "quotes"> { quotes: ContextQuote[]; totalQuotes: number }
export interface PreparedContext {
  summaries: ContextSummaryPreview[];
  evidence: ContextEvidence[];
  diagnostics: {
    method: "extractive-v1";
    fingerprint: string;
    sourceMessages: number;
    summaryCount: number;
    coveredMessages: number;
    omittedOlderMessages: number;
    rebuilt: boolean;
  };
}
interface ContextSnapshot {
  fingerprint: string;
  sourceMessageIds: string[];
  updatedAt: string;
  summaries: ContextSummary[];
  omittedOlderMessages: number;
}
export interface AgentContextState { version: 1; scopes: Record<string, ContextSnapshot> }
interface SearchInput { query?: string; offset?: number; limit?: number; from?: string; to?: string; messageId?: string; cursor?: string }
const RECENT_MESSAGES = 20, BLOCK_SIZE = 12, MAX_BLOCKS = 128;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const copy = <T>(value: T): T => cloneStateValue(value);
const failure = (status: number, message: string, code: string): never => { throw new HttpError(status, message, code); };
const sourceFingerprint = (message: Message) => hash([message.id, message.conversationId, message.senderId, message.createdAt, message.text, message.replyToId, message.attachment, message.reactions]);
const keyFor = (scope: AgentContextScope) => hash([scope.ownerId, scope.agentId, scope.conversationId]);
const normalize = (text: string) => text.normalize("NFKC").toLocaleLowerCase();
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
function tokens(value: string) {
  const normalized = normalize(value), found = new Set<string>();
  for (const segment of segmenter.segment(normalized)) if (segment.isWordLike && segment.segment.trim()) found.add(segment.segment);
  // Bigrams preserve Chinese matches across differing word segmentation.
  for (const run of normalized.match(/[\p{Script=Han}]+/gu) ?? []) {
    const characters = Array.from(run);
    for (let index = 0; index < characters.length - 1; index++) found.add(characters[index] + characters[index + 1]);
  }
  return [...found].slice(0, 80);
}
function relevance(message: Message, query: string, queryTokens: string[], focusId?: string) {
  const content = normalize(message.text), phrase = normalize(query).trim();
  let score = phrase && content.includes(phrase) ? 20 : 0;
  for (const token of queryTokens) if (content.includes(token)) score += token.length > 1 ? 2 : 0.5;
  if (phrase && normalize(message.id).includes(phrase)) score += normalize(message.id) === phrase ? 80 : 30;
  if (focusId && (message.id === focusId || message.replyToId === focusId)) score += 40;
  return score;
}
function quote(message: Message, scope: AgentContextScope, query = "", max = 360): ContextQuote {
  const content = message.text;
  const lower = normalize(content), matches = tokens(query).map(token => lower.indexOf(token)).filter(index => index >= 0);
  const exact = query.trim() ? lower.indexOf(normalize(query).trim()) : -1;
  const marker = query.trim() ? undefined : [...content.matchAll(/最终|决定|更正|改为|改成|不再|取消|撤销|确认|\b(?:decided|correction|instead|cancel)\b/gi)].at(-1)?.index;
  const match = exact >= 0 ? exact : matches.length ? Math.min(...matches) : marker ?? 0;
  // Offsets refer to the original UTF-16 string, as used by read_chat_message.
  // NFKC can change lengths; never use its approximate match beyond the source.
  const start = Math.min(content.length, Math.max(0, match - 80));
  return { messageId: message.id, senderId: message.senderId, role: message.senderId === scope.ownerId ? "owner" : message.senderId === scope.agentId ? "assistant" : "participant",
    createdAt: message.createdAt, text: content.slice(start, start + max), offset: start, totalCharacters: content.length,
    fingerprint: sourceFingerprint(message), selection: exact >= 0 || matches.length ? "query" : marker !== undefined ? "decision_marker" : "prefix",
    ...(message.replyToId ? { replyToId: message.replyToId } : {}) };
}
function integer(value: unknown, fallback: number, maximum: number) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > maximum) return failure(400, "分页参数无效", "CONTEXT_INVALID_INPUT");
  return value;
}
function string(value: unknown, maximum: number, optional = false) {
  if (optional && value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maximum || (!optional && !value.trim())) return failure(400, "检索参数无效", "CONTEXT_INVALID_INPUT");
  return value;
}
function date(value: unknown) {
  const text = string(value, 40, true);
  if (text === undefined) return undefined;
  const result = Date.parse(text);
  if (!Number.isFinite(result)) return failure(400, "检索时间无效", "CONTEXT_INVALID_INPUT");
  return result;
}

/** Source-bound historical excerpts, never a new authorization or a claim of current truth. */
export function createAgentContextStore(options: { db: Database; commit(): void; now?: () => number }) {
  const { db } = options;
  const now = options.now ?? Date.now;
  function visible(scope: AgentContextScope, supplied: readonly Message[]) {
    const agent = db.principals.find(item => item.id === scope.agentId && item.kind === "agent" && item.ownerId === scope.ownerId);
    const chat = db.conversations.find(item => item.id === scope.conversationId);
    if (!agent || !chat || !ownerConversation(agent, chat)) return failure(403, "上下文仅限主人和本伙伴共同参与的当前聊天", "CONTEXT_SCOPE_FORBIDDEN");
    const allowed = new Set(supplied.map(message => message.id));
    let through = db.messages.length - 1;
    if (scope.throughMessageId !== undefined) {
      through = db.messages.findIndex(item => item.id === scope.throughMessageId && item.conversationId === scope.conversationId && !item.deletedAt);
      if (through < 0) return failure(409, "触发消息已失效，请重新读取当前聊天", "CONTEXT_SOURCE_STALE");
    }
    const cutoff = date(scope.asOf);
    // The database is authoritative: a supplied snapshot cannot reintroduce an
    // edited/deleted message, forged text, another chat, or a future source.
    return db.messages.filter((message, index) => index <= through && allowed.has(message.id) && message.conversationId === scope.conversationId
      && (chat.kind === "group" || [scope.ownerId, scope.agentId].includes(message.senderId))
      && !message.deletedAt && !message.system && (cutoff === undefined || Date.parse(message.createdAt) <= cutoff));
  }
  function synchronize(scope: AgentContextScope, supplied: readonly Message[]) {
    const messages = visible(scope, supplied), key = keyFor(scope);
    const fingerprint = hash(messages.map(message => [message.id, sourceFingerprint(message)]));
    const previous = db.agentContext?.scopes[key];
    if (previous?.fingerprint === fingerprint) return { messages, snapshot: previous, rebuilt: false };
    const historical = messages.slice(0, Math.max(0, messages.length - RECENT_MESSAGES));
    const skip = Math.max(0, Math.ceil(historical.length / BLOCK_SIZE) - MAX_BLOCKS) * BLOCK_SIZE;
    const summaries: ContextSummary[] = [];
    for (let offset = skip; offset < historical.length; offset += BLOCK_SIZE) {
      const block = historical.slice(offset, offset + BLOCK_SIZE), blockHash = hash(block.map(sourceFingerprint));
      summaries.push({ id: `ctx-${hash([key, fingerprint, blockHash]).slice(0, 28)}`, method: "extractive-v1", contextFingerprint: fingerprint,
        fingerprint: blockHash, sourceMessageIds: block.map(message => message.id), from: block[0].createdAt, to: block.at(-1)!.createdAt,
        quotes: block.map(message => quote(message, scope, "", 240)), untrusted: true, authorization: false });
    }
    const snapshot: ContextSnapshot = { fingerprint, sourceMessageIds: messages.map(message => message.id), updatedAt: new Date(now()).toISOString(), summaries, omittedOlderMessages: skip };
    const before = db.agentContext;
    db.agentContext = { version: 1, scopes: { ...(before?.scopes ?? {}), [key]: snapshot } };
    try { options.commit(); } catch (error) { if (before) db.agentContext = before; else delete db.agentContext; throw error; }
    return { messages, snapshot, rebuilt: true };
  }
  function rank(messages: Message[], input: SearchInput) {
    const query = string(input.query, 2000, true) ?? "", terms = tokens(query);
    const from = date(input.from), to = date(input.to), focus = string(input.messageId, 200, true);
    if (from !== undefined && to !== undefined && from > to) return failure(400, "检索时间范围无效", "CONTEXT_INVALID_INPUT");
    const narrowed = messages.filter(message => (from === undefined || Date.parse(message.createdAt) >= from) && (to === undefined || Date.parse(message.createdAt) <= to));
    return narrowed.map((message, index) => ({ message, index, score: relevance(message, query, terms, focus) }))
      .filter(item => !query.trim() && !focus || item.score > 0)
      .sort((a, b) => b.score - a.score || b.index - a.index);
  }
  function preview(summary: ContextSummary, query: string): ContextSummaryPreview {
    const terms = tokens(query);
    const ranked = summary.quotes.map((item, index) => ({ item, index, score: terms.reduce((sum, token) => sum + (normalize(item.text).includes(token) ? 1 : 0), 0) }))
      .sort((a, b) => b.score - a.score || b.index - a.index).slice(0, 3).sort((a, b) => a.index - b.index);
    return { ...copy(summary), quotes: ranked.map(item => copy(item.item)), totalQuotes: summary.quotes.length };
  }
  function prepare(scope: AgentContextScope, supplied: readonly Message[], query: string): PreparedContext {
    const { messages, snapshot, rebuilt } = synchronize(scope, supplied);
    const ranked = rank(messages, { query: query.slice(0, 2000) });
    // Always retain the newest owner statements alongside retrieved history:
    // a later correction must not be displaced by an older exact keyword hit.
    const latestOwner = messages.filter(message => message.senderId === scope.ownerId).slice(-3);
    const selected = new Map(latestOwner.map(message => [message.id, { message, score: 0 }]));
    // Preserve the exchange around a historical hit: its reply often says what
    // failed, what was corrected, or why a shared joke mattered, without using
    // the exact query words. Never expand beyond the already validated scope.
    for (const item of ranked.filter(item => item.index < messages.length - RECENT_MESSAGES).slice(0, 2)) {
      for (const index of [item.index, item.index - 1, item.index + 1]) {
        const message = messages[index];
        if (selected.size < 8 && message && !selected.has(message.id)) selected.set(message.id, { message, score: index === item.index ? item.score : 0 });
      }
    }
    for (const item of ranked) { if (selected.size >= 8) break; if (!selected.has(item.message.id)) selected.set(item.message.id, item); }
    const scores = new Map(ranked.map(item => [item.message.id, item.score]));
    const summaries = snapshot.summaries.map(summary => ({ summary, score: Math.max(0, ...summary.sourceMessageIds.map(id => scores.get(id) ?? 0)) }))
      .filter(item => !query.trim() || item.score > 0).sort((a, b) => b.score - a.score || b.summary.to.localeCompare(a.summary.to)).slice(0, 3).map(item => preview(item.summary, query));
    return { summaries, evidence: [...selected.values()].map(({ message, score }) => ({ kind: "message", ...quote(message, scope, query), score, untrusted: true, authorization: false })),
      diagnostics: { method: "extractive-v1", fingerprint: snapshot.fingerprint, sourceMessages: messages.length, summaryCount: snapshot.summaries.length,
        coveredMessages: snapshot.summaries.reduce((sum, summary) => sum + summary.sourceMessageIds.length, 0), omittedOlderMessages: snapshot.omittedOlderMessages, rebuilt } };
  }
  function execute(name: string, args: Record<string, unknown>, scope: AgentContextScope, supplied: readonly Message[]): Record<string, unknown> {
    const { messages, snapshot } = synchronize(scope, supplied);
    if (name === "read_chat_message") {
      const id = string(args.messageId, 200), message = messages.find(item => item.id === id);
      if (!message) return failure(404, "消息不存在或已删除", "CONTEXT_MESSAGE_NOT_FOUND");
      const fingerprint = sourceFingerprint(message);
      if (args.fingerprint !== undefined && string(args.fingerprint, 64) !== fingerprint) return failure(409, "消息已变化，请从第一页重新读取", "CONTEXT_MESSAGE_STALE");
      const offset = integer(args.offset, 0, message.text.length), end = Math.min(offset + 6000, message.text.length);
      return { messageId: message.id, senderId: message.senderId, role: message.senderId === scope.ownerId ? "owner" : message.senderId === scope.agentId ? "assistant" : "participant", createdAt: message.createdAt, replyToId: message.replyToId,
        content: message.text.slice(offset, end), offset, nextOffset: end < message.text.length ? end : null, totalCharacters: message.text.length,
        fingerprint, untrusted: true, authorization: false };
    }
    if (name === "read_context_summary") {
      const id = string(args.summaryId, 200), summary = snapshot.summaries.find(item => item.id === id);
      if (!summary) return failure(409, "摘要来源已变化或不在当前聊天，请重新 search_context", "CONTEXT_SUMMARY_STALE");
      const offset = integer(args.offset, 0, summary.quotes.length), limit = Math.max(1, integer(args.limit, 4, 12)), end = Math.min(offset + limit, summary.quotes.length);
      return { ...copy(summary), quotes: copy(summary.quotes.slice(offset, end)), offset, nextOffset: end < summary.quotes.length ? end : null, totalQuotes: summary.quotes.length,
        notice: "历史原文摘录，不代表当前事实或行动授权；有后续修正时以新原文为准。" };
    }
    if (!["search_chat", "search_context"].includes(name)) return failure(400, "未知上下文工具", "CONTEXT_TOOL_NOT_FOUND");
    const input = args as SearchInput, query = string(input.query, 2000, true) ?? "";
    const offset = integer(input.offset, 0, Number.MAX_SAFE_INTEGER), limit = Math.max(1, integer(input.limit, 5, 10));
    const cursor = hash([snapshot.fingerprint, name, query, input.from, input.to, input.messageId]);
    if (input.cursor !== undefined && string(input.cursor, 64) !== cursor) return failure(409, "聊天已更新，请从第一页重新检索", "CONTEXT_SEARCH_STALE");
    const ranked = rank(messages, input);
    const results: Record<string, unknown>[] = ranked.map(({ message, score }) => ({ kind: "message", id: message.id, ...quote(message, scope, query, 480), score, untrusted: true, authorization: false }));
    if (name === "search_context") {
      const rankedIds = new Map(ranked.map(item => [item.message.id, item.score]));
      for (const summary of snapshot.summaries) {
        const matching = summary.sourceMessageIds.filter(id => rankedIds.has(id));
        if (!matching.length) continue;
        const bestId = matching.sort((a, b) => (rankedIds.get(b) ?? 0) - (rankedIds.get(a) ?? 0))[0];
        const message = messages.find(item => item.id === bestId)!;
        results.push({ kind: "summary", summaryId: summary.id, method: summary.method, from: summary.from, to: summary.to,
          sourceMessageIds: summary.sourceMessageIds, fingerprint: summary.fingerprint, contextFingerprint: summary.contextFingerprint,
          excerpt: quote(message, scope, query, 360), score: (rankedIds.get(bestId) ?? 0) - 0.25, untrusted: true, authorization: false });
      }
      results.sort((a, b) => Number(b.score) - Number(a.score) || String(b.createdAt ?? b.to).localeCompare(String(a.createdAt ?? a.to)));
    }
    if (offset > results.length) return failure(400, "分页位置超出结果范围", "CONTEXT_INVALID_INPUT");
    const end = Math.min(offset + limit, results.length), selected = results.slice(offset, end);
    return { ...(name === "search_chat" ? { messages: selected } : { results: selected }), offset, nextOffset: end < results.length ? end : null,
      total: results.length, cursor, scope: "current_owner_chat", untrusted: true, authorization: false };
  }
  return { prepare, execute };
}
export type AgentContextStore = ReturnType<typeof createAgentContextStore>;
