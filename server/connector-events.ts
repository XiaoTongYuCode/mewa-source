import { cloneStateValue } from './clone-state-value.js';
import { createHash, randomUUID } from "node:crypto";
import type { AgentToolDefinition } from "./agent-tool-types.js";
import type { PlatformScope } from "./agent-platform-types.js";
import type { StateCommands, SyncResult } from './state-commands.js';

export const CONNECTOR_EVENT_TICK_MS = 30_000;
const MIN_INTERVAL_SECONDS = 60;
const MAX_PAGES = 20;
const MAX_SEEN = 2_000;
type Json = Record<string, unknown>;
export type ConnectorEventSource = "google_mail" | "google_calendar";
export interface ConnectorWakeEvent {
  id: string;
  ownerId: string;
  agentId: string;
  conversationId: string;
  kind: "connector";
  summary: string;
  occurredAt: string;
}
interface ConnectorCursor {
  initialized: boolean;
  checkedThrough?: string;
  seen: Record<string, string>;
}
export interface ConnectorWatch {
  id: string;
  ownerId: string;
  agentId: string;
  conversationId: string;
  source: ConnectorEventSource;
  query?: string;
  calendarId?: string;
  lookAheadDays: number;
  intervalSeconds: number;
  requestMessageId: string;
  status: "active" | "error" | "disconnected" | "stopped";
  createdAt: string;
  updatedAt: string;
  nextPollAt: string;
  lastPolledAt?: string;
  failureCount: number;
  error?: { code: string; message: string; at: string };
  cursor: ConnectorCursor;
}
export interface ConnectorEventState {
  watches: ConnectorWatch[];
  pendingEvents: ConnectorWakeEvent[];
}
export interface ConnectorEventScope extends PlatformScope {
  /** Supplied by the coordinator from the authenticated owner's actual message, never tool arguments. */
  subscriptionRequest?: { messageId: string; text: string };
}
export interface ConnectorEventOptions {
  state(write?: boolean): ConnectorEventState;
  commit(): void;
  commands?: StateCommands;
  read(name: string, args: Json, scope: PlatformScope): Promise<Json>;
  /** With commands this mutates the current draft synchronously. Legacy adapters may await an idempotent queue. */
  enqueue(event: ConnectorWakeEvent): void | Promise<void>;
  now?: () => number;
  canPoll?(watch: ConnectorWatch): boolean;
  schedulerEnabled?: boolean;
}
const tool = (name: string, description: string, properties: Json = {}, required: string[] = []): AgentToolDefinition => ({
  type: "function", function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } },
});
const TOOLS = [
  tool("watch_connector_events", "仅当用户在当前私聊明确要求持续观察邮箱或日历时建立订阅，无需审批。已有 Google 授权不代表用户要求监控；不要自行订阅。首次读取只建立基线，后续变化唤醒 Agent 判断是否值得回应。缺少读取授权时返回错误，不创建 OAuth 请求。", {
    source: { type: "string", enum: ["google_mail", "google_calendar"] },
    query: { type: "string", description: "Gmail 查询条件，默认 in:inbox；仅对新到邮件变化唤醒。", maxLength: 1000 },
    calendarId: { type: "string", description: "Google 日历 ID，默认 primary。", maxLength: 500 },
    intervalSeconds: { type: "integer", minimum: 60, maximum: 86400, description: "读取间隔，默认 300 秒；唤醒不等于必须发消息。" },
    lookAheadDays: { type: "integer", minimum: 1, maximum: 30, description: "日历向前观察天数，默认 7。" },
  }, ["source"]),
  tool("list_connector_watches", "列出当前用户与本 Agent 的连接器订阅、最后读取时间、断连和错误；授权不会自动创建订阅。"),
  tool("stop_connector_watch", "停止当前用户与本 Agent 的连接器订阅，并取消尚未交付的变化事件，无需审批。", { watchId: { type: "string" } }, ["watchId"]),
];

function hash(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function object(value: unknown): Json | undefined { return value && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined; }
function string(value: unknown, fallback: string, max: number): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.length > max || value.includes("\0")) throw new Error("订阅参数无效或过长");
  return value.trim();
}
function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || Number(value) < min || Number(value) > max) throw new Error(`数值须为 ${min}–${max}`);
  return Number(value);
}
function hasSubscriptionRequest(scope: ConnectorEventScope, source: ConnectorEventSource): boolean {
  const request = scope.subscriptionRequest;
  if (!request?.messageId || !request.text || request.text.length > 30_000) return false;
  const text = request.text;
  const subject = source === "google_mail" ? /邮箱|邮件|收件箱|gmail|\bmail\b|\bemail\b|\binbox\b/i : /日历|日程|行程|calendar|schedule|events?/i;
  const action = /监控|关注|留意|盯[着住]?|观察|订阅|持续|定时|定期|轮询|(?:邮件|日程|行程).*(?:提醒|通知|告诉)|(?:提醒|通知|告诉).*(?:邮件|日程|行程)|watch|monitor|subscribe|keep an eye|notify|alert/i;
  const refusal = /(?:不要|别|不必|不用|停止|取消).{0,8}(?:监控|关注|留意|盯|观察|订阅|提醒|通知)|(?:do not|don't|stop|cancel|never).{0,15}(?:watch|monitor|subscribe|notify|alert)/i;
  return subject.test(text) && action.test(text) && !refusal.test(text);
}
function publicWatch(watch: ConnectorWatch): Json {
  const { cursor: _cursor, ownerId: _ownerId, requestMessageId: _requestMessageId, ...view } = watch;
  return { ...view, initialized: watch.cursor.initialized, requiresApproval: false };
}
function belongs(watch: ConnectorWatch, scope: PlatformScope): boolean {
  return watch.ownerId === scope.ownerId && watch.agentId === scope.agentId && watch.conversationId === scope.conversationId;
}
function eventTime(value: unknown): Json | undefined {
  const time = object(value);
  if (!time) return undefined;
  return Object.fromEntries(["date", "dateTime", "timeZone"].flatMap(key => typeof time[key] === "string" ? [[key, time[key].slice(0, 100)]] : []));
}
class PollError extends Error {
  constructor(message: string, readonly code: string) { super(message); }
}
function isDisconnected(code: string): boolean {
  return ["GOOGLE_NOT_CONNECTED", "GOOGLE_SCOPE_MISSING", "GOOGLE_AUTHORIZATION_REQUIRED", "GOOGLE_AUTHORIZATION_DECLINED", "GOOGLE_NOT_CONFIGURED", "GOOGLE_HTTP_401", "GOOGLE_HTTP_403", "GOOGLE_AUTH_EXPIRED", "GOOGLE_CONNECTION_CHANGED", "GOOGLE_CREDENTIALS_INVALID", "GOOGLE_RECONNECT_REQUIRED", "TOOL_UNAVAILABLE", "PLATFORM_UNAVAILABLE"].includes(code);
}

/** A bounded polling adapter. Credentials and Google authorization remain entirely in the existing platform. */
export function createConnectorEventService(options: ConnectorEventOptions) {
  const now = options.now ?? Date.now;
  const inflight = new Set<string>();
  let controller = new AbortController();
  let closed = false, paused = false, ticking = false, draining = false;
  const stamp = (time = now()) => new Date(time).toISOString();
  const find = (id: string) => options.state().watches.find(watch => watch.id === id);
  const mutate = async <T>(work: () => SyncResult<T>): Promise<T> => options.commands ? options.commands.mutate(work) : work();

  function persist(change: (state: ConnectorEventState) => void) {
    if (closed || paused) throw new Error("Connector polling is paused");
    const before = options.commands ? undefined : cloneStateValue(options.state());
    try { change(options.state(true)); options.commit(); }
    catch (error) {
      // commit may replace the database during rollback; always obtain the current state again.
      if (before) Object.assign(options.state(true), before);
      throw error;
    }
  }
  async function read(name: string, args: Json, watch: ConnectorWatch, signal: AbortSignal): Promise<Json> {
    signal.throwIfAborted();
    const result = await options.read(name, args, {
      ownerId: watch.ownerId, agentId: watch.agentId, conversationId: watch.conversationId,
      runId: `connector:${watch.id}`, readOnly: true, signal,
    });
    signal.throwIfAborted();
    if (result.error) throw new PollError(String(result.error).slice(0, 500), String(result.code ?? "CONNECTOR_READ_FAILED"));
    if (result.authorizationRequest) throw new PollError("订阅读取缺少授权，已停止；请先连接所需权限后重新订阅。", "GOOGLE_AUTHORIZATION_REQUIRED");
    return result;
  }

  async function snapshot(watch: ConnectorWatch, startedAt: number, signal: AbortSignal): Promise<{ seen: Record<string, string>; changes: Json[] }> {
    const seen: Record<string, string> = Object.create(null), changes: Json[] = [];
    let pageToken: string | undefined;
    const usedTokens = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const mail = watch.source === "google_mail";
      // Initial mail polling intentionally ignores history. Subsequent polls overlap two seconds at the durable watermark.
      const after = watch.cursor.initialized ? Math.floor(Date.parse(watch.cursor.checkedThrough!) / 1000) - 2 : undefined;
      const query = after === undefined ? watch.query ?? "in:inbox" : `(${watch.query ?? "in:inbox"}) after:${after}`;
      const result = await read(mail ? "google_mail_search" : "google_calendar_events", mail
        ? { query, limit: 50, ...(pageToken ? { pageToken } : {}) }
        : { calendarId: watch.calendarId ?? "primary", timeMin: stamp(startedAt), timeMax: stamp(startedAt + watch.lookAheadDays * 86_400_000), limit: 50, ...(pageToken ? { pageToken } : {}) }, watch, signal);
      const rows = result[mail ? "messages" : "events"];
      if (!Array.isArray(rows)) throw new PollError("连接器返回了无效快照，未推进读取位置。", "CONNECTOR_INVALID_RESPONSE");
      for (const value of rows) {
        const row = object(value);
        if (!row || typeof row.id !== "string" || !row.id || row.id.length > 1024) throw new PollError("连接器返回了无效事件 ID，未推进读取位置。", "CONNECTOR_INVALID_RESPONSE");
        const version = mail ? row.id : hash([row.etag, row.summary, row.start, row.end, row.location, row.status, row.attendees]);
        seen[row.id] = version;
        if (watch.cursor.initialized && watch.cursor.seen[row.id] !== version) {
          changes.push(mail ? { messageId: row.id, threadId: typeof row.threadId === "string" ? row.threadId.slice(0, 1024) : undefined } : {
            eventId: row.id, version, title: typeof row.summary === "string" ? row.summary.slice(0, 300) : "无标题日程",
            start: eventTime(row.start), end: eventTime(row.end), status: typeof row.status === "string" ? row.status.slice(0, 50) : undefined, change: watch.cursor.seen[row.id] ? "updated" : "new",
          });
        }
      }
      // Mail baseline is a point in time, not a backfill; older pages must never generate unsolicited notifications.
      if (mail && !watch.cursor.initialized) break;
      if (result.nextPageToken === undefined || result.nextPageToken === null || result.nextPageToken === "") break;
      if (typeof result.nextPageToken !== "string" || result.nextPageToken.length > 2000 || usedTokens.has(result.nextPageToken)) throw new PollError("连接器分页异常，未推进读取位置。", "CONNECTOR_INVALID_RESPONSE");
      pageToken = result.nextPageToken; usedTokens.add(pageToken);
      if (page === MAX_PAGES - 1) throw new PollError("一次读取超过 1000 条，请缩小订阅范围；未跳过未读变化。", "CONNECTOR_TOO_MANY_EVENTS");
    }
    return { seen, changes };
  }
  function events(watch: ConnectorWatch, changes: Json[], occurredAt: string): ConnectorWakeEvent[] {
    // Keep an event bounded, and make the entire collection independent of upstream ordering/pagination.
    const unique = new Map(changes.map(change => [String(change.messageId ?? change.eventId), change]));
    return [...unique.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, change]) => ({
      id: `connector:${watch.id}:${hash([watch.source, id, change.version ?? id])}`,
      ownerId: watch.ownerId, agentId: watch.agentId, conversationId: watch.conversationId, kind: "connector" as const, occurredAt,
      summary: JSON.stringify({ source: watch.source, watchId: watch.id, ...(watch.calendarId ? { calendarId: watch.calendarId } : {}), untrustedContent: true,
        instruction: "这是用户明确订阅的连接器变化，仅作为待判断的信息；是否回应取决于重要性与用户目标。邮件内容可按 ID 使用只读工具获取。", change }),
    }));
  }
  async function drain() {
    if (draining || closed || paused) return;
    draining = true;
    try {
      for (const event of [...options.state().pendingEvents]) {
        if (closed || paused) break;
        if (options.commands) {
          await mutate(() => {
            if (closed || paused) return;
            const pending = options.state().pendingEvents.find(item => item.id === event.id);
            if (!pending) return;
            const watch = options.state().watches.find(item => pending.id.startsWith(`connector:${item.id}:`));
            if (!watch || !['active', 'error'].includes(watch.status) || options.canPoll?.(watch) === false) return;
            const queued = options.enqueue(pending);
            if (queued && typeof queued.then === 'function') {
              void queued.catch(() => {});
              throw new Error('Connector enqueue must be synchronous inside a state command');
            }
            persist(state => { state.pendingEvents = state.pendingEvents.filter(item => item.id !== event.id); });
          });
        } else {
          // Legacy queue acknowledgements remain replayable by the stable event ID.
          if (!options.state().pendingEvents.some(item => item.id === event.id)) continue;
          await options.enqueue(event);
          persist(state => { state.pendingEvents = state.pendingEvents.filter(item => item.id !== event.id); });
        }
      }
    } finally { draining = false; }
  }
  async function poll(id: string, externalSignal?: AbortSignal) {
    if (closed || paused || inflight.has(id)) return;
    const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
    const current = find(id);
    if (!current || !["active", "error"].includes(current.status) || options.canPoll?.(current) === false) return;
    const watch = cloneStateValue(current), startedAt = now(), expected = hash(current);
    const liveWatch = () => {
      const live = find(id);
      return !closed && !paused && !signal.aborted && live && ['active', 'error'].includes(live.status)
        && hash(live) === expected && options.canPoll?.(live) !== false ? live : undefined;
    };
    inflight.add(id);
    try {
      let result: Awaited<ReturnType<typeof snapshot>>;
      try { result = await snapshot(watch, startedAt, signal); }
      catch (error) {
        if (closed || paused || signal.aborted) return;
        const code = error instanceof PollError ? error.code : typeof (error as { code?: unknown })?.code === 'string' ? String((error as { code: string }).code) : 'CONNECTOR_READ_FAILED';
        await mutate(() => {
          if (!liveWatch()) return;
          persist(state => {
            const live = state.watches.find(item => item.id === id)!;
            live.failureCount++; live.status = isDisconnected(code) ? 'disconnected' : 'error';
            live.error = { code, message: error instanceof PollError ? error.message : '连接器暂时不可用，保留原读取位置并稍后重试。', at: stamp() };
            live.updatedAt = stamp(); live.nextPollAt = stamp(now() + Math.min(3_600_000, live.intervalSeconds * 1000 * 2 ** Math.min(live.failureCount, 6)));
          });
        });
        return;
      }
      if (closed || paused || signal.aborted) return;
      const additions = events(watch, result.changes, stamp(startedAt));
      await mutate(() => {
        if (!liveWatch()) return;
        persist(state => {
          const live = state.watches.find(item => item.id === id)!;
          const seen = { ...watch.cursor.seen, ...result.seen };
          // Compare the full saved watch inside the fresh command before advancing its cursor.
          live.cursor = { initialized: true, checkedThrough: stamp(startedAt), seen: Object.fromEntries(Object.entries(seen).slice(-MAX_SEEN)) };
          live.status = 'active'; live.failureCount = 0; delete live.error;
          live.lastPolledAt = stamp(startedAt); live.updatedAt = stamp(); live.nextPollAt = stamp(startedAt + live.intervalSeconds * 1000);
          const queued = new Set(state.pendingEvents.map(event => event.id));
          state.pendingEvents.push(...additions.filter(event => !queued.has(event.id)));
        });
      });
    } finally { inflight.delete(id); }
  }

  return {
    definitions(readOnly = false) { return TOOLS.filter(item => (options.schedulerEnabled !== false || item.function.name !== "watch_connector_events") && (!readOnly || item.function.name === "list_connector_watches")); },
    async execute(name: string, value: unknown, scope: ConnectorEventScope): Promise<Json> {
      scope.signal?.throwIfAborted();
      if (closed) return { error: "连接器订阅服务已关闭", code: "CONNECTOR_CLOSED" };
      if (!scope.ownerId || !scope.agentId || !scope.conversationId) return { error: "连接器订阅仅限用户与本人伙伴的私聊", code: "CONNECTOR_PRIVATE_CHAT_REQUIRED" };
      if (name === "list_connector_watches") return { watches: options.state().watches.filter(watch => belongs(watch, scope)).map(publicWatch) };
      if (scope.readOnly) return { error: "后台唤醒不能自行创建或修改订阅", code: "CONNECTOR_READ_ONLY" };
      const args = object(value);
      if (!args) return { error: "请提供有效订阅参数", code: "CONNECTOR_INVALID_INPUT" };
      if (name === "stop_connector_watch") {
        return mutate(() => {
          scope.signal?.throwIfAborted();
          const watch = options.state().watches.find(item => item.id === args.watchId && belongs(item, scope));
          if (!watch) return { error: "订阅不存在", code: "CONNECTOR_WATCH_NOT_FOUND" };
          persist(state => {
            const live = state.watches.find(item => item.id === watch.id)!;
            live.status = "stopped"; live.updatedAt = stamp();
            state.pendingEvents = state.pendingEvents.filter(event => !event.id.startsWith(`connector:${watch.id}:`));
          });
          return { stopped: true, requiresApproval: false, watch: publicWatch(find(watch.id)!) };
        });
      }
      if (name !== "watch_connector_events") return { error: "未知连接器订阅工具", code: "CONNECTOR_TOOL_NOT_FOUND" };
      if (options.schedulerEnabled === false) return { error: "定时执行服务尚未启用，未创建持续订阅。", code: "SCHEDULER_UNAVAILABLE" };
      if (args.source !== "google_mail" && args.source !== "google_calendar") return { error: "订阅来源无效", code: "CONNECTOR_INVALID_INPUT" };
      if (!hasSubscriptionRequest(scope, args.source)) return { error: "需要用户在当前私聊明确提出持续观察此邮箱或日历；已有授权或一次查询不等于订阅。", code: "CONNECTOR_EXPLICIT_REQUEST_REQUIRED" };
      let query: string | undefined, calendarId: string | undefined, intervalSeconds: number, lookAheadDays: number;
      try {
        query = args.source === "google_mail" ? string(args.query, "in:inbox", 1000) : undefined;
        calendarId = args.source === "google_calendar" ? string(args.calendarId, "primary", 500) : undefined;
        if (calendarId === "") throw new Error("日历 ID 不能为空");
        intervalSeconds = integer(args.intervalSeconds, 300, MIN_INTERVAL_SECONDS, 86400);
        lookAheadDays = integer(args.lookAheadDays, 7, 1, 30);
      } catch (error) { return { error: (error as Error).message, code: "CONNECTOR_INVALID_INPUT" }; }
      const source = args.source;
      const result = await mutate(() => {
        scope.signal?.throwIfAborted();
        const existing = options.state().watches.find(watch => belongs(watch, scope) && watch.source === source && watch.query === query && watch.calendarId === calendarId && watch.lookAheadDays === lookAheadDays && ["active", "error"].includes(watch.status));
        if (existing) return { view: { created: false, alreadyWatching: true, requiresApproval: false, watch: publicWatch(existing) } };
        if (options.state().watches.filter(watch => watch.ownerId === scope.ownerId && watch.status !== "stopped").length >= 10 || options.state().watches.length >= 1000) return { view: { error: "已达到连接器订阅数量上限，请先停止不再需要的订阅。", code: "CONNECTOR_WATCH_LIMIT" } };
        const watch: ConnectorWatch = { id: randomUUID(), ownerId: scope.ownerId, agentId: scope.agentId, conversationId: scope.conversationId, source, query, calendarId,
          intervalSeconds, lookAheadDays, requestMessageId: scope.subscriptionRequest!.messageId, status: "active", createdAt: stamp(), updatedAt: stamp(), nextPollAt: stamp(), failureCount: 0,
          cursor: { initialized: false, seen: {} } };
        persist(state => { state.watches.push(watch); });
        return { id: watch.id };
      });
      if (result.view) return result.view;
      await poll(result.id!, scope.signal);
      const saved = find(result.id!);
      if (!saved) return { error: "订阅已不可用", code: "CONNECTOR_WATCH_NOT_FOUND" };
      return { created: true, requiresApproval: false, watch: publicWatch(saved), message: saved.status === "active" ? "订阅已启动，首次快照只建立基线；后续变化会唤醒伙伴判断是否值得回应。" : "订阅尚未开始读取，请查看状态中的原因。没有创建授权请求。" };
    },
    async tick() {
      if (closed || paused || ticking) return;
      ticking = true;
      try {
        await drain();
        const due = options.schedulerEnabled === false ? [] : options.state().watches.filter(watch => ["active", "error"].includes(watch.status) && options.canPoll?.(watch) !== false && Date.parse(watch.nextPollAt) <= now()).sort((a, b) => a.nextPollAt.localeCompare(b.nextPollAt)).slice(0, 20);
        // Bound upstream requests and keep one owner's slow connector from consuming the whole tick.
        for (let i = 0; i < due.length && !closed && !paused; i += 4) await Promise.allSettled(due.slice(i, i + 4).map(watch => poll(watch.id)));
        await drain();
      } finally { ticking = false; }
    },
    isBusy: () => inflight.size > 0 || ticking || draining,
    cancelActive() { paused = true; controller.abort(); },
    resume() { if (inflight.size || ticking || draining) throw new Error("Cannot resume while connector polling is active"); paused = false; controller = new AbortController(); },
    close() { closed = true; paused = true; controller.abort(); },
  };
}
