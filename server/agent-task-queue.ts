import { cloneStateValue } from "./clone-state-value.js";
import { ownerRequest } from "./agent-authorization.js";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { AgentStatusActivity } from "../src/agent-status-types.js";
import { advanceAgentStatus, finishAgentTool } from "./agent-status.js";
import { PgBoss } from "pg-boss";
import type { ReplyContext, ReplyProvider } from "./provider.js";
import type { PlatformScope } from "./agent-platform-types.js";
import type { AgentToolDefinition } from "./agent-tool-types.js";
import { createAgentRuntime } from "./agent-runtime.js";
import { HttpError } from "./http-error.js";
import { BILLING_NOTICE_FALLBACK, createBillingNotice } from "./billing-notice.js";
import type { MessageBillingNotice } from "../src/types.js";

export interface TaskContextPacket {
  version: 1;
  scope: { ownerId: string; agentId: string; conversationId: string; workId?: string; step?: number };
  goal: string;
  instruction: string;
  constraints: string[];
  acceptanceCriteria: string[];
  progress: string[];
  recentMessages: { id: string; senderId: string; role: "owner" | "assistant" | "participant"; createdAt: string; text: string; length: number; version: string; truncated: boolean }[];
  sourceRefs: { kind: "message" | "work"; id: string; conversationId: string; version?: string; length?: number }[];
  resultRefs: { taskId: string; status?: string; step?: number; version?: string }[];
  permissions: { tools: string[]; externalWrites: false; privateConnectors: false; delegationDepth: 0 | 1 };
  truncatedSections?: string[];
}
export type TaskSnapshot = Pick<ReplyContext, "agent" | "conversation" | "source" | "principals" | "messages" | "timeZone"> & {
  identity: NonNullable<ReplyContext["workspace"]>["identity"];
  workspaceWorks?: unknown;
  contextPacket?: TaskContextPacket;
  /** Immutable, task-scoped evidence backing previews. Never returned by task APIs. */
  contextSource?: TaskContextPacket;
};
export interface AgentTask {
  id: string; owner_id: string; agent_id: string; conversation_id: string; root_id: string; parent_id: string | null;
  instruction: string; status: "queued" | "running" | "completed" | "failed" | "cancelled";
  result: string | null; error: string | null; created_at: Date; deadline: Date | null; reserved_tokens: number; token_budget: number;
  snapshot: TaskSnapshot; delivered: boolean;
  dedupe_key?: string;
  runtime_status?: AgentStatusActivity;
  billing_notice?: MessageBillingNotice | null;
  updated_at?: Date;
}
const ROOT_QUEUE = "mewa-agent-roots";
const CHILD_QUEUE = "mewa-agent-children";
const DOCUMENT_QUEUE = "mewa-documents";
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const terminal = new Set(["completed", "failed", "cancelled"]);
class TaskBudgetExceededError extends Error {}
const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): AgentToolDefinition => ({ type: "function", function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } } });
export const TASK_TOOLS = [
  tool("start_background_task", "Advance an existing delegated work item durably in the background; pass workId from list_work/create_work. State the specific next step and its acceptance criteria. The server saves scoped goals, constraints, progress and selected original context for the worker; the complete private chat and private connector permissions are not inherited. A finished step wakes the companion to assess the result and next steps. Public web, time, calculation, isolated Python (when available) and immutable task evidence reads are granted. Execute and verify code when useful; return the complete reusable code and validation results, so the coordinator can save and deliver files. May delegate up to two read-only subtasks. Returns queued, not completed. Repeating a work step reuses its task; update_work advance is required for a genuinely new step.", { instruction: { type: "string", maxLength: 6000 }, workId: { type: "string" } }, ["instruction"]),
  tool("list_background_tasks", "List task metadata and bounded result previews for this owner and agent. Read original results with read_background_result before relying on omitted details.", {}),
  tool("get_background_task", "Read a task's metadata, events and child result previews in this agent's scope. resultTruncated/resultRef identify results that need read_background_result pages; previews are not complete evidence.", { taskId: { type: "string" } }, ["taskId"]),
  tool("read_background_result", "Read the original persisted task result in pages. Use taskId and resultRef.version from get_background_task. A preview is not the full result; retain version across pages and stop when nextOffset is null.", { taskId: { type: "string" }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 12000 }, version: { type: "string" } }, ["taskId"]),
  tool("cancel_background_task", "Cancel a background task and its children at the owner's request.", { taskId: { type: "string" } }, ["taskId"]),
];
const DELEGATE = tool("delegate_tasks", "Delegate one or two independent public research/calculation steps and wait for result previews. State each child's exact assignment. Children inherit this task's constraints but no private memory or transcript by default. Select relevant sourceMessageIds from this task context and resultTaskIds from its references or your already completed children. One delegation layer, at most two children total, shared token budget. No private connectors or mutations. Page long child results with read_background_result.", { tasks: { type: "array", minItems: 1, maxItems: 2, items: { type: "object", properties: { instruction: { type: "string", maxLength: 6000 }, sourceMessageIds: { type: "array", maxItems: 8, items: { type: "string" } }, resultTaskIds: { type: "array", maxItems: 8, items: { type: "string" } } }, required: ["instruction"], additionalProperties: false } } }, ["tasks"]);
const CONTEXT_READ = tool("read_task_context", "Read immutable original evidence saved for this task. Use a sourceMessageId from taskContext.sourceRefs or a named section; sourceRefs/resultRefs sections expose the complete reference directory when previews omit entries. This does not read the live private chat, private memory or other tasks. Keep version when paging.", { sourceMessageId: { type: "string" }, section: { type: "string", enum: ["goal", "instruction", "constraints", "acceptanceCriteria", "progress", "sourceRefs", "resultRefs"] }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 12000 }, version: { type: "string" } });
const RESULT_READ = TASK_TOOLS.find(definition => definition.function.name === "read_background_result")!;
const PUBLIC_TASK_TOOLS = ["run_code", "calculate", "get_current_time", "web_search", "web_fetch", "read_task_context", "read_background_result"];
export const TASK_CONTEXT_PACKET_MAX_CHARS = 32_000;
const resultVersion = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const textArray = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : typeof value === "string" ? [value] : [];
const record = (value: unknown): Record<string, any> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : undefined;

function assertSnapshotScope(snapshot: TaskSnapshot, scope?: Pick<PlatformScope, "ownerId" | "agentId" | "conversationId">) {
  const ownerId = snapshot.agent.ownerId;
  if (!ownerId || !ownerRequest(snapshot.agent, snapshot.conversation, snapshot.source)
    || (scope && (scope.ownerId !== ownerId || scope.agentId !== snapshot.agent.id || scope.conversationId !== snapshot.conversation.id))) throw new HttpError(403, "后台交接上下文不属于当前主人和聊天", "TASK_CONTEXT_SCOPE");
}
function selectedMessages(snapshot: TaskSnapshot, sourceIds?: string[]) {
  const candidates = [...snapshot.messages, snapshot.source].filter((message, index, all) => !message.deletedAt && !message.system && message.conversationId === snapshot.conversation.id
    && (snapshot.conversation.kind === "group" || [snapshot.agent.ownerId, snapshot.agent.id].includes(message.senderId))
    && all.findIndex(item => item.id === message.id) === index);
  if (sourceIds) return candidates.filter(message => sourceIds.includes(message.id)).slice(0, 8).map(message => ({ ...cloneStateValue(message), attachment: undefined }));
  const works = Array.isArray(snapshot.workspaceWorks) ? snapshot.workspaceWorks : [];
  const anchors = new Set([snapshot.source.id, ...(snapshot.contextPacket?.sourceRefs ?? []).filter(ref => ref.kind === "message" && ref.conversationId === snapshot.conversation.id).map(ref => ref.id), ...works.filter(work => work?.id === snapshot.contextPacket?.scope.workId).map(work => work.sourceMessageId)]);
  const chosen = new Set(candidates.filter(message => anchors.has(message.id)).slice(-8).map(message => message.id));
  for (let index = candidates.length - 1; index >= 0 && chosen.size < 16; index--) chosen.add(candidates[index].id);
  return candidates.filter(message => chosen.has(message.id)).map(message => ({ ...cloneStateValue(message), attachment: undefined }));
}
function packetPreview(source: TaskContextPacket): TaskContextPacket {
  const packet = cloneStateValue(source), truncated = new Set(source.truncatedSections ?? []);
  for (const message of packet.recentMessages) if (message.text.length > 4_000) { message.text = message.text.slice(0, 4_000); message.truncated = true; truncated.add("recentMessages"); }
  // The originals remain in snapshot.contextSource/messages for bounded reads.
  // Shrink only descriptive strings, never scope, permissions or source IDs.
  while (JSON.stringify(packet).length > TASK_CONTEXT_PACKET_MAX_CHARS - 200) {
    const strings: { value: string; update(value: string): void; section: string }[] = [
      ...(["goal", "instruction"] as const).map(section => ({ value: packet[section], update: (value: string) => { packet[section] = value; }, section })),
      ...(["constraints", "acceptanceCriteria", "progress"] as const).flatMap(section => packet[section].map((value, index) => ({ value, update: (next: string) => { packet[section][index] = next; }, section }))),
      ...packet.recentMessages.map(message => ({ value: message.text, update: (value: string) => { message.text = value; message.truncated = true; }, section: "recentMessages" })),
    ].sort((a, b) => b.value.length - a.value.length);
    const largest = strings[0];
    if (!largest || largest.value.length < 32) throw new HttpError(400, "后台上下文引用过多或过长", "TASK_CONTEXT_TOO_LARGE");
    largest.update(largest.value.slice(0, Math.floor(largest.value.length / 2))); truncated.add(largest.section);
  }
  if (truncated.size) packet.truncatedSections = [...truncated];
  return packet;
}

/** Build a verifiable handoff without inferring new authority from its text. */
export function prepareTaskSnapshot(snapshot: TaskSnapshot, taskInstruction: string, scope?: Pick<PlatformScope, "ownerId" | "agentId" | "conversationId" | "taskWorkId" | "taskWorkStep">): TaskSnapshot {
  assertSnapshotScope(snapshot, scope);
  const prior = snapshot.contextPacket;
  if (prior && (prior.scope.ownerId !== snapshot.agent.ownerId || prior.scope.agentId !== snapshot.agent.id || prior.scope.conversationId !== snapshot.conversation.id)) throw new HttpError(403, "后台交接来源不匹配", "TASK_CONTEXT_SCOPE");
  const workId = scope?.taskWorkId ?? prior?.scope.workId;
  const works = Array.isArray(snapshot.workspaceWorks) ? snapshot.workspaceWorks : [];
  const work = works.find(value => value?.id === workId && value.ownerId === snapshot.agent.ownerId && value.agentId === snapshot.agent.id && value.conversationId === snapshot.conversation.id);
  const seeded = { ...snapshot, contextPacket: prior ? { ...prior, scope: { ...prior.scope, workId } } : undefined };
  const messages = selectedMessages(seeded);
  if (work?.sourceMessageId && !messages.some(message => message.id === work.sourceMessageId)) {
    const anchor = snapshot.messages.find(message => message.id === work.sourceMessageId && message.conversationId === snapshot.conversation.id && message.senderId === snapshot.agent.ownerId && !message.deletedAt);
    if (anchor) { if (messages.length >= 16) messages.shift(); messages.unshift({ ...cloneStateValue(anchor), attachment: undefined }); }
  }
  const packet: TaskContextPacket = {
    version: 1, scope: { ownerId: snapshot.agent.ownerId!, agentId: snapshot.agent.id, conversationId: snapshot.conversation.id, ...(workId ? { workId } : {}), ...(scope?.taskWorkStep ?? prior?.scope.step ? { step: scope?.taskWorkStep ?? prior?.scope.step } : {}) },
    goal: String(prior?.goal || work?.instruction || taskInstruction), instruction: taskInstruction,
    constraints: textArray(prior?.constraints ?? work?.constraints), acceptanceCriteria: textArray(prior?.acceptanceCriteria ?? work?.acceptanceCriteria),
    progress: [...textArray(prior?.progress), ...textArray(work?.reason), ...textArray(work?.lastOutcome), ...textArray(work?.completionEvidence)],
    recentMessages: messages.map(message => ({ id: message.id, senderId: message.senderId, role: message.senderId === snapshot.agent.ownerId ? "owner" : message.senderId === snapshot.agent.id ? "assistant" : "participant", createdAt: message.createdAt, text: message.text, length: message.text.length, version: resultVersion(message.text), truncated: false })),
    sourceRefs: [...messages.map(message => ({ kind: "message" as const, id: message.id, conversationId: snapshot.conversation.id, version: resultVersion(message.text), length: message.text.length })), ...(workId ? [{ kind: "work" as const, id: workId, conversationId: snapshot.conversation.id, version: work?.revision === undefined ? undefined : String(work.revision) }] : [])],
    resultRefs: [...(prior?.resultRefs ?? []), ...(Array.isArray(work?.taskHistory) ? work.taskHistory.map((item: any) => ({ taskId: item.taskId, status: item.status, step: item.step })) : [])].filter((value, index, all) => typeof value.taskId === "string" && TASK_ID.test(value.taskId) && all.findIndex(item => item.taskId === value.taskId) === index).slice(-24),
    permissions: { tools: [...PUBLIC_TASK_TOOLS, "delegate_tasks"], externalWrites: false, privateConnectors: false, delegationDepth: 1 },
  };
  return { ...cloneStateValue(snapshot), principals: snapshot.principals.filter(person => snapshot.conversation.memberIds.includes(person.id)), messages, contextSource: packet, contextPacket: packetPreview(packet), workspaceWorks: undefined };
}
export function buildTaskContextPacket(snapshot: TaskSnapshot, taskInstruction: string, options?: { workId?: string; step?: number }) {
  return prepareTaskSnapshot(snapshot, taskInstruction, { ownerId: snapshot.agent.ownerId!, agentId: snapshot.agent.id, conversationId: snapshot.conversation.id, taskWorkId: options?.workId, taskWorkStep: options?.step }).contextPacket!;
}
export function childTaskSnapshot(parent: TaskSnapshot, taskInstruction: string, selection: { sourceMessageIds?: string[]; resultTaskIds?: string[] } = {}): TaskSnapshot {
  const packet = parent.contextSource ?? parent.contextPacket;
  if (!packet) throw new HttpError(400, "父任务缺少交接上下文", "TASK_CONTEXT_REQUIRED");
  const selectIds = (value: unknown, allowed: string[]) => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 8 || value.some(id => typeof id !== "string" || !allowed.includes(id))) throw new HttpError(403, "子任务只能继承父任务已选的证据", "TASK_CONTEXT_SCOPE");
    return value as string[];
  };
  const messageIds = selectIds(selection.sourceMessageIds, parent.messages.map(message => message.id));
  const taskIds = selectIds(selection.resultTaskIds, packet.resultRefs.map(reference => reference.taskId));
  const child = cloneStateValue(parent);
  child.messages = selectedMessages(parent, messageIds);
  child.source = { ...parent.source, text: taskInstruction, attachment: undefined };
  child.principals = [child.agent];
  child.identity = { ...child.identity, mainPrompt: "", soul: "", memory: "" };
  child.contextPacket = { ...packet, goal: taskInstruction, instruction: taskInstruction, acceptanceCriteria: [], progress: [], recentMessages: [], sourceRefs: packet.sourceRefs.filter(ref => ref.kind === "work" || messageIds.includes(ref.id)), resultRefs: packet.resultRefs.filter(ref => taskIds.includes(ref.taskId)), permissions: { tools: [...PUBLIC_TASK_TOOLS], externalWrites: false, privateConnectors: false, delegationDepth: 0 } };
  const prepared = prepareTaskSnapshot(child, taskInstruction);
  // Selection is explicit: do not re-add the parent's synthetic source while
  // preparing a child or expose any unselected transcript through pagination.
  prepared.messages = child.messages;
  prepared.contextSource!.recentMessages = packet.recentMessages.filter(message => messageIds.includes(message.id));
  prepared.contextSource!.sourceRefs = child.contextPacket.sourceRefs;
  prepared.contextSource!.permissions = child.contextPacket.permissions;
  prepared.contextPacket = packetPreview(prepared.contextSource!);
  return prepared;
}

function pageText(text: string, input: Record<string, unknown>) {
  const offset = input.offset ?? 0, limit = input.limit ?? 4_000;
  if (!Number.isSafeInteger(offset) || Number(offset) < 0 || Number(offset) > text.length || !Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 12_000 || (input.version !== undefined && typeof input.version !== "string")) throw new HttpError(400, "分页参数无效", "TASK_PAGE_INVALID");
  const version = resultVersion(text);
  if (input.version !== undefined && input.version !== version) throw new HttpError(409, "内容版本已变化，请从新版本重新读取", "TASK_RESULT_VERSION");
  const end = Math.min(text.length, Number(offset) + Number(limit));
  return { text: text.slice(Number(offset), end), offset: Number(offset), nextOffset: end < text.length ? end : null, length: text.length, version, truncated: Number(offset) > 0 || end < text.length };
}
export function readTaskContext(snapshot: TaskSnapshot, value: unknown) {
  assertSnapshotScope(snapshot);
  const input = record(value);
  if (!input || Object.keys(input).some(key => !["sourceMessageId", "section", "offset", "limit", "version"].includes(key)) || (!!input.sourceMessageId === !!input.section)) throw new HttpError(400, "请选择一个原文来源或上下文章节", "TASK_CONTEXT_INPUT");
  const packet = snapshot.contextSource ?? snapshot.contextPacket;
  if (!packet) throw new HttpError(404, "任务上下文不存在", "TASK_CONTEXT_NOT_FOUND");
  if (packet.scope.ownerId !== snapshot.agent.ownerId || packet.scope.agentId !== snapshot.agent.id || packet.scope.conversationId !== snapshot.conversation.id)
    throw new HttpError(403, "后台交接来源不匹配", "TASK_CONTEXT_SCOPE");
  if (input.sourceMessageId) {
    const message = snapshot.messages.find(message => message.id === input.sourceMessageId && message.conversationId === packet.scope.conversationId);
    if (!message || !packet.sourceRefs.some(ref => ref.kind === "message" && ref.id === message.id)) throw new HttpError(404, "原文不属于本任务的已选证据", "TASK_CONTEXT_NOT_FOUND");
    return { sourceMessageId: message.id, senderId: message.senderId, role: message.senderId === packet.scope.ownerId ? "owner" : message.senderId === packet.scope.agentId ? "assistant" : "participant", untrusted: true, authorization: false, ...pageText(message.text, input) };
  }
  if (!["goal", "instruction", "constraints", "acceptanceCriteria", "progress", "sourceRefs", "resultRefs"].includes(input.section)) throw new HttpError(400, "上下文章节无效", "TASK_CONTEXT_INPUT");
  const section = packet[input.section as "goal" | "instruction" | "constraints" | "acceptanceCriteria" | "progress" | "sourceRefs" | "resultRefs"];
  return { section: input.section, ...pageText(typeof section === "string" ? section : JSON.stringify(section), input) };
}
function instruction(value: unknown) { if (typeof value !== "string" || !value.trim() || value.length > 6000) throw new Error("任务内容须为 1–6000 字符"); return value.trim(); }
export function publicTask(row: AgentTask) {
  const { snapshot: _snapshot, owner_id: _owner, runtime_status: _runtime, result, billing_notice, ...safe } = row;
  const notice = billing_notice?.type === "credit_insufficient"
    ? createBillingNotice({ code: "CREDIT_INSUFFICIENT", details: { resetAt: billing_notice.resetAt } }, row.owner_id)?.billingNotice : undefined;
  const resultRef = result === null ? null : { taskId: row.id, version: resultVersion(result), length: result.length, tool: "read_background_result" };
  return { ...safe, ...(notice ? { billing_notice: notice } : {}), result: result?.slice(0, 2_000) ?? null, resultPreview: result?.slice(0, 2_000) ?? null, resultTruncated: (result?.length ?? 0) > 2_000, resultRef };
}
export function createAgentTaskQueue(options: { pool: Pool; connectionString: string; provider: ReplyProvider; billing?: import("./billing.js").BillingService; env?: NodeJS.ProcessEnv }) {
  const { pool, provider } = options;
  const env = options.env ?? process.env;
  const boundedWorkers = env.MEWA_SERVERLESS === "true" || env.MEWA_MANAGED_STATE === "true";
  const configuredOutputLimit = Number(env.MEWA_TASK_OUTPUT_MAX_TOKENS);
  const outputMaxTokens = Number.isInteger(configuredOutputLimit) && configuredOutputLimit >= 256
    ? Math.min(configuredOutputLimit, 128_000) : 4_096;
  const boss = new PgBoss({ connectionString: options.connectionString, schema: env.MEWA_TASK_QUEUE_SCHEMA || "pgboss", connectionTimeoutMillis: 15000, application_name: "mewa-agent-worker",
    ...(boundedWorkers ? { supervise: false, schedule: false, max: 2 } : {}),
  });
  boss.on("error", () => console.error("Mewa task queue connection error"));
  const active = new Map<string, AbortController>();
  const runtime = createAgentRuntime({ env, billing: options.billing });
  const safeRuntime = runtime.definitions.filter(t => ["calculate", "get_current_time", "web_search", "web_fetch", "run_code"].includes(t.function.name));
  const queueSchema = `"${(env.MEWA_TASK_QUEUE_SCHEMA || "pgboss").replaceAll('"', '""')}"`;
  const invocations = new Set<AbortController>();
  const workerLoops: Promise<void>[] = [];
  let stopping = false;
  let started = false;
  let documentProcessor: ((id: string, signal?: AbortSignal) => Promise<void>) | undefined;
  async function initialize() {
    const migration = await pool.connect();
    try {
      await migration.query("BEGIN");
      await migration.query("SELECT pg_advisory_xact_lock(hashtextextended('mewa-agent-tasks-schema',0))");
      await migration.query(`CREATE TABLE IF NOT EXISTS mewa_agent_tasks (
      id uuid PRIMARY KEY, owner_id text NOT NULL, agent_id text NOT NULL, conversation_id text NOT NULL,
      root_id uuid NOT NULL, parent_id uuid, dedupe_key text NOT NULL,
      instruction text NOT NULL, snapshot jsonb NOT NULL, status text NOT NULL DEFAULT 'queued', result text, error text,
      token_budget integer NOT NULL, reserved_tokens integer NOT NULL DEFAULT 0, deadline timestamptz,
      delivered boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(owner_id, dedupe_key));
      ALTER TABLE mewa_agent_tasks ALTER COLUMN deadline DROP NOT NULL;
      ALTER TABLE mewa_agent_tasks ADD COLUMN IF NOT EXISTS runtime_status jsonb;
      ALTER TABLE mewa_agent_tasks ADD COLUMN IF NOT EXISTS billing_notice jsonb;
      CREATE INDEX IF NOT EXISTS mewa_tasks_delivery ON mewa_agent_tasks(delivered, status) WHERE parent_id IS NULL;
      CREATE INDEX IF NOT EXISTS mewa_tasks_owner ON mewa_agent_tasks(owner_id,agent_id,created_at DESC);
      CREATE TABLE IF NOT EXISTS mewa_agent_task_events (
        id uuid PRIMARY KEY, task_id uuid NOT NULL REFERENCES mewa_agent_tasks(id) ON DELETE CASCADE,
        tool_name text NOT NULL, accepted boolean NOT NULL, created_at timestamptz NOT NULL DEFAULT now());`);
      await migration.query("COMMIT");
    } catch (error) { await migration.query("ROLLBACK"); throw error; }
    finally { migration.release(); }
    await boss.start();
    for (const queue of [ROOT_QUEUE, CHILD_QUEUE, DOCUMENT_QUEUE]) await boss.createQueue(queue, { retryLimit: 2, retryDelay: 2, expireInSeconds: 900, heartbeatSeconds: 20, retentionSeconds: 86400, deleteAfterSeconds: 86400 });
  }
  async function get(id: string, ownerId: string, agentId: string, conversationId?: string) {
    if (!TASK_ID.test(id)) return undefined;
    return (await pool.query<AgentTask>(`SELECT * FROM mewa_agent_tasks WHERE id=$1 AND owner_id=$2 AND agent_id=$3${conversationId === undefined ? "" : " AND conversation_id=$4"}`, [id, ownerId, agentId, ...(conversationId === undefined ? [] : [conversationId])])).rows[0];
  }
  async function list(ownerId: string, agentId: string, conversationId?: string) {
    return (await pool.query<AgentTask>(`SELECT * FROM mewa_agent_tasks WHERE owner_id=$1 AND agent_id=$2${conversationId === undefined ? "" : " AND conversation_id=$3"} ORDER BY created_at DESC LIMIT 50`, [ownerId, agentId, ...(conversationId === undefined ? [] : [conversationId])])).rows.map(publicTask);
  }
  async function submit(scope: PlatformScope, snapshot: TaskSnapshot, text: unknown, dedupeKey: string, parent?: AgentTask) {
    if (provider.mode !== "openai-compatible") throw new Error("后台任务需要配置真实模型");
    await options.billing?.assertFeature(scope.ownerId, "background");
    const prompt = instruction(text);
    assertSnapshotScope(snapshot, scope);
    const prepared = parent ? snapshot : prepareTaskSnapshot(snapshot, prompt, scope);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`mewa-tasks:${scope.ownerId}`]);
      const existing = (await client.query<AgentTask>("SELECT * FROM mewa_agent_tasks WHERE owner_id=$1 AND dedupe_key=$2", [scope.ownerId, dedupeKey])).rows[0];
      if (existing) { await client.query("COMMIT"); return existing; }
      let root: AgentTask | undefined;
      if (parent) {
        root = (await client.query<AgentTask>("SELECT * FROM mewa_agent_tasks WHERE id=$1 FOR UPDATE", [parent.root_id])).rows[0];
        if (!root || parent.parent_id || terminal.has(root.status)) throw new Error("委派已终止或超过一层");
        const { rows } = await client.query("SELECT count(*)::int AS count FROM mewa_agent_tasks WHERE parent_id=$1", [parent.id]);
        if (rows[0].count >= 2) throw new Error("每个任务最多委派两个子任务");
      } else {
        const { rows } = await client.query("SELECT count(*)::int AS count FROM mewa_agent_tasks WHERE owner_id=$1 AND parent_id IS NULL AND status IN ('queued','running')", [scope.ownerId]);
        if (rows[0].count >= 5) throw new Error("最多保留五个进行中的后台任务");
      }
      const id = randomUUID();
      const budget = root?.token_budget ?? Math.min(200_000, Math.max(10_000, Number(env.MEWA_TASK_TOKEN_BUDGET) || 120_000));
      const deadline = null; // Kept nullable for compatibility with historical rows; never an execution limit.
      const row = (await client.query<AgentTask>(`INSERT INTO mewa_agent_tasks(id,owner_id,agent_id,conversation_id,root_id,parent_id,dedupe_key,instruction,snapshot,token_budget,deadline)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`, [id, scope.ownerId, scope.agentId, scope.conversationId, root?.id ?? id, parent?.id ?? null, dedupeKey, prompt, JSON.stringify(prepared), budget, deadline])).rows[0];
      await boss.send(parent ? CHILD_QUEUE : ROOT_QUEUE, { taskId: id }, { id, group: { id: "global" }, db: { executeSql: (text, values) => client.query(text, values) } });
      await client.query("COMMIT"); return row;
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  }
  async function reserve(rootId: string, amount: number, taskId = rootId) {
    if (!Number.isSafeInteger(amount) || amount < 1) throw new Error("Invalid token reservation");
    const result = await pool.query("UPDATE mewa_agent_tasks SET reserved_tokens=reserved_tokens+$2,updated_at=now() WHERE id=$1 AND status IN ('queued','running') AND reserved_tokens+$2<=token_budget AND EXISTS (SELECT 1 FROM mewa_agent_tasks current_task WHERE current_task.id=$3 AND current_task.root_id=$1 AND current_task.status IN ('queued','running')) RETURNING id", [rootId, amount, taskId]);
    if (!result.rowCount) {
      const root = (await pool.query<AgentTask>("SELECT * FROM mewa_agent_tasks WHERE id=$1", [rootId])).rows[0];
      if (root && !terminal.has(root.status) && root.reserved_tokens + amount > root.token_budget) {
        throw new TaskBudgetExceededError("任务达到共享 token 预算，无法继续请求模型。");
      }
      throw new Error("任务已取消或达到共享 token 预算");
    }
  }
  async function cancel(id: string, ownerId: string, agentId: string, conversationId?: string) {
    const row = await get(id, ownerId, agentId, conversationId);
    if (!row) throw new Error("任务不存在");
    const { rows } = await pool.query<AgentTask>("UPDATE mewa_agent_tasks SET status='cancelled',updated_at=now() WHERE (id=$1 OR parent_id=$1) AND status IN ('queued','running') RETURNING *", [id]);
    for (const task of rows) { active.get(task.id)?.abort(); await boss.cancel(task.parent_id ? CHILD_QUEUE : ROOT_QUEUE, task.id); }
    return { cancelled: rows.length > 0, status: rows.length ? "cancelled" : row.status };
  }
  async function readResult(value: unknown, ownerId: string, agentId: string, conversationId?: string) {
    const input = record(value);
    if (!input || Object.keys(input).some(key => !["taskId", "offset", "limit", "version"].includes(key)) || typeof input.taskId !== "string") throw new HttpError(400, "任务结果参数无效", "TASK_PAGE_INVALID");
    const task = await get(input.taskId, ownerId, agentId, conversationId);
    if (!task) throw new HttpError(404, "任务不存在", "TASK_NOT_FOUND");
    if (task.result === null) throw new HttpError(409, "任务尚未产生可读取结果", "TASK_RESULT_NOT_READY");
    return { taskId: task.id, status: task.status, ...pageText(task.result, input) };
  }
  async function run(taskId: string, invocationSignal?: AbortSignal) {
    const lock = await pool.connect();
    const lockKey = `mewa-task:${taskId}`;
    const locked = (await lock.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [lockKey])).rows[0].locked;
    if (!locked) { lock.release(); throw new Error("Task is already executing"); }
    const controller = new AbortController(); active.set(taskId, controller);
    let timer: ReturnType<typeof setInterval> | undefined;
    let taskOwnerId: string | undefined;
    try {
      const task = (await pool.query<AgentTask>("SELECT * FROM mewa_agent_tasks WHERE id=$1", [taskId])).rows[0];
      if (!task || terminal.has(task.status)) return;
      taskOwnerId = task.owner_id;
      await options.billing?.assertFeature(task.owner_id, "background");
      if (options.billing && !task.parent_id) {
        while (true) {
          controller.signal.throwIfAborted(); invocationSignal?.throwIfAborted();
          const rights = await options.billing.assertFeature(task.owner_id, "background");
          await lock.query("BEGIN");
          let available = false;
          try {
            await lock.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`mewa-billing-tasks:${task.owner_id}`]);
            const count = await lock.query("SELECT count(*)::int AS n FROM mewa_agent_tasks WHERE owner_id=$1 AND parent_id IS NULL AND status='running' AND id<>$2", [task.owner_id, task.id]);
            available = count.rows[0].n < rights.backgroundConcurrency;
            if (available) await lock.query("UPDATE mewa_agent_tasks SET status='running',updated_at=now() WHERE id=$1 AND status IN ('queued','running')", [task.id]);
            await lock.query("COMMIT");
          } catch (error) { await lock.query("ROLLBACK"); throw error; }
          if (available) break;
          const current = await pool.query("SELECT status FROM mewa_agent_tasks WHERE id=$1", [task.id]);
          if (!current.rows[0] || terminal.has(current.rows[0].status)) return;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
      const claimed = await pool.query("UPDATE mewa_agent_tasks SET status='running',updated_at=now() WHERE id=$1 AND status IN ('queued','running') RETURNING id", [taskId]);
      if (!claimed.rowCount) return;
      const signal = AbortSignal.any([controller.signal, ...(invocationSignal ? [invocationSignal] : [])]);
      timer = setInterval(() => { void pool.query("SELECT status FROM mewa_agent_tasks WHERE id=$1 OR id=$2", [task.id, task.root_id]).then(({ rows }) => { if (rows.some(row => row.status === "cancelled" || row.status === "failed")) controller.abort(); }).catch(() => controller.abort()); }, 500);
      const scope: PlatformScope = { ownerId: task.owner_id, agentId: task.agent_id, conversationId: task.conversation_id, runId: task.id, readOnly: true, signal };
      const source: ReplyContext["source"] = { id: task.id, conversationId: task.conversation_id, senderId: task.owner_id, text: task.instruction, createdAt: task.created_at.toISOString(), reactions: {} };
      const snapshot = task.snapshot.contextPacket ? task.snapshot : prepareTaskSnapshot(task.snapshot, task.instruction, scope);
      const context: ReplyContext = { usageScope: { ownerId: task.owner_id, agentId: task.agent_id, conversationId: task.conversation_id, runId: task.root_id, source: "background" }, timeZone: snapshot.timeZone ?? snapshot.source.timeZone, agent: snapshot.agent, conversation: snapshot.conversation, principals: snapshot.principals, source, executionMode: "background", messages: [...snapshot.messages.filter(message => message.id !== source.id), source], taskContext: snapshot.contextPacket,
        budget: { reserve: amount => reserve(task.root_id, amount, task.id), outputMaxTokens } };
      let progress: AgentStatusActivity = { id: task.id, principalId: task.agent_id, conversationId: task.conversation_id, source: task.parent_id ? "subtask" : "background", phase: "thinking", startedAt: task.created_at.toISOString(), updatedAt: new Date().toISOString(), tools: [] };
      const saveProgress = async () => {
        // Observability must not cause a successful operation to be retried.
        await pool.query("UPDATE mewa_agent_tasks SET runtime_status=$2::jsonb WHERE id=$1 AND status='running'", [task.id, JSON.stringify(progress)]).catch(() => {});
      };
      context.avatar = {
        onPhase: async (phase, detail) => { signal.throwIfAborted(); progress = advanceAgentStatus(progress, phase, detail); await saveProgress(); },
        onToolResult: async (detail, accepted) => { signal.throwIfAborted(); progress = finishAgentTool(progress, detail, accepted); await saveProgress(); },
        onExpression() {},
      };
      const allowedResults = new Set(snapshot.contextPacket!.resultRefs.map(reference => reference.taskId));
      context.workspace = { identity: snapshot.identity, definitions: [...safeRuntime, CONTEXT_READ, RESULT_READ, ...(!task.parent_id ? [DELEGATE] : [])], onTool: async (name, _toolId, accepted) => {
          signal.throwIfAborted();
          await pool.query("INSERT INTO mewa_agent_task_events(id,task_id,tool_name,accepted) VALUES($1,$2,$3,$4)", [randomUUID(), task.id, name, accepted]);
        },
        execute: async (name, args) => {
          signal.throwIfAborted();
          if (name === "read_task_context") return readTaskContext(snapshot, args);
          if (name === "read_background_result") {
            const requestedId = record(args)?.taskId;
            const requested = typeof requestedId === "string" ? await get(requestedId, task.owner_id, task.agent_id) : undefined;
            if (!requested || requested.conversation_id !== task.conversation_id || (!allowedResults.has(requested.id) && requested.parent_id !== task.id)) throw new HttpError(404, "结果不属于本任务的已选证据", "TASK_RESULT_SCOPE");
            return readResult(args, task.owner_id, task.agent_id);
          }
          if (name !== "delegate_tasks") return runtime.execute(name, args, signal, context.usageScope);
          if (task.parent_id) throw new Error("子任务不能继续委派");
          const items = (args as { tasks?: unknown })?.tasks;
          if (!Array.isArray(items) || !items.length || items.length > 2) throw new Error("委派数量须为一至二");
          const handoffs = [];
          for (const item of items) {
            if (!record(item) || Object.keys(item).some(key => !["instruction", "sourceMessageIds", "resultTaskIds"].includes(key))) throw new HttpError(400, "子任务交接参数无效", "TASK_CONTEXT_INPUT");
            const prompt = instruction(item?.instruction);
            const evidenceSnapshot = cloneStateValue(snapshot);
            evidenceSnapshot.contextSource ??= cloneStateValue(evidenceSnapshot.contextPacket!);
            if (item.resultTaskIds !== undefined) {
              if (!Array.isArray(item.resultTaskIds) || item.resultTaskIds.length > 8) throw new HttpError(400, "结果引用须为最多八项", "TASK_CONTEXT_INPUT");
              for (const id of item.resultTaskIds) {
                if (typeof id !== "string") throw new HttpError(400, "结果引用无效", "TASK_CONTEXT_INPUT");
                if (allowedResults.has(id)) continue;
                const completedChild = await get(id, task.owner_id, task.agent_id);
                if (!completedChild || completedChild.parent_id !== task.id || completedChild.status !== "completed") throw new HttpError(403, "只能交接已有证据或本任务已完成的子结果", "TASK_RESULT_SCOPE");
                const reference = { taskId: id, status: completedChild.status, ...(completedChild.result !== null ? { version: resultVersion(completedChild.result) } : {}) };
                evidenceSnapshot.contextSource!.resultRefs.push(reference);
                evidenceSnapshot.contextPacket!.resultRefs.push(reference);
              }
            }
            const childSnapshot = childTaskSnapshot(evidenceSnapshot, prompt, { sourceMessageIds: item.sourceMessageIds, resultTaskIds: item.resultTaskIds });
            const evidenceKey = childSnapshot.messages.length || childSnapshot.contextPacket!.resultRefs.length
              ? JSON.stringify({ prompt, sourceMessageIds: childSnapshot.messages.map(message => message.id).sort(), resultTaskIds: childSnapshot.contextPacket!.resultRefs.map(reference => reference.taskId).sort() }) : prompt;
            const key = `child:${task.id}:${createHash("sha256").update(evidenceKey).digest("hex")}`;
            handoffs.push({ prompt, childSnapshot, key });
          }
          const children = [];
          for (const { prompt, childSnapshot, key } of handoffs) {
            signal.throwIfAborted();
            children.push(await submit(scope, childSnapshot, prompt, key, task));
          }
          progress = advanceAgentStatus(progress, "waiting"); await saveProgress();
          const results = await Promise.all(children.map(async child => {
            // Execute the immutable child under the parent's cancellation. The
            // advisory lock fences concurrent invocations and retains crash recovery.
            await run(child.id, signal);
            await boss.cancel(CHILD_QUEUE, child.id);
            for (;;) {
              signal.throwIfAborted();
              const current = (await get(child.id, task.owner_id, task.agent_id))!;
              if (terminal.has(current.status)) {
                // Credit exhaustion is a family-wide hold, not evidence for a
                // further paid synthesis round by the parent model.
                if (current.billing_notice?.type === "credit_insufficient")
                  throw new HttpError(402, BILLING_NOTICE_FALLBACK, "CREDIT_INSUFFICIENT", { resetAt: current.billing_notice.resetAt });
                const output = publicTask(current);
                return { taskId: current.id, status: current.status, result: output.result, resultPreview: output.resultPreview, resultTruncated: output.resultTruncated, resultRef: output.resultRef, error: current.error };
              }
              await new Promise<void>((resolve, reject) => { const abort = () => { clearTimeout(t); reject(signal.reason); }; const t = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 250); signal.addEventListener("abort", abort, { once: true }); });
            }
          }));
          return { tasks: results };
        },
      };
      const result = await provider.generate(context, signal);
      signal.throwIfAborted();
      await pool.query("UPDATE mewa_agent_tasks SET status='completed',result=$2,updated_at=now() WHERE id=$1 AND status='running'", [task.id, result]);
    } catch (error) {
      if (invocationSignal?.aborted && !stopping) {
        await pool.query("UPDATE mewa_agent_tasks SET status='queued',updated_at=now() WHERE id=$1 AND status='running'", [taskId]);
        throw new Error("Function invocation ended; retry persisted task");
      }
      const billingNotice = taskOwnerId ? createBillingNotice(error, taskOwnerId)?.billingNotice : undefined;
      const message = billingNotice ? BILLING_NOTICE_FALLBACK : error instanceof TaskBudgetExceededError
        ? "任务达到共享 token 预算，无法继续请求模型。"
        : "任务未能完成：模型不可用或达到共享预算。";
      if (!stopping) await pool.query("UPDATE mewa_agent_tasks SET status='failed',error=$2,billing_notice=$3::jsonb,updated_at=now() WHERE id=$1 AND status IN ('queued','running')", [taskId, message, billingNotice ? JSON.stringify(billingNotice) : null]);
      else throw new Error("Worker stopping; retry from persisted task");
    } finally { if (timer) clearInterval(timer); active.delete(taskId); await lock.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [lockKey]); lock.release(); }
  }
  /** Drain a finite batch; only a host-supplied serverless deadline can interrupt it. */
  async function runPending(options: { deadline: number; maxJobs?: number; processDocument?: typeof documentProcessor }) {
    const controller = new AbortController();
    invocations.add(controller);
    const remaining = options.deadline - Date.now();
    if (remaining <= 0) { invocations.delete(controller); return { processed: 0 }; }
    const timeout = Number.isFinite(remaining) ? setTimeout(() => controller.abort(), remaining) : undefined;
    timeout?.unref();
    let processed = 0;
    const maxJobs = Math.max(1, Math.min(10, options.maxJobs ?? 3));
    try {
      await boss.supervise();
      const queues = [...(started ? [] : [CHILD_QUEUE]), ROOT_QUEUE, ...(options.processDocument ? [DOCUMENT_QUEUE] : [])];
      for (const name of queues) {
        while (!controller.signal.aborted && processed < maxJobs) {
          const [job] = await boss.fetch<{ taskId?: string; documentId?: string }>(name, { batchSize: 1, includeMetadata: true, groupConcurrency: name === CHILD_QUEUE ? 2 : name === DOCUMENT_QUEUE ? 1 : 3 });
          if (!job) break;
          const heartbeat = setInterval(() => {
            // This is a renewable crash-recovery lease, not a task duration.
            // Fence by retry attempt so an old worker cannot renew a new claim.
            void pool.query(`UPDATE ${queueSchema}.job SET heartbeat_on=now(),
              expire_seconds=GREATEST(expire_seconds, CEIL(EXTRACT(EPOCH FROM (now()-started_on)))::integer+900)
              WHERE name=$1 AND id=$2 AND state='active' AND retry_count=$3 RETURNING id`, [name, job.id, job.retryCount])
              .then(result => { if (result.rowCount !== 1) controller.abort(); }).catch(() => controller.abort());
          }, 5_000);
          heartbeat.unref();
          try {
            if (name === DOCUMENT_QUEUE) await options.processDocument!(job.data.documentId!, controller.signal);
            else await run(job.data.taskId!, controller.signal);
            controller.signal.throwIfAborted();
            await boss.complete(name, job);
            processed++;
          } catch {
            await boss.fail(name, job, { message: "Bounded worker interrupted; retry persisted job" });
            if (!controller.signal.aborted) processed++;
          } finally { clearInterval(heartbeat); }
        }
        if (controller.signal.aborted || processed >= maxJobs) break;
      }
      return { processed };
    } finally { clearTimeout(timeout); invocations.delete(controller); }
  }
  async function startWorkers(processDocument?: typeof documentProcessor) {
    if (boundedWorkers) throw new Error("Serverless tasks must use runPending rather than persistent polling workers");
    if (started) return; started = true; documentProcessor = processDocument;
    // Fetch/touch/complete directly: pg-boss.work wraps its entire handler in a
    // fixed expiration timer, which would cut off otherwise healthy long work.
    for (let slot = 0; slot < 3; slot++) {
      const polling = (async () => {
        while (!stopping) {
          try { await runPending({ deadline: Infinity, maxJobs: 1, processDocument: documentProcessor }); }
          catch { if (!stopping) console.error("Background queue pass failed; durable jobs retained"); }
          if (!stopping) await new Promise(resolve => setTimeout(resolve, 500));
        }
      })();
      workerLoops.push(polling);
    }
  }
  return {
    initialize, startWorkers, submit, get, list, cancel, reserve, readResult,
    async runPending(options: { deadline: number; maxJobs?: number; processDocument?: typeof documentProcessor }) {
      if (started) throw new Error("Cannot combine bounded and persistent queue workers");
      return runPending(options);
    },
    async findByDedupe(key: string, ownerId: string, agentId: string) {
      return (await pool.query<AgentTask>("SELECT * FROM mewa_agent_tasks WHERE dedupe_key=$1 AND owner_id=$2 AND agent_id=$3", [key, ownerId, agentId])).rows[0];
    },
    async statusActivities(ownerId: string, agentId: string): Promise<AgentStatusActivity[]> {
      const { rows } = await pool.query<AgentTask>("SELECT id,agent_id,conversation_id,parent_id,status,runtime_status,created_at,updated_at,deadline FROM mewa_agent_tasks WHERE owner_id=$1 AND agent_id=$2 AND (status IN ('queued','running') OR updated_at>now()-interval '5 minutes') ORDER BY created_at DESC LIMIT 50", [ownerId, agentId]);
      return rows.map(task => {
        const stamp = task.updated_at?.toISOString() ?? task.created_at.toISOString();
        const active = ['queued', 'running'].includes(task.status);
        const phase = task.status === 'running' ? task.runtime_status?.phase ?? 'running' : task.status;
        const progress: AgentStatusActivity = { id: task.id, principalId: task.agent_id, conversationId: task.conversation_id, source: task.parent_id ? 'subtask' : 'background', phase, startedAt: task.created_at.toISOString(), updatedAt: active && task.runtime_status ? task.runtime_status.updatedAt : stamp, tools: task.runtime_status?.tools ?? [], ...(phase === 'tool' ? { toolName: task.runtime_status?.toolName } : {}) };
        return ['completed','failed','cancelled'].includes(phase) ? advanceAgentStatus(progress, phase, undefined, stamp) : progress;
      });
    },
    async enqueueDocument(documentId: string) { await boss.send(DOCUMENT_QUEUE, { documentId }, { singletonKey: documentId, group: { id: "global" } }); },
    async deliveries() {
      return (await pool.query<AgentTask>("SELECT * FROM mewa_agent_tasks WHERE parent_id IS NULL AND delivered=false AND status IN ('completed','failed','cancelled') ORDER BY created_at LIMIT 50")).rows; },
    async delivered(id: string) { await pool.query("UPDATE mewa_agent_tasks SET delivered=true WHERE id=$1", [id]); },
    async events(id: string, ownerId: string, agentId: string) {
      return (await pool.query("SELECT e.id,e.tool_name,e.accepted,e.created_at FROM mewa_agent_task_events e JOIN mewa_agent_tasks t ON t.id=e.task_id WHERE t.id=$1 AND t.owner_id=$2 AND t.agent_id=$3 ORDER BY e.created_at LIMIT 100", [id, ownerId, agentId])).rows;
    },
    async children(id: string, ownerId: string, agentId: string) { return (await pool.query<AgentTask>("SELECT * FROM mewa_agent_tasks WHERE parent_id=$1 AND owner_id=$2 AND agent_id=$3 ORDER BY created_at", [id, ownerId, agentId])).rows.map(publicTask); },
    async close() { stopping = true; for (const controller of invocations) controller.abort(); for (const controller of active.values()) controller.abort(); await Promise.allSettled(workerLoops); await boss.stop({ graceful: true, timeout: 5000 }); await runtime.close(); },
  };
}
export type AgentTaskQueue = ReturnType<typeof createAgentTaskQueue>;
