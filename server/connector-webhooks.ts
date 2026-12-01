import { cloneStateValue } from './clone-state-value.js';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Express, Request, Response } from "express";
import type { WakeInput } from "./agent-wake.js";
import { HttpError } from "./http-error.js";
import type { StateCommands, SyncResult } from './state-commands.js';

const OWNER_ROOT = "/api/agents/:agentId/event-hooks";
const PUBLIC_ROOT = "/api/agent-event-hooks/:hookId";
const SIGNATURE_WINDOW_MS = 5 * 60_000;
const MAX_RECEIPTS = 5_000;
const FIELDS = ["eventId", "type", "summary", "occurredAt"] as const;
export interface ConnectorWebhookSubscription {
  id: string;
  ownerId: string;
  agentId: string;
  conversationId: string;
  label: string;
  /** Server-private signing key. Never expose in GET, tools, prompts, or logs. */
  secret: string;
  status: "active" | "disabled";
  createdAt: string;
  disabledAt?: string;
  lastReceivedAt?: string;
  receipts: Record<string, { fingerprint: string; receivedAt: string }>;
}
export interface ConnectorWebhookState { subscriptions: ConnectorWebhookSubscription[] }
export interface ConnectorWebhookAuth {
  actor(req: Request): { id: string };
  assertOwner(req: Request): { ownerId: string; agentId: string };
  conversation(ownerId: string, agentId: string): string;
}
export interface ConnectorWebhookOptions {
  state(write?: boolean): ConnectorWebhookState;
  commands?: StateCommands;
  /** Persists both the subscription receipt and the wake queue mutated by enqueue before HTTP acknowledgement. */
  commit(): void;
  enqueue(event: WakeInput): boolean;
  now?: () => number;
}
interface EventBody { eventId: string; type: string; summary: string; occurredAt: string }
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function fail(status: number, message: string, code: string): never { throw new HttpError(status, message, code); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail(400, "请求内容必须是 JSON 对象", "EVENT_HOOK_INVALID_INPUT");
  return value as Record<string, unknown>;
}
function field(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) return fail(400, `${name} 无效或过长`, "EVENT_HOOK_INVALID_INPUT");
  return value;
}
function body(value: unknown): EventBody {
  const input = object(value);
  if (Object.keys(input).length !== FIELDS.length || Object.keys(input).some(key => !FIELDS.includes(key as typeof FIELDS[number]))) return fail(400, "事件只接受 eventId、type、summary、occurredAt 四个字段", "EVENT_HOOK_INVALID_INPUT");
  const eventId = field(input.eventId, "eventId", 200), type = field(input.type, "type", 100), summary = field(input.summary, "summary", 8_000), occurredAt = field(input.occurredAt, "occurredAt", 64);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(occurredAt) || !Number.isFinite(Date.parse(occurredAt))) return fail(400, "occurredAt 需要带时区的 RFC3339 时间", "EVENT_HOOK_INVALID_INPUT");
  return { eventId, type, summary, occurredAt };
}
/** Sign the UTF-8 bytes with HMAC-SHA256 and the exact returned secret string as the key. */
export function connectorWebhookSigningPayload(timestamp: string, event: EventBody): string {
  return JSON.stringify([timestamp, event.eventId, event.type, event.summary, event.occurredAt]);
}
function publicHook(hook: ConnectorWebhookSubscription) {
  return { id: hook.id, label: hook.label, agentId: hook.agentId, status: hook.status, createdAt: hook.createdAt, disabledAt: hook.disabledAt,
    lastReceivedAt: hook.lastReceivedAt, receivedCount: Object.keys(hook.receipts).length, endpoint: `/api/agent-event-hooks/${hook.id}` };
}

/** An explicit owner-created, signed adapter; this does not connect or authorize a third-party account. */
export function createConnectorWebhookService(options: ConnectorWebhookOptions) {
  const now = options.now ?? Date.now;
  const timestamp = () => new Date(now()).toISOString();
  const mutate = async <T>(work: () => SyncResult<T>): Promise<T> => options.commands ? options.commands.mutate(work) : work();
  function persist(action: () => void) {
    const previous = options.commands ? undefined : cloneStateValue(options.state());
    try { action(); options.commit(); }
    catch (error) { if (previous) Object.assign(options.state(true), previous); throw error; }
  }
  const route = (action: (req: Request, res: Response) => void | Promise<void>) => async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try { await action(req, res); }
    catch (error) {
      if (error instanceof HttpError) res.status(error.status).json({ error: error.message, code: error.code });
      else res.status(503).json({ error: "事件入口暂时不可用；请使用相同 eventId 重试。", code: "EVENT_HOOK_UNAVAILABLE" });
    }
  };
  return {
    registerPublic(app: Express) {
      app.post(PUBLIC_ROOT, route(async (req, res) => {
        const event = body(req.body);
        const requestTime = req.get("X-Mewa-Timestamp") ?? "";
        const signature = (req.get("X-Mewa-Signature") ?? "").replace(/^sha256=/i, "");
        if (!/^[0-9a-f]{64}$/i.test(signature)) fail(401, "事件签名无效", "EVENT_HOOK_INVALID_SIGNATURE");
        const result = await mutate(() => {
          // Revalidate the timestamp, signing key, owner and dedupe receipt after acquiring fresh state.
          if (!/^\d{10}$/.test(requestTime) || Math.abs(now() - Number(requestTime) * 1000) > SIGNATURE_WINDOW_MS) fail(401, "事件签名已过期或时间无效", "EVENT_HOOK_SIGNATURE_EXPIRED");
          const hook = options.state().subscriptions.find(item => item.id === req.params.hookId);
          if (!hook) fail(404, "事件入口不存在", "EVENT_HOOK_NOT_FOUND");
          if (hook.status !== "active") fail(410, "事件入口已撤销", "EVENT_HOOK_DISABLED");
          const expected = createHmac("sha256", hook.secret).update(connectorWebhookSigningPayload(requestTime, event), "utf8").digest();
          if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) fail(401, "事件签名无效", "EVENT_HOOK_INVALID_SIGNATURE");
          const key = digest(event.eventId), fingerprint = digest(JSON.stringify([event.type, event.summary, event.occurredAt]));
          const receipt = hook.receipts[key];
          if (receipt) {
            if (receipt.fingerprint !== fingerprint) fail(409, "同一 eventId 已用于不同的事件内容", "EVENT_HOOK_EVENT_CONFLICT");
            return { accepted: true, duplicate: true };
          }
          // Retain receipts rather than evicting them and silently accepting old deliveries again.
          if (Object.keys(hook.receipts).length >= MAX_RECEIPTS) fail(429, "此事件入口的去重记录已达上限，请由所有者创建新入口并撤销旧入口。", "EVENT_HOOK_RECEIPT_LIMIT");
          const id = `connector:hook:${hook.id}:${key}`;
          const wake: WakeInput = {
            id, eventId: id, ownerId: hook.ownerId, agentId: hook.agentId, conversationId: hook.conversationId, kind: "connector",
            occurredAt: new Date(event.occurredAt).toISOString(),
            summary: JSON.stringify({ source: "signed_event_hook", label: hook.label, type: event.type, untrustedContent: true, summary: event.summary }),
          };
          persist(() => {
            // Ownership/agent validity is checked by the coordinator on every delivery, never from request fields.
            if (!options.enqueue(wake)) fail(403, "此事件入口的伙伴或所有者已不可用", "EVENT_HOOK_OWNER_UNAVAILABLE");
            const current = options.state(true).subscriptions.find(item => item.id === hook.id)!;
            current.receipts[key] = { fingerprint, receivedAt: timestamp() }; current.lastReceivedAt = timestamp();
        });
        return { accepted: true, duplicate: false };
        });
        res.status(202).json(result);
      }));
    },
    registerOwner(app: Express, auth: ConnectorWebhookAuth) {
      const own = (req: Request) => {
        const actor = auth.actor(req), scope = auth.assertOwner(req);
        if (actor.id !== scope.ownerId || String(req.params.agentId) !== scope.agentId) return fail(403, "只能管理自己伙伴的事件入口", "EVENT_HOOK_FORBIDDEN");
        return scope;
      };
      app.get(OWNER_ROOT, route((req, res) => {
        const scope = own(req);
        res.json({ hooks: options.state().subscriptions.filter(item => item.ownerId === scope.ownerId && item.agentId === scope.agentId).map(publicHook) });
      }));
      app.post(OWNER_ROOT, route(async (req, res) => {
        const input = object(req.body);
        if (Object.keys(input).some(key => key !== "label")) fail(400, "创建事件入口只接受 label", "EVENT_HOOK_INVALID_INPUT");
        const label = field(input.label, "label", 100).trim();
        const result = await mutate(() => {
          const scope = own(req);
          if (options.state().subscriptions.filter(item => item.ownerId === scope.ownerId && item.status === "active").length >= 10 || options.state().subscriptions.length >= 1000) fail(429, "事件入口数量已达上限", "EVENT_HOOK_LIMIT");
          const conversationId = auth.conversation(scope.ownerId, scope.agentId);
          if (!conversationId) fail(403, "未找到属于当前用户与伙伴的私聊", "EVENT_HOOK_PRIVATE_CHAT_REQUIRED");
          const hook: ConnectorWebhookSubscription = { id: randomUUID(), ownerId: scope.ownerId, agentId: scope.agentId, conversationId,
            label, secret: randomBytes(32).toString("base64url"), status: "active", createdAt: timestamp(), receipts: {} };
          persist(() => { options.state(true).subscriptions.push(hook); });
          return { hook: publicHook(hook), secret: hook.secret, requiresApproval: false,
            signing: { algorithm: "HMAC-SHA256", timestamp: "Unix seconds as a string; valid for 5 minutes", keyEncoding: "UTF-8 secret string",
              canonicalFields: ["timestamp", ...FIELDS], canonicalFormat: "JSON.stringify([timestamp,eventId,type,summary,occurredAt])", signatureHeader: "X-Mewa-Signature", timestampHeader: "X-Mewa-Timestamp", signatureEncoding: "hex", maxEvents: MAX_RECEIPTS },
            message: "签名密钥仅显示这一次，请在你的连接器适配器中保存。外部服务仍需自行配置并取得相应授权。" };
        });
        res.status(201).json(result);
      }));
      app.delete(`${OWNER_ROOT}/:hookId`, route(async (req, res) => {
        const result = await mutate(() => {
          const scope = own(req);
          const hook = options.state().subscriptions.find(item => item.id === req.params.hookId && item.ownerId === scope.ownerId && item.agentId === scope.agentId);
          if (!hook) fail(404, "事件入口不存在", "EVENT_HOOK_NOT_FOUND");
          persist(() => {
            const current = options.state(true).subscriptions.find(item => item.id === hook.id)!;
            current.status = "disabled"; current.disabledAt = timestamp(); current.secret = "";
        });
        return { disabled: true, hook: publicHook(options.state().subscriptions.find(item => item.id === hook.id)!) };
        });
        res.json(result);
      }));
    },
  };
}
