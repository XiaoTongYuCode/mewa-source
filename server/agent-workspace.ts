import { cloneStateValue } from "./clone-state-value.js";
import { createFileMutationQueue, type FileStore } from './file-store.js';
import { saveGeneratedFile, persistWorkspaceFileContent } from './generated-file-storage.js';
import { ownerConversation, ownerRequest } from "./agent-authorization.js";
export { ownerDirect } from "./agent-authorization.js";
import { assertSchedulePlan, isBillingLimitError, type BillingService } from "./billing.js";
import { createHash, randomUUID } from "node:crypto";
import type { Express, Request } from "express";
import type { AgentActivityRecord, AgentApproval, AgentIdentityPatch, AgentSchedule, AgentScheduleInput, AgentSchedulePatch, AgentScheduleSpec, AgentWorkspace } from "../src/agent-details-types.js";
import { meaningfulActivities } from './agent-activity.js';
import type { Conversation, Message, Principal } from "../src/types.js";
import type { Database } from "./seed.js";
import { HttpError } from "./http-error.js";
import { createAgentRuntime } from "./agent-runtime.js";
import { createDefaultAgentIdentity } from "./agent-identity.js";
import { LEGACY_WORKSPACE_TOOLS } from "./agent-tool-catalog.js";
import { deleteWorkingFile, executeWorkspaceTool, WORKSPACE_CAPABILITIES, WORKSPACE_MUTATIONS, WORKSPACE_TOOLS, workspaceToolLabel } from "./agent-workspace-tools.js";
import { createAgentContextStore } from "./agent-context-store.js";
import type { StateCommands } from "./state-commands.js";

export interface StoredWorkspace extends AgentWorkspace {
  memoryReview?: { through?: number; throughMessageId?: string; attemptedDay?: string; reviewedAt?: number };
  plansByConversation?: Record<string, import('../src/agent-details-types.js').AgentPlan>;
  claims: Record<string, { runId: string; dueAt: string; manual?: boolean }>;
  toolResults: Record<string, Record<string, unknown>>;
}
const iso = (now = Date.now()) => new Date(now).toISOString();
const bad = (message: string) => new HttpError(400, message, "INVALID_INPUT");
const text = (value: unknown, label: string, max: number, empty = false): string => {
  if (typeof value !== "string" || value.length > max || (!empty && !value.trim())) throw bad(`${label}格式不正确，请重新填写`);
  return value.trim();
};
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad("请检查填写的内容");
  return value as Record<string, unknown>;
};
/** Credentials are never suitable long-term memory, including values returned by tools. */
export function containsCredentials(value: string) {
  return /(?:密码|口令|验证码|授权码|密钥|password|passcode|secret|api[ _-]?key|access[ _-]?token|bearer\s+|private[ _-]?key)|\bsk-[\w-]{16,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|-----BEGIN/i.test(value);
}
export function validateScheduleInput(value: unknown, now = Date.now()): AgentScheduleInput {
  const body = object(value);
  const title = text(body.title, "任务名称", 80);
  const prompt = text(body.prompt, "任务内容", 4_000);
  if (containsCredentials(prompt)) throw bad("任务内容请不要包含密码、验证码或密钥");
  const raw = object(body.schedule);
  const timezone = text(raw.timezone, "时区", 80);
  try { new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(now); } catch { throw bad("请选择有效的时区"); }
  let schedule: AgentScheduleSpec;
  if (raw.kind === "once") {
    const runAt = text(raw.runAt, "执行时间", 40);
    // Require an offset so clients cannot accidentally save server-local time.
    if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(runAt) || !Number.isFinite(Date.parse(runAt)) || Date.parse(runAt) <= now || Date.parse(runAt) > now + 366 * 86_400_000) throw bad("请选择未来一年内的执行时间");
    schedule = { kind: "once", runAt: iso(Date.parse(runAt)), timezone };
  } else if (raw.kind === "daily") {
    const time = text(raw.time, "每天的时间", 5);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw bad("请选择有效的时间");
    schedule = { kind: "daily", time, timezone };
  } else if (raw.kind === "interval") {
    if (typeof raw.minutes !== "number" || !Number.isInteger(raw.minutes) || raw.minutes < 1 || raw.minutes > 10_080) throw bad("执行间隔应为 1 分钟到 7 天");
    schedule = { kind: "interval", minutes: raw.minutes, timezone };
  } else throw bad("请选择执行频率");
  const allowed = schedule.kind === "once" ? ["kind", "runAt", "timezone"] : schedule.kind === "daily" ? ["kind", "time", "timezone"] : ["kind", "minutes", "timezone"];
  if (Object.keys(raw).some(key => !allowed.includes(key))) throw bad("执行频率包含不支持的设置");
  return { title, prompt, schedule };
}
export function nextScheduleTime(spec: AgentScheduleSpec, after: number, lastDueAt?: string): string | null {
  if (spec.kind === "once") return Date.parse(spec.runAt) > after ? spec.runAt : null;
  if (spec.kind === "interval") return iso(after + spec.minutes * 60_000);
  const formatter = new Intl.DateTimeFormat("en-GB", { timeZone: spec.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: spec.timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  const previousDay = lastDueAt ? day.format(Date.parse(lastDueAt)) : undefined;
  // Resolve wall time through Intl, respecting DST gaps. Skip a missed daily
  // occurrence instead of flooding the owner with catch-up messages.
  for (let time = Math.floor(after / 60_000) * 60_000 + 60_000, end = after + 49 * 3_600_000; time <= end; time += 60_000) {
    if (formatter.format(time) === spec.time && (!previousDay || day.format(time) !== previousDay)) return iso(time);
  }
  return null;
}
type ScheduledResult = { text: string; failed: boolean } & Pick<Message, "billingNotice" | "billingNoticeOwnerId">;
export interface WorkspaceServiceOptions {
  commands?: StateCommands;
  billing?: BillingService;
  db: Database;
  managedBackground?: boolean;
  schedulerEnabled?: boolean;
  commit(): void;
  actor(req: Request): Principal;
  now?: () => number;
  execute(agent: Principal, chat: Conversation, source: Message, signal: AbortSignal, runId: string): Promise<ScheduledResult>;
  /** Durable coordinator dispatch. The schedule remains running until finishScheduledRun acknowledges the wake. */
  dispatchSchedule?(agent: Principal, chat: Conversation, source: Message, runId: string, scheduleId: string): void;
  deliver(agent: Principal, chat: Conversation, runId: string, text: string, result?: ScheduledResult): void;
  capacity(): boolean;
  runtime?: ReturnType<typeof createAgentRuntime>;
  toolsEnabled?: boolean;
  readAttachment?(message: Message, signal?: AbortSignal): Promise<string>;
  fileStore?: FileStore | null;
  fileMutation?: ReturnType<typeof createFileMutationQueue>;
}
export function createAgentWorkspaceService(options: WorkspaceServiceOptions) {
  const { db, commit } = options;
  if (!options.commands || options.commands.isMutating()) db.agentWorkspaces ??= {};
  const mutate = <T>(action: () => T): Promise<T> => options.commands && !options.commands.isMutating()
    ? options.commands.mutate(() => action() as T & (T extends PromiseLike<unknown> ? never : unknown)) : Promise.resolve(action());
  const afterCommit = (effect: () => void) => options.commands?.isMutating() ? options.commands.afterCommit(effect) : effect();
  const now = options.now ?? Date.now;
  const fileMutation = options.fileMutation ?? createFileMutationQueue();
  const contextStore = createAgentContextStore({ db, commit, now });
  const runtime = options.runtime ?? createAgentRuntime({ billing: options.billing });
  const controllers = new Map<string, AbortController>();
  const executions = new Set<Promise<void>>();
  const pendingResults = new Map<string, {
    agentId: string; ownerId: string; conversationId: string; scheduleId: string; result: ScheduledResult;
    manual: boolean; dueAt: string; attempts: number; retryAt: number;
  }>();
  let closed = false;
  let paused = false;
  const schedulerEnabled = options.schedulerEnabled !== false;
  const requireScheduler = () => { if (!schedulerEnabled) throw new HttpError(503, "定时执行服务尚未启用，请管理员配置调度器后再安排提醒。", "SCHEDULER_UNAVAILABLE"); };
  const workspace = (agent: Principal): StoredWorkspace => {
    const existing = db.agentWorkspaces?.[agent.id];
    if (existing) return existing;
    const initial: StoredWorkspace = {
      agentId: agent.id,
      identity: createDefaultAgentIdentity(agent, now()),
      activities: [], approvals: [], schedules: [], claims: {}, toolResults: {},
    };
    if (options.commands && !options.commands.isMutating()) return initial;
    (db.agentWorkspaces ??= {})[agent.id] = initial;
    if (options.commands) commit();
    return initial;
  };
  const owned = (agentId: string, actorId: string) => {
    const agent = db.principals.find(p => p.id === agentId && p.kind === "agent" && p.ownerId === actorId);
    if (!agent) throw new HttpError(403, "只有伙伴的主人可以查看或修改这些内容", "NOT_AGENT_OWNER");
    return agent;
  };
  const activity = (agent: Principal, item: Omit<AgentActivityRecord, "agentId" | "createdAt" | "updatedAt">) => {
    const state = workspace(agent);
    const previous = state.activities.find(a => a.id === item.id);
    if (previous) Object.assign(previous, item, { updatedAt: iso(now()) });
    else state.activities.push({ ...item, agentId: agent.id, createdAt: iso(now()), updatedAt: iso(now()) });
    // Keep live records while bounding historical data.
    const completed = state.activities.filter(a => !["queued", "running", "waiting_approval"].includes(a.status));
    if (completed.length > 500) {
      const remove = new Set([...completed.filter(a => a.kind === 'tool'), ...completed.filter(a => a.kind !== 'tool')].slice(0, completed.length - 500).map(a => a.id));
      state.activities = state.activities.filter(a => !remove.has(a.id));
    }
  };
  const view = (agent: Principal): AgentWorkspace => {
    const state = workspace(agent);
    const { claims: _claims, toolResults: _tools, memoryReview: _memoryReview, ...result } = state;
    const capabilities = [...WORKSPACE_CAPABILITIES, ...runtime.capabilities].map(item => item.name === "schedules" && !schedulerEnabled ? { ...item, available: false, reason: "定时执行服务尚未启用" } : options.toolsEnabled === false ? { ...item, available: false, reason: "尚未配置 AI 服务，当前伙伴使用预设回复" } : item);
    return cloneStateValue({ ...result, files: state.files ?? [], capabilities, activities: meaningfulActivities(db, agent, state), approvals: state.approvals.filter(item => item.kind !== "create_schedule").reverse(), schedules: [...state.schedules].sort((a, b) => (a.nextRunAt ?? "z").localeCompare(b.nextRunAt ?? "z")) });
  };
  const assertRevision = (actual: number, revision: unknown) => {
    if (!Number.isInteger(revision) || revision !== actual) throw new HttpError(409, "内容已经更新，请刷新后再试", "REVISION_CONFLICT");
  };
  const assertAccountSchedule = (agent: Principal, spec: AgentScheduleSpec, plan: import("../src/billing-types.js").PlanDefinition, exceptId?: string) => {
    const schedules = db.principals.filter(p => p.ownerId === agent.ownerId).flatMap(p => db.agentWorkspaces?.[p.id]?.schedules ?? [])
      .filter(s => s.status === "active" && s.id !== exceptId);
    assertSchedulePlan(plan, schedules.length, spec.kind === "interval" ? spec.minutes : undefined);
  };
  const checkSchedule = async (agent: Principal, spec: AgentScheduleSpec, exceptId?: string) => {
    if (!options.billing) return;
    const { rights: plan } = await options.billing.entitlements(agent.ownerId!);
    assertAccountSchedule(agent, spec, plan, exceptId);
    return plan;
  };
  const addSchedule = (agent: Principal, input: AgentScheduleInput, context: Pick<AgentActivityRecord, "runId" | "conversationId" | "toolName"> = {}) => {
    requireScheduler();
    const state = workspace(agent);
    if (state.schedules.length >= 50) throw bad("最多可以保存 50 个任务，请先删除不再需要的任务");
    const next = nextScheduleTime(input.schedule, now());
    if (!next) throw bad("执行时间已过去，请重新选择");
    const schedule: AgentSchedule = { ...input, id: randomUUID(), agentId: agent.id, status: "active", nextRunAt: next, lastRunAt: null, lastRunStatus: null, createdAt: iso(now()), updatedAt: iso(now()), revision: 1, running: false };
    state.schedules.push(schedule);
    activity(agent, { id: `schedule-created:${schedule.id}`, kind: "schedule", title: `创建任务：${schedule.title}`, summary: "已安排，无需审批。下次执行时间可在“即将到来”查看。", status: "completed", ...context });
    return schedule;
  };
  const scheduleReceipt = (schedule: AgentSchedule, reused = false): Record<string, unknown> => ({
    created: true, requiresApproval: false, scheduleId: schedule.id, status: schedule.status,
    nextRunAt: schedule.nextRunAt, timezone: schedule.schedule.timezone,
    ...(reused ? { reused: true } : {}),
    message: schedule.status === "paused" ? "这个安排已暂停，未重新开启。" : schedule.status === "completed" ? "这个安排已完成，未重复安排。" : reused ? "已有这个安排，未重复创建。" : "定时任务已创建，无需审批。执行结果会发送到原任务聊天。",
  });
  const reconcileScheduleApprovals = (agent: Principal, plan?: import("../src/billing-types.js").PlanDefinition) => {
    // Startup stays synchronous; billed migrations wait for an authenticated read or a tick.
    if (!schedulerEnabled || (options.billing && plan === undefined)) return false;
    const state = workspace(agent);
    let changed = false;
    for (const approval of state.approvals) {
      if (approval.kind !== "create_schedule" || approval.status !== "pending") continue;
      let receipt: Record<string, unknown>;
      const overdue = approval.proposal.schedule.kind === "once" && Date.parse(approval.proposal.schedule.runAt) <= now();
      try {
        if (Date.parse(approval.expiresAt) <= now() || overdue) throw bad(overdue ? "原定时间已过，未补发提醒，请重新安排。" : "原定任务请求已过期，请重新安排。");
        const existing = approval.scheduleId && state.schedules.find(item => item.id === approval.scheduleId);
        const input = validateScheduleInput(approval.proposal, now());
        if (!existing && plan !== undefined) assertAccountSchedule(agent, input.schedule, plan);
        const schedule = existing || addSchedule(agent, input, { runId: approval.runId, toolName: "create_schedule" });
        approval.scheduleId = schedule.id;
        approval.status = "approved";
        approval.summary = "定时任务无需审批，已转为有效安排。";
        receipt = scheduleReceipt(schedule);
        activity(agent, { id: `approval:${approval.id}`, kind: "schedule", title: approval.title, summary: approval.summary, status: "completed", runId: approval.runId, toolName: "create_schedule" });
      } catch (error) {
        approval.status = "expired";
        approval.summary = error instanceof HttpError ? error.message : "原定任务无法安排，请重新创建。";
        receipt = { created: false, requiresApproval: false, status: "expired", error: approval.summary };
        activity(agent, { id: `approval:${approval.id}`, kind: "schedule", title: approval.title, summary: approval.summary, status: overdue ? "cancelled" : "failed", runId: approval.runId, toolName: "create_schedule" });
      }
      approval.decidedAt = iso(now());
      // Replace old proposal receipts too, so retries cannot return a stale
      // "needs approval" result or duplicate the migrated schedule.
      for (const [key, result] of Object.entries(state.toolResults)) if (result.approvalId === approval.id) state.toolResults[key] = cloneStateValue(receipt);
      if (approval.runId) state.toolResults[`${approval.runId}:create_schedule`] = cloneStateValue(receipt);
      changed = true;
    }
    return changed;
  };
  const reconcileScheduleApprovalsWithPlan = async (agent: Principal) => {
    // Entitlements can initialize a billing period under an account lock. Only
    // legacy pending schedule proposals need that migration; an idle workspace
    // must not start a billing transaction on every scheduler tick or poll.
    if (!schedulerEnabled || !db.agentWorkspaces?.[agent.id]?.approvals.some(approval => approval.kind === "create_schedule" && approval.status === "pending")) return false;
    const plan = options.billing ? (await options.billing.entitlements(agent.ownerId!)).rights : undefined;
    return mutate(() => {
      const current = owned(agent.id, agent.ownerId!);
      const changed = reconcileScheduleApprovals(current, plan);
      if (changed && options.commands) commit();
      return changed;
    });
  };
  const expireApprovals = (agent: Principal) => {
    let changed = false;
    for (const approval of workspace(agent).approvals) if (approval.status === "pending" && Date.parse(approval.expiresAt) <= now()) {
      approval.status = "expired";
      activity(agent, { id: `approval:${approval.id}`, kind: "schedule", title: approval.title, summary: "确认已过期，没有创建任务。", status: "cancelled", runId: approval.runId });
      changed = true;
    }
    return changed;
  };
  const register = (app: Express) => {
    const getAgent = (req: Request) => owned(String(req.params.id), options.actor(req).id);
    app.get("/api/agents/:id/workspace", async (req, res) => {
      const reconciled = await reconcileScheduleApprovalsWithPlan(getAgent(req));
      const value = await mutate(() => {
        const agent = getAgent(req), existed = !!db.agentWorkspaces?.[agent.id];
        workspace(agent);
        if ((!options.commands && reconciled) || expireApprovals(agent) || !existed) commit();
        return view(agent);
      });
      res.json(value);
    });
    const download = async (file: import('../src/agent-details-types.js').AgentWorkspaceFile | import('../src/artifact-types.js').AgentArtifact, res: import('express').Response, authorize: () => void) => {
      const data = file.blobId ? await options.fileStore?.read(file.blobId) : undefined;
      if (file.blobId) await options.commands?.refresh();
      authorize();
      if (file.blobId && !data) throw new HttpError(503, '文件存储暂时不可用', 'FILE_STORAGE_UNAVAILABLE');
      const bytes = data?.data ?? Buffer.from(file.content);
      if (file.sha256 && createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new HttpError(503, '文件校验未通过，请重试', 'FILE_INTEGRITY');
      res.set({ 'Content-Type': file.mediaType ?? 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox" });
      res.send(bytes);
    };
    app.get('/api/agents/:id/artifacts/:artifactId/download', async (req, res) => {
      const agent = getAgent(req);
      const artifact = workspace(agent).artifacts?.find(item => item.id === req.params.artifactId);
      const chat = artifact && db.conversations.find(c => c.id === artifact.conversationId);
      if (!artifact || !chat || !ownerConversation(agent, chat)) throw new HttpError(404, '文件不存在', 'ARTIFACT_NOT_FOUND');
      await download(artifact, res, () => {
        const currentAgent = getAgent(req), current = workspace(currentAgent).artifacts?.find(item => item.id === artifact.id && item.blobId === artifact.blobId);
        const currentChat = current && db.conversations.find(item => item.id === current.conversationId);
        if (!current || !currentChat || !ownerConversation(currentAgent, currentChat)) throw new HttpError(404, '文件不存在', 'ARTIFACT_NOT_FOUND');
      });
    });
    app.get("/api/agents/:id/artifacts/:artifactId", (req, res) => {
      const agent = getAgent(req);
      const artifact = workspace(agent).artifacts?.find(item => item.id === req.params.artifactId);
      const chat = artifact && db.conversations.find(c => c.id === artifact.conversationId);
      if (!artifact || !chat || !ownerConversation(agent, chat)) throw new HttpError(404, "文件不存在", "ARTIFACT_NOT_FOUND");
      res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.json(artifact);
    });
    app.get("/api/agents/:id/files/:fileId/download", async (req, res) => {
      const agent = getAgent(req);
      const file = workspace(agent).files?.find(item => item.id === req.params.fileId);
      if (!file) throw new HttpError(404, "没有找到这个工作文件", "FILE_NOT_FOUND");
      await download(file, res, () => {
        if (!workspace(getAgent(req)).files?.some(item => item.id === file.id && item.revision === file.revision && item.blobId === file.blobId)) throw new HttpError(404, "没有找到这个工作文件", "FILE_NOT_FOUND");
      });
    });
    app.delete("/api/agents/:id/files/:fileId", async (req, res) => {
      const value = await mutate(() => {
      const agent = getAgent(req);
      deleteWorkingFile(workspace(agent), String(req.params.fileId), req.body.revision);
      activity(agent, { id: randomUUID(), kind: "tool", title: "删除工作文件", summary: "已由你删除。", status: "completed", toolName: "delete_file" });
      commit(); return view(agent);
      });
      res.json(value);
    });
    app.patch("/api/agents/:id/identity", async (req, res) => {
      const value = await mutate(() => {
      const agent = getAgent(req), state = workspace(agent), patch = req.body as AgentIdentityPatch;
      assertRevision(state.identity.revision, patch.revision);
      const fields = ["mainPrompt", "soul", "memory"] as const;
      if (!fields.some(key => patch[key] !== undefined)) throw bad("请修改至少一项内容");
      const update: Partial<typeof state.identity> = {};
      for (const key of fields) if (patch[key] !== undefined) update[key] = text(patch[key], key === "memory" ? "记忆" : "设定", key === "memory" ? 12_000 : 8_000, true);
      if (update.memory !== undefined && containsCredentials(update.memory)) throw bad("记忆中请不要保存密码、验证码或密钥");
      Object.assign(state.identity, update, { revision: state.identity.revision + 1, updatedAt: iso(now()), ...(update.memory !== undefined ? { memoryUpdatedAt: iso(now()) } : {}) });
      if (update.memory !== undefined) state.memoryReview = { ...state.memoryReview, through: now(), throughMessageId: undefined };
      if (update.soul !== undefined) agent.soul = update.soul;
      activity(agent, { id: randomUUID(), kind: update.memory !== undefined ? "memory" : "identity", title: update.memory !== undefined ? "修改记忆" : "修改伙伴设定", summary: "由你更新，后续与你的私聊会使用最新内容。", status: "completed" });
      commit(); return view(agent);
      });
      res.json(value);
    });
    app.post("/api/agents/:id/schedules", async (req, res) => {
      const agent = getAgent(req);
      const input = validateScheduleInput(req.body, now());
      const plan = await checkSchedule(agent, input.schedule);
      const value = await mutate(() => {
        const current = getAgent(req);
        if (plan) assertAccountSchedule(current, input.schedule, plan);
        addSchedule(current, input); commit(); return view(current);
      });
      res.status(201).json(value);
    });
    app.patch("/api/agents/:id/schedules/:scheduleId", async (req, res) => {
      const owner = getAgent(req);
      const plan = options.billing ? (await options.billing.entitlements(owner.ownerId!)).rights : undefined;
      const value = await mutate(() => {
      const agent = getAgent(req), state = workspace(agent), patch = req.body as AgentSchedulePatch;
      const schedule = state.schedules.find(s => s.id === req.params.scheduleId);
      if (!schedule) throw new HttpError(404, "没有找到这个任务", "SCHEDULE_NOT_FOUND");
      assertRevision(schedule.revision, patch.revision);
      if (patch.action !== undefined) {
        if (!['complete', 'reopen'].includes(patch.action) || Object.keys(patch).some(key => !['actorId', 'revision', 'action'].includes(key))) throw bad('任务操作无效');
        if (schedule.running) throw new HttpError(409, '任务正在执行，请完成后再修改', 'SCHEDULE_RUNNING');
        if (patch.action === 'reopen') {
          if (schedule.status !== 'completed') throw new HttpError(409, '只有已完成的追踪可以恢复', 'SCHEDULE_NOT_COMPLETED');
          requireScheduler(); if (plan) assertAccountSchedule(agent, schedule.schedule, plan, schedule.id);
          assertRevision(schedule.revision, patch.revision);
          const nextRunAt = nextScheduleTime(schedule.schedule, now());
          if (!nextRunAt) throw bad('原提醒时间已过去，请在聊天中告诉伙伴新的提醒时间');
          schedule.status = 'active'; schedule.nextRunAt = nextRunAt;
        } else {
          schedule.status = 'completed'; schedule.nextRunAt = null;
        }
        schedule.revision++; schedule.updatedAt = iso(now());
        activity(agent, { id: randomUUID(), kind: 'schedule', title: `${patch.action === 'complete' ? '完成' : '恢复'}追踪：${schedule.title}`,
          summary: patch.action === 'complete' ? '你已标记完成，不再执行。' : '你已恢复，将按原安排继续执行。', status: 'completed' });
        commit(); return view(agent);
      }
      if (schedule.running && patch.status !== "paused") throw new HttpError(409, "任务正在执行，请完成后再修改", "SCHEDULE_RUNNING");
      if (patch.status !== undefined && patch.status !== "active" && patch.status !== "paused") throw bad("任务状态不正确");
      const input = validateScheduleInput({ title: patch.title ?? schedule.title, prompt: patch.prompt ?? schedule.prompt, schedule: patch.schedule ?? schedule.schedule }, patch.schedule || patch.status === "active" ? now() : Math.min(now(), Date.parse(schedule.createdAt) - 1));
      const status = patch.status ?? schedule.status;
      if (status === "active") { requireScheduler(); if (plan) assertAccountSchedule(agent, input.schedule, plan, schedule.id); assertRevision(schedule.revision, patch.revision); }
      const nextRunAt = status === "active" ? nextScheduleTime(input.schedule, now()) : null;
      if (status === "active" && !nextRunAt) throw bad("执行时间已过去，请重新选择");
      Object.assign(schedule, input, { status, nextRunAt, updatedAt: iso(now()), revision: schedule.revision + 1 });
      if (status === "paused") {
        const claim = state.claims[schedule.id];
        if (claim) { const { runId } = claim; afterCommit(() => { controllers.get(runId)?.abort(); controllers.delete(runId); pendingResults.delete(runId); }); delete state.claims[schedule.id]; }
        schedule.running = false;
      }
      activity(agent, { id: randomUUID(), kind: "schedule", title: `${status === "paused" ? "暂停" : "更新"}任务：${schedule.title}`, summary: status === "paused" ? "已暂停，不会继续执行。" : "已保存最新安排。", status: "completed" });
      commit(); return view(agent);
      });
      res.json(value);
    });
    app.post("/api/agents/:id/schedules/:scheduleId/run", async (req, res) => {
      requireScheduler();
      const owner = getAgent(req);
      const plan = options.billing ? (await options.billing.entitlements(owner.ownerId!)).rights : undefined;
      const value = await mutate(() => {
      const agent = getAgent(req);
      const schedule = workspace(agent).schedules.find(item => item.id === req.params.scheduleId);
      if (!schedule) throw new HttpError(404, "没有找到这个任务", "SCHEDULE_NOT_FOUND");
      assertRevision(schedule.revision, req.body.revision);
      if (schedule.status === "paused") throw new HttpError(409, "请先恢复定时任务，再试运行", "SCHEDULE_PAUSED");
      if (schedule.running) throw new HttpError(409, "任务已经在执行，请稍后查看结果", "SCHEDULE_RUNNING");
      if (controllers.size >= 2 || !options.capacity()) throw new HttpError(429, "伙伴正在忙，请稍后再试", "SCHEDULE_BUSY");
      if (plan) assertAccountSchedule(agent, schedule.schedule, plan, schedule.id);
      assertRevision(schedule.revision, req.body.revision);
      if (launch(agent, schedule, true) === false) return { sourceUnavailable: true as const };
      return view(agent);
      });
      if ("sourceUnavailable" in value) throw new HttpError(409, "原任务请求或聊天权限已失效，定时任务已暂停", "SCHEDULE_SOURCE_UNAVAILABLE");
      res.status(202).json(value);
    });
    app.delete("/api/agents/:id/schedules/:scheduleId", async (req, res) => {
      const value = await mutate(() => {
      const agent = getAgent(req), state = workspace(agent);
      const schedule = state.schedules.find(s => s.id === req.params.scheduleId);
      if (!schedule) throw new HttpError(404, "没有找到这个任务", "SCHEDULE_NOT_FOUND");
      assertRevision(schedule.revision, req.body.revision);
      if (schedule.running) throw new HttpError(409, "任务正在执行，请完成后再删除", "SCHEDULE_RUNNING");
      state.schedules = state.schedules.filter(s => s.id !== schedule.id);
      if (schedule.sourceMessageId) state.toolResults[scheduleRequestKey(schedule.sourceMessageId)] = { created: false, requiresApproval: false, status: "cancelled", error: "原安排已删除，未重新创建；新的提醒需要新的请求。" };
      activity(agent, { id: randomUUID(), kind: "schedule", title: `删除任务：${schedule.title}`, summary: "已删除，不会继续执行。", status: "completed" });
      commit(); return view(agent);
      });
      res.json(value);
    });
    app.post("/api/agents/:id/approvals/:approvalId", async (req, res) => {
      const owner = getAgent(req);
      await reconcileScheduleApprovalsWithPlan(owner);
      const plan = options.billing ? (await options.billing.entitlements(owner.ownerId!)).rights : undefined;
      const value = await mutate(() => {
      const agent = getAgent(req), state = workspace(agent);
      if (!["approved", "rejected"].includes(req.body.decision)) throw bad("请选择同意或拒绝");
      const approval = state.approvals.find(a => a.id === req.params.approvalId);
      if (!approval) throw new HttpError(404, "没有找到这项确认", "APPROVAL_NOT_FOUND");
      if (expireApprovals(agent)) commit();
      if (approval.status !== "pending") {
        if (approval.status === req.body.decision) return view(agent);
        throw new HttpError(409, "这项确认已经处理", "APPROVAL_RESOLVED");
      }
      if (req.body.decision === "approved") {
        const input = validateScheduleInput(approval.proposal, now());
        if (plan) assertAccountSchedule(agent, input.schedule, plan);
        approval.scheduleId = addSchedule(agent, input).id;
      }
      approval.status = req.body.decision;
      approval.decidedAt = iso(now());
      activity(agent, { id: `approval:${approval.id}`, kind: "schedule", title: approval.title, summary: approval.status === "approved" ? "你已同意，任务已创建。" : "你已拒绝，没有创建任务。", status: approval.status === "approved" ? "completed" : "cancelled", runId: approval.runId });
      commit(); return view(agent);
      });
      res.json(value);
    });
  };
  const scheduleRequestKey = (messageId: string) => `request:${messageId}:create_schedule`;
  const replaySchedule = (agent: Principal, chat: Conversation, request: Message, runId: string): Record<string, unknown> | undefined => {
    const state = workspace(agent), key = scheduleRequestKey(request.id);
    const runIds = new Set([runId, request.id]);
    // Frontend replies use their message ID as the tool run ID. Old replies
    // without replyToId are limited to the same owner turn, never later turns.
    let inTurn = false;
    for (const message of db.messages) {
      if (message.conversationId !== chat.id) continue;
      if (message.id === request.id) { inTurn = true; continue; }
      if (message.senderId === agent.ownerId) inTurn = false;
      if (message.senderId === agent.id && !message.deletedAt && (message.replyToId === request.id || (!message.replyToId && inTurn))) runIds.add(message.id);
    }
    const receipts = [state.toolResults[key], ...[...runIds].map(id => state.toolResults[`${id}:create_schedule`])].filter(Boolean);
    const approvals = state.approvals.filter(item => (item.runId && runIds.has(item.runId)) || receipts.some(receipt => receipt.approvalId === item.id));
    const existing = state.schedules.find(item => item.sourceMessageId === request.id)
      ?? state.schedules.find(item => !item.sourceMessageId && (receipts.some(receipt => receipt.scheduleId === item.id) || approvals.some(approval => approval.scheduleId === item.id)));
    if (existing) { existing.sourceMessageId = request.id; return scheduleReceipt(existing, true); }
    const terminal = receipts.find(receipt => ["cancelled", "expired", "rejected"].includes(String(receipt.status)))
      ?? approvals.find(approval => ["expired", "rejected"].includes(approval.status));
    if (terminal || receipts.some(receipt => typeof receipt.scheduleId === "string")) {
      const status = terminal?.status ?? "cancelled";
      const result = { created: false, requiresApproval: false, status, error: status === "expired" ? "原安排已过期，未重新创建；新的提醒需要新的请求。" : "原安排已取消或删除，未重新创建；新的提醒需要新的请求。" };
      // This is an owner/expiry decision, not a failed execution receipt.
      state.toolResults[key] = result;
      return result;
    }
    return undefined;
  };
  const tools = (agent: Principal, chat: Conversation, source: Message, runId: string, canPublish: () => boolean, readOnly = false, privateWork = false, scheduleRequest?: Message, workId?: () => string | undefined) => {
    if (!ownerRequest(agent, chat, source)) return undefined;
    const currentScheduleRequest = () => {
      const candidate = scheduleRequest ?? (!readOnly ? source : undefined);
      const currentChat = db.conversations.find(item => item.id === chat.id);
      if (!candidate || !currentChat || !ownerRequest(agent, currentChat, candidate)) return undefined;
      return db.messages.find(message => message.id === candidate.id && ownerRequest(agent, currentChat, message));
    };
    const writer = () => {
      const work = workId?.() ?? chat.thread?.workId;
      return { scope: work ? 'work:' + work : readOnly ? 'run:' + runId : 'request:' + source.id,
        ...(!readOnly ? { ownerRequest: source.text } : {}) };
    };
    const identity = cloneStateValue(workspace(agent).identity);
    const definitions = options.toolsEnabled === false ? [] : [...LEGACY_WORKSPACE_TOOLS, ...WORKSPACE_TOOLS, ...runtime.definitions].filter(tool => (schedulerEnabled || tool.function.name !== "create_schedule") && (!readOnly || (tool.function.name === "create_schedule" && !!currentScheduleRequest()) || (privateWork && ["update_memory", "write_file", "create_file", "update_plan", "run_code"].includes(tool.function.name)) || (!WORKSPACE_MUTATIONS.has(tool.function.name) && tool.function.name !== "run_code")));
    const supported = new Set(definitions.map(tool => tool.function.name));
    const recorded = new Set<string>();
    const persistedSource = db.messages.some(item => item.id === source.id);
    const currentScope = () => {
      const currentAgent = owned(agent.id, agent.ownerId!);
      const currentChat = db.conversations.find(item => item.id === chat.id);
      const savedSource = db.messages.find(item => item.id === source.id);
      if (persistedSource && !savedSource) throw new Error("Run cancelled");
      const currentSource = savedSource ?? source;
      if (!canPublish() || !currentChat || !ownerRequest(currentAgent, currentChat, currentSource)) throw new Error("Run cancelled");
      return { agent: currentAgent, chat: currentChat, source: currentSource };
    };
    const executeCommandTool = async (name: string, args: unknown, toolId: string, signal?: AbortSignal): Promise<Record<string, unknown>> => {
      const initial = currentScope();
      const mutation = WORKSPACE_MUTATIONS.has(name), legacy = name === "update_memory" || name === "create_schedule";
      const request = name === "create_schedule" ? currentScheduleRequest() : undefined;
      const key = request ? scheduleRequestKey(request.id) : legacy ? `${runId}:${name}` : `${runId}:${name}:${createHash("sha256").update(JSON.stringify(args) ?? "").digest("hex")}`;
      const auditId = `${runId}:${toolId}`;
      const old = mutation && name !== "create_schedule" ? workspace(initial.agent).toolResults[key] : undefined;
      if (old) { recorded.add(toolId); return cloneStateValue(old); }
      const finish = (result: Record<string, unknown>, apply?: (state: StoredWorkspace, current: ReturnType<typeof currentScope>) => void) => mutate(() => {
        signal?.throwIfAborted();
        const current = currentScope(), state = workspace(current.agent);
        const prior = mutation && name !== "create_schedule" ? state.toolResults[key] : undefined;
        if (prior) return cloneStateValue(prior);
        apply?.(state, current);
        if (mutation && !result.error) state.toolResults[key] = result;
        activity(current.agent, { id: auditId, kind: name === "update_memory" ? "memory" : "tool", title: workspaceToolLabel(name), summary: result.error ? String(result.error) : "已完成，可在回复中查看结果。", status: result.error ? "failed" : "completed", runId, conversationId: current.chat.id, toolName: name });
        const receipts = Object.keys(state.toolResults).filter(item => !item.startsWith("request:") && !Object.keys(db.pendingAgentReplies ?? {}).some(id => item.startsWith(`${id}:`)));
        for (const stale of receipts.slice(0, Math.max(0, receipts.length - 500))) delete state.toolResults[stale];
        commit(); afterCommit(() => recorded.add(toolId));
        return result;
      });
      try {
        const body = object(args);
        if (name === "update_memory") {
          if (Object.keys(body).some(k => !["content", "revision"].includes(k))) throw bad("记忆内容格式不正确");
          const content = text(body.content, "记忆", 12_000, true);
          if (containsCredentials(content)) throw bad("不要在记忆中保存密码、验证码或密钥");
          return await finish({ saved: true, revision: Number(body.revision) + 1 }, state => {
            assertRevision(state.identity.revision, body.revision);
            Object.assign(state.identity, { memory: content, memoryUpdatedAt: iso(now()), updatedAt: iso(now()), revision: state.identity.revision + 1 });
            if (!runId.startsWith("memory:")) state.memoryReview = { ...state.memoryReview, through: now(), throughMessageId: undefined };
          });
        }
        if (name === "create_schedule") {
          if (!request) throw new HttpError(403, "没有找到当前主人在此聊天中的有效原始请求", "SCHEDULE_REQUEST_REQUIRED");
          if (Object.keys(body).some(k => !["title", "prompt", "schedule"].includes(k))) throw bad("任务内容格式不正确");
          await reconcileScheduleApprovalsWithPlan(initial.agent);
          const plan = options.billing ? (await options.billing.entitlements(initial.agent.ownerId!)).rights : undefined;
          return await mutate(() => {
            signal?.throwIfAborted(); const current = currentScope();
            const validRequest = currentScheduleRequest();
            if (!validRequest || validRequest.id !== request.id) throw new HttpError(403, "原任务请求或聊天权限已失效", "SCHEDULE_REQUEST_REQUIRED");
            const replay = replaySchedule(current.agent, current.chat, validRequest, runId);
            let result = replay;
            if (!result) {
              const input = validateScheduleInput(body, now());
              if (plan) assertAccountSchedule(current.agent, input.schedule, plan);
              const schedule = addSchedule(current.agent, input, { runId, conversationId: current.chat.id, toolName: name });
              schedule.sourceMessageId = validRequest.id;
              result = scheduleReceipt(schedule);
            }
            workspace(current.agent).toolResults[key] = result;
            commit(); afterCommit(() => recorded.add(toolId)); return result;
          });
        }
        if (["search_chat", "read_chat_message", "search_context", "read_context_summary"].includes(name)) {
          const result = await mutate(() => {
            const current = currentScope();
            return contextStore.execute(name, body, { ownerId: current.agent.ownerId!, agentId: current.agent.id, conversationId: current.chat.id,
              ...(db.messages.some(message => message.id === source.id) ? { throughMessageId: source.id } : { asOf: source.createdAt }) }, db.messages);
          });
          return await finish(result);
        }
        const runStaged = async () => {
          const staged = cloneStateValue(workspace(currentScope().agent));
          const baseline = JSON.stringify({ files: staged.files, plan: staged.plan, plansByConversation: staged.plansByConversation });
          const beforeBlobs = new Set(staged.files?.flatMap(file => file.blobId ? [file.blobId] : []) ?? []);
          const result: Record<string, unknown> = name === "create_file"
            ? await saveGeneratedFile(args, { state: () => staged, writer: writer(), store: options.fileStore, ownerId: initial.agent.ownerId!, runId, canWrite: () => { currentScope(); return true; }, commit: () => {}, now: now(), signal })
            : WORKSPACE_TOOLS.some(tool => tool.function.name === name)
              ? await executeWorkspaceTool(name, body, { state: () => staged, writer: writer(), db, chat: initial.chat, source: initial.source, now, persistFile: file => persistWorkspaceFileContent(file, options.fileStore, initial.agent.ownerId!), readAttachment: options.readAttachment }, signal)
              : await runtime.execute(name, body, signal, { ownerId: initial.agent.ownerId!, agentId: initial.agent.id, conversationId: initial.chat.id, runId, source: runId.startsWith("scheduled-") ? "schedule" : readOnly ? "proactive" : "chat" });
          try {
            return await finish(result, state => {
              if (!mutation || result.error) return;
              if (JSON.stringify({ files: state.files, plan: state.plan, plansByConversation: state.plansByConversation }) !== baseline) throw new HttpError(409, "内容已有更新，请重新读取后再试", "REVISION_CONFLICT");
              state.files = staged.files; state.plan = staged.plan; state.plansByConversation = staged.plansByConversation;
            });
          } catch (error) {
            // Blob I/O happened before the state commit; failed references leave no visible file.
            for (const file of staged.files ?? []) if (file.blobId && !beforeBlobs.has(file.blobId)) await Promise.resolve(options.fileStore?.discard(file.blobId)).catch(() => {});
            throw error;
          }
        };
        return ["create_file", "write_file"].includes(name) ? await fileMutation(runStaged) : await runStaged();
      } catch (error) {
        if (isBillingLimitError(error)) throw error;
        signal?.throwIfAborted(); currentScope();
        // Storage errors propagate so the owning task can retry the transaction.
        if (!(error instanceof HttpError)) throw error;
        return finish({ error: error.message, code: error.code });
      }
    };
    return {
      identity, definitions, readOnly,
      readIdentity() {
        if (options.commands) return cloneStateValue(workspace(currentScope().agent).identity);
        if (!canPublish() || !ownerRequest(agent, chat, source)) throw new Error("Run cancelled");
        return cloneStateValue(workspace(agent).identity);
      },
      async execute(name: string, args: unknown, toolId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
        signal?.throwIfAborted();
        if (!canPublish() || !ownerRequest(agent, chat, source)) throw new Error("Run cancelled");
        if (name === "create_schedule" && !schedulerEnabled) return { error: "定时执行服务尚未启用，未创建提醒。", code: "SCHEDULER_UNAVAILABLE" };
        if (!supported.has(name)) return { error: "这个工具在当前任务中不可用" };
        if (options.commands) return executeCommandTool(name, args, toolId, signal);
        if (name === 'create_file') {
          try {
            const result = await fileMutation(() => saveGeneratedFile(args, {
              state: () => workspace(agent), writer: writer(), store: options.fileStore, ownerId: agent.ownerId!, runId,
              canWrite: () => canPublish() && ownerRequest(agent, chat, source), commit, now: now(), signal,
            }));
            recorded.add(toolId);
            activity(agent, { id: `${runId}:${toolId}`, kind: 'tool', title: '创建文件', summary: '文件已保存，可检查后交付。', status: 'completed', runId, conversationId: chat.id, toolName: name });
            commit(); return result;
          } catch (error) {
            signal?.throwIfAborted();
            if (!canPublish() || !ownerRequest(agent, chat, source)) throw error;
            return error instanceof HttpError ? { error: error.message, code: error.code } : { error: '文件未能保存，请重试' };
          }
        }
        const legacy = name === "update_memory" || name === "create_schedule";
        // Stable mutation receipts survive a model retry with fresh tool IDs.
        // Read results are deliberately not persisted or reused across queries.
        const request = name === "create_schedule" ? currentScheduleRequest() : undefined;
        const key = request ? scheduleRequestKey(request.id) : legacy ? `${runId}:${name}` : `${runId}:${name}:${createHash("sha256").update(JSON.stringify(args) ?? "").digest("hex")}`;
        const auditId = `${runId}:${toolId}`;
        const mutation = WORKSPACE_MUTATIONS.has(name);
        const old = mutation && name !== "create_schedule" ? workspace(agent).toolResults[key] : undefined;
        if (old) { recorded.add(toolId); return cloneStateValue(old); }
        let result: Record<string, unknown>;
        try {
          const body = object(args);
          if (name === "update_memory") {
            if (Object.keys(body).some(k => !["content", "revision"].includes(k))) throw bad("记忆内容格式不正确");
            const content = text(body.content, "记忆", 12_000, true);
            if (containsCredentials(content)) throw bad("不要在记忆中保存密码、验证码或密钥");
            const state = workspace(agent);
            assertRevision(state.identity.revision, body.revision);
            Object.assign(state.identity, { memory: content, memoryUpdatedAt: iso(now()), updatedAt: iso(now()), revision: state.identity.revision + 1 });
            if (!runId.startsWith("memory:")) state.memoryReview = { ...state.memoryReview, through: now(), throughMessageId: undefined };
            activity(agent, { id: auditId, kind: "memory", title: "整理记忆", summary: "伙伴更新了与你有关的偏好与约定，你可以在“身份”中查看、修改或删除。", status: "completed", runId, conversationId: chat.id, toolName: name });
            result = { saved: true, revision: state.identity.revision };
          } else if (name === "create_schedule") {
            if (!request) throw new HttpError(403, "没有找到当前主人在此聊天中的有效原始请求", "SCHEDULE_REQUEST_REQUIRED");
            if (Object.keys(body).some(k => !["title", "prompt", "schedule"].includes(k))) throw bad("任务内容格式不正确");
            await reconcileScheduleApprovalsWithPlan(agent);
            if (!currentScheduleRequest()) throw new HttpError(403, "原任务请求或聊天权限已失效，未创建定时任务", "SCHEDULE_REQUEST_REQUIRED");
            const replay = replaySchedule(agent, chat, request, runId);
            if (replay) result = replay;
            else {
              const validated = validateScheduleInput(body, now());
              await checkSchedule(agent, validated.schedule);
              if (!currentScheduleRequest()) throw new HttpError(403, "原任务请求或聊天权限已失效，未创建定时任务", "SCHEDULE_REQUEST_REQUIRED");
              const schedule = addSchedule(agent, validated, { runId, conversationId: chat.id, toolName: name });
              schedule.sourceMessageId = request.id;
              result = scheduleReceipt(schedule);
            }
          } else {
            const staged = cloneStateValue(workspace(agent));
            const before = JSON.stringify({ files: staged.files, plan: staged.plan, plansByConversation: staged.plansByConversation });
            result = WORKSPACE_TOOLS.some(tool => tool.function.name === name)
              ? await executeWorkspaceTool(name, body, { state: () => staged, writer: writer(), db, chat, source, now, persistFile: file => persistWorkspaceFileContent(file, options.fileStore, agent.ownerId!), readAttachment: options.readAttachment, contextStore,
                contextScope: { ownerId: agent.ownerId!, agentId: agent.id, conversationId: chat.id,
                  ...(db.messages.some(message => message.id === source.id) ? { throughMessageId: source.id } : { asOf: source.createdAt }) } }, signal)
              : await runtime.execute(name, body, signal, { ownerId: agent.ownerId!, agentId: agent.id, conversationId: chat.id, runId, source: runId.startsWith("scheduled-") ? "schedule" : readOnly ? "proactive" : "chat" });
            signal?.throwIfAborted();
            if (!canPublish() || !ownerRequest(agent, chat, source)) throw new Error("Run cancelled");
            if (mutation && !result.error) {
              const current = workspace(agent);
              if (JSON.stringify({ files: current.files, plan: current.plan, plansByConversation: current.plansByConversation }) !== before) throw new HttpError(409, "内容已有更新，请重新读取后再试", "REVISION_CONFLICT");
              current.files = staged.files; current.plan = staged.plan; current.plansByConversation = staged.plansByConversation;
            }
            activity(agent, { id: auditId, kind: "tool", title: workspaceToolLabel(name) === "使用工具" ? runtime.capabilities.find(c => c.name === name)?.label ?? "使用工具" : workspaceToolLabel(name), summary: result.error ? String(result.error) : "已完成，可在回复中查看结果。", status: result.error ? "failed" : "completed", runId, conversationId: chat.id, toolName: name });
          }
        } catch (error) {
          if (isBillingLimitError(error)) throw error;
          signal?.throwIfAborted();
          if (!canPublish() || !ownerRequest(agent, chat, source)) throw new Error("Run cancelled");
          result = error instanceof HttpError ? { error: error.message, code: error.code } : { error: "这次操作没能完成" };
          activity(agent, { id: auditId, kind: "tool", title: `${workspaceToolLabel(name)}未完成`, summary: String(result.error), status: "failed", runId, conversationId: chat.id, toolName: name });
        }
        recorded.add(toolId);
        const state = workspace(agent);
        if (mutation && !result.error) state.toolResults[key] = result;
        const keys = Object.keys(state.toolResults);
        // Creation/termination receipts live as long as their real owner request:
        // pruning a cancelled receipt must never let an old reaction recreate it.
        const ownerChatIds = new Set(db.conversations.filter(item => ownerConversation(agent, item)).map(item => item.id));
        const durableScheduleKeys = new Set(db.messages.filter(message => !message.deletedAt && message.senderId === agent.ownerId && ownerChatIds.has(message.conversationId)).map(message => scheduleRequestKey(message.id)));
        const temporaryKeys = keys.filter(key => !durableScheduleKeys.has(key));
        const pendingRuns = Object.keys(db.pendingAgentReplies ?? {});
        for (const stale of temporaryKeys.filter(key => !pendingRuns.some(runId => key.startsWith(`${runId}:`))).slice(0, Math.max(0, temporaryKeys.length - 500))) delete state.toolResults[stale];
        commit();
        return result;
      },
      onTool(name: string, toolId: string, accepted: boolean) {
        if (!canPublish()) return;
        if (recorded.has(toolId)) return;
        if ((name === "update_memory" || name === "create_schedule") && workspace(agent).toolResults[`${runId}:${name}`]) return; // Rich result recorded by execute.
        const record = () => {
        const current = options.commands ? currentScope() : { agent, chat, source };
        const socialLabels: Record<string, [string, string]> = { discover_tools: ["查找可用工具", "已读取本次任务的工具目录。"], read_identity: ["读取伙伴设定", "已读取本次委托需要的设定。"], display_expression: ["展示表情", "已播放一次表情。"], react_to_message: ["表情回应", "已给聊天消息贴表情。"], send_sticker: ["发送表情贴", "已在聊天中发送表情。"], finish_without_reply: ["安静结束", "此次无需发消息。"] };
        const label = socialLabels[name];
        activity(current.agent, { id: `${runId}:${toolId}`, kind: "tool", title: label?.[0] ?? workspaceToolLabel(name), summary: accepted ? label?.[1] ?? "已完成。" : "未执行这项操作。", status: accepted ? "completed" : "failed", runId, conversationId: current.chat.id, toolName: name });
        commit();
        };
        return options.commands ? mutate(record) : record();
      },
    };
  };
  const recordRun = (agent: Principal, chat: Conversation, source: Message, runId: string, status: AgentActivityRecord["status"], summary?: string) => {
    if (!ownerRequest(agent, chat, source)) return;
    activity(agent, { id: runId, kind: "run", title: "聊天回复", summary: summary ?? ({ queued: "等待回复", running: "正在回复", completed: "回复已发送", failed: "这次回复没有完成", cancelled: "已停止回复", waiting_approval: "等待确认" }[status]), status, runId, conversationId: chat.id });
  };
  const syncSoul = (agent: Principal) => {
    const state = workspace(agent);
    state.identity.soul = agent.soul ?? "";
    state.identity.updatedAt = iso(now()); state.identity.revision++;
  };
  const directChat = (agent: Principal) => {
    let chat = db.conversations.find(c => c.kind === "direct" && !c.thread && c.memberIds.length === 2 && c.memberIds.includes(agent.id) && c.memberIds.includes(agent.ownerId!));
    if (!chat) {
      if (options.commands && !options.commands.isMutating()) return undefined;
      chat = { id: randomUUID(), name: agent.name, kind: "direct", memberIds: [agent.ownerId!, agent.id], createdAt: iso(now()) };
      db.conversations.push(chat);
    }
    return chat;
  };
  const scheduleContext = (agent: Principal, schedule: AgentSchedule, runId?: string) => {
    if (schedule.sourceMessageId) {
      const request = db.messages.find(message => message.id === schedule.sourceMessageId);
      const chat = request && db.conversations.find(item => item.id === request.conversationId);
      return request && chat && ownerRequest(agent, chat, request) ? { chat, request } : undefined;
    }
    // API and legacy arrangements have no source message. A saved claim still
    // retains its original chat through the activity; never move a running task.
    const conversationId = runId && workspace(agent).activities.find(item => item.id === runId)?.conversationId;
    const chat = conversationId ? db.conversations.find(item => item.id === conversationId) : directChat(agent);
    return chat && ownerConversation(agent, chat) ? { chat, request: undefined } : undefined;
  };
  const scheduleSource = (agent: Principal, schedule: AgentSchedule, runId: string, context: NonNullable<ReturnType<typeof scheduleContext>>, createdAt: string): Message => ({
    id: `${runId}-source`, conversationId: context.chat.id, senderId: agent.ownerId!,
    text: `执行我设置的定时任务「${schedule.title}」：\n${schedule.prompt}`,
    createdAt, timeZone: schedule.schedule.timezone, reactions: {},
    ...(context.request ? { replyToId: context.request.id } : {}),
  });
  const revokeSchedule = (agent: Principal, schedule: AgentSchedule) => {
    const state = workspace(agent), claim = state.claims[schedule.id];
    if (claim) { const { runId } = claim; afterCommit(() => { controllers.get(runId)?.abort(); controllers.delete(runId); pendingResults.delete(runId); }); delete state.claims[schedule.id]; }
    schedule.running = false; schedule.lastRunStatus = "cancelled";
    schedule.status = "paused"; schedule.nextRunAt = null; schedule.revision++; schedule.updatedAt = iso(now());
    activity(agent, { id: claim?.runId ?? `schedule-revoked:${schedule.id}`, kind: "schedule", title: schedule.title,
      summary: "原任务请求已删除，或主人/伙伴已离开原聊天。任务已暂停，请重新安排。", status: "cancelled", ...(claim ? { runId: claim.runId } : {}) });
    commit();
  };
  const launch = (agent: Principal, schedule: AgentSchedule, manual = false) => {
    if (paused || closed) return;
    requireScheduler();
    const state = workspace(agent);
    const context = scheduleContext(agent, schedule);
    if (!context) {
      revokeSchedule(agent, schedule);
      if (manual) {
        if (options.commands) return false; // Report only after the pause commits.
        throw new HttpError(409, "原任务请求或聊天权限已失效，定时任务已暂停", "SCHEDULE_SOURCE_UNAVAILABLE");
      }
      return;
    }
    const dueAt = manual ? iso(now()) : schedule.nextRunAt!;
    const runId = manual ? `scheduled-${schedule.id}-manual-${randomUUID()}` : `scheduled-${schedule.id}-${Date.parse(dueAt)}`;
    const { chat } = context;
    const source = scheduleSource(agent, schedule, runId, context, iso(now()));
    const controller = new AbortController();
    schedule.running = true; if (!manual) schedule.nextRunAt = null; schedule.lastRunAt = iso(now()); schedule.updatedAt = iso(now()); schedule.revision++;
    state.claims[schedule.id] = { runId, dueAt, manual };
    activity(agent, { id: runId, kind: "schedule", title: schedule.title, summary: "正在执行", status: "running", runId, conversationId: chat.id });
    commit();
    if (options.dispatchSchedule) {
      options.dispatchSchedule(agent, chat, source, runId, schedule.id);
      return;
    }
    const executionContext = cloneStateValue({ agent, chat, source, schedule });
    afterCommit(() => {
    const { agent, chat, source, schedule } = executionContext;
    controllers.set(runId, controller);
    const execution = (async () => {
      let result: ScheduledResult;
      try { result = await options.execute(agent, chat, source, controller.signal, runId); }
      catch { result = { text: `定时任务「${schedule.title}」这次没能完成，请稍后重试。`, failed: true }; }
      if (closed || controller.signal.aborted) { controllers.delete(runId); return; }
      pendingResults.set(runId, { agentId: agent.id, ownerId: agent.ownerId!, conversationId: chat.id, scheduleId: schedule.id, result, manual, dueAt, attempts: 0, retryAt: 0 });
      await persistResult(runId);

    })();
    executions.add(execution);
    void execution.finally(() => { executions.delete(execution); }).catch(() => {});
    });
  };
  const saveResult = (runId: string, propagateFailure = false) => {
    const pending = pendingResults.get(runId);
    if (!pending || closed || pending.retryAt > now()) return;
    const { scheduleId, result, manual, dueAt } = pending;
    const agent = db.principals.find(item => item.id === pending.agentId && item.ownerId === pending.ownerId);
    if (!agent) { afterCommit(() => { pendingResults.delete(runId); controllers.delete(runId); }); return; }
    const current = workspace(agent), task = current.schedules.find(s => s.id === scheduleId);
    if (!task || current.claims[task.id]?.runId !== runId) {
      afterCommit(() => { pendingResults.delete(runId); controllers.delete(runId); }); return;
    }
    const context = scheduleContext(agent, task, runId);
    if (!context || context.chat.id !== pending.conversationId) { revokeSchedule(agent, task); return; }
    const { chat } = context;
    task.running = false; task.lastRunStatus = result.failed ? "failed" : "completed";
    if (!manual) {
      task.status = task.schedule.kind === "once" ? "completed" : task.status;
      task.nextRunAt = task.status === "active" ? nextScheduleTime(task.schedule, now(), dueAt) : null;
    }
    task.updatedAt = iso(now()); task.revision++;
    delete current.claims[task.id];
    activity(agent, { id: runId, kind: "schedule", title: task.title, summary: result.failed ? "这次执行没有完成，请查看工作状态。" : result.text.trim() ? "结果已发送到原任务聊天。" : "本次检查已完成，后续进展可在持续跟进中查看。", status: result.failed ? "failed" : "completed", runId, conversationId: chat.id });
    if (result.text.trim()) options.deliver(agent, chat, runId, result.text, result);
    // Delivery and clearing the claim commit together. If disk writes fail,
    // app.commit rolls back and this bounded cache retains the generated result.
    // Only storage is retried, with capped backoff; the model/tools never rerun.
    try {
      commit(); afterCommit(() => { pendingResults.delete(runId); controllers.delete(runId); });
    } catch {
      pending.attempts++;
      pending.retryAt = now() + Math.min(1_000 * 2 ** Math.min(pending.attempts - 1, 5), 30_000);
      console.error("定时任务结果暂时无法保存，稍后继续保存");
      if (propagateFailure) throw new Error("定时任务结果尚未保存");
    }
  };
  const persistResult = async (runId: string) => {
    const scheduled = pendingResults.get(runId);
    if (!scheduled || closed || scheduled.retryAt > now()) return;
    try { await mutate(() => saveResult(runId)); }
    catch {
      const pending = pendingResults.get(runId);
      if (pending) { pending.attempts++; pending.retryAt = now() + Math.min(1_000 * 2 ** Math.min(pending.attempts - 1, 5), 30_000); }
    }
  };
  const tick = async (runSchedules = true) => {
    for (const runId of pendingResults.keys()) await persistResult(runId);
    if (closed || paused || !schedulerEnabled || !runSchedules || controllers.size >= 2 || !options.capacity()) return;
    if (options.commands) {
      for (const agentId of db.principals.filter(p => p.kind === "agent" && p.ownerId && db.agentWorkspaces?.[p.id]).map(p => p.id)) {
        const original = db.principals.find(p => p.id === agentId)!;
        await reconcileScheduleApprovalsWithPlan(original);
        if (db.agentWorkspaces?.[agentId]?.approvals.some(approval => approval.status === "pending" && Date.parse(approval.expiresAt) <= now())) {
          await mutate(() => { const agent = owned(agentId, original.ownerId!); if (expireApprovals(agent)) commit(); });
        }
        for (const scheduleId of (db.agentWorkspaces?.[agentId]?.schedules ?? []).map(item => item.id)) {
          if (controllers.size >= 2 || !options.capacity() || closed || paused) return;
          const read = db.agentWorkspaces?.[agentId]?.schedules.find(item => item.id === scheduleId);
          if (!read || read.status !== "active") continue;
          const redispatch = options.dispatchSchedule && read.running && db.agentWorkspaces?.[agentId]?.claims[scheduleId];
          if (!redispatch && (read.running || !read.nextRunAt || Date.parse(read.nextRunAt) > now())) continue;
          const plan = options.billing ? (await options.billing.entitlements(original.ownerId!)).rights : undefined;
          await mutate(() => {
            const agent = owned(agentId, original.ownerId!), state = workspace(agent);
            const schedule = state.schedules.find(item => item.id === scheduleId);
            if (!schedule || schedule.status !== "active") return;
            const claim = state.claims[scheduleId];
            if (options.dispatchSchedule && claim && schedule.running) {
              const context = scheduleContext(agent, schedule, claim.runId);
              if (!context) { revokeSchedule(agent, schedule); return; }
              options.dispatchSchedule(agent, context.chat, scheduleSource(agent, schedule, claim.runId, context, claim.dueAt), claim.runId, schedule.id);
              return;
            }
            if (schedule.running || !schedule.nextRunAt || Date.parse(schedule.nextRunAt) > now()) return;
            try { if (plan) assertAccountSchedule(agent, schedule.schedule, plan, schedule.id); }
            catch (error) {
              if (!(error instanceof HttpError) || !error.code.startsWith("PLAN_")) throw error;
              schedule.status = "paused"; schedule.nextRunAt = null; schedule.revision++;
              activity(agent, { id: randomUUID(), kind: "schedule", title: schedule.title, summary: error.message, status: "failed" }); commit(); return;
            }
            launch(agent, schedule);
          });
        }
      }
      return;
    }
    for (const agent of db.principals.filter(p => p.kind === "agent" && p.ownerId)) {
      const state = db.agentWorkspaces?.[agent.id];
      if (!state) continue;
      if (await reconcileScheduleApprovalsWithPlan(agent) || expireApprovals(agent)) commit();
      for (const schedule of state.schedules) {
        const claim = state.claims[schedule.id];
        if (options.dispatchSchedule && claim && schedule.running && schedule.status === "active") {
          const context = scheduleContext(agent, schedule, claim.runId);
          if (!context) { revokeSchedule(agent, schedule); continue; }
          options.dispatchSchedule(agent, context.chat, scheduleSource(agent, schedule, claim.runId, context, claim.dueAt), claim.runId, schedule.id);
        }
        if (controllers.size >= 2 || !options.capacity() || closed) return;
        if (schedule.status !== "active" || schedule.running || !schedule.nextRunAt || Date.parse(schedule.nextRunAt) > now()) continue;
        try { await checkSchedule(agent, schedule.schedule, schedule.id); }
        catch (error) {
          if (!(error instanceof HttpError) || !error.code.startsWith("PLAN_")) throw error;
          schedule.status = "paused"; schedule.nextRunAt = null; schedule.revision++;
          activity(agent, { id: randomUUID(), kind: "schedule", title: schedule.title, summary: error.message, status: "failed" }); commit(); continue;
        }
        if (schedule.status === "active" && !schedule.running) launch(agent, schedule);
      }
    }
  };
  const start = () => {
    if (!schedulerEnabled) return;
    let changed = false;
    for (const agent of db.principals.filter(p => p.kind === "agent")) {
      const state = db.agentWorkspaces?.[agent.id];
      if (!state) continue;
      if (agent.ownerId && reconcileScheduleApprovals(agent)) changed = true;
      for (const schedule of state.schedules) {
        const claim = state.claims[schedule.id];
        if (claim && options.dispatchSchedule && schedule.status === "active") {
          const context = scheduleContext(agent, schedule, claim.runId);
          if (!context) { revokeSchedule(agent, schedule); continue; }
          options.dispatchSchedule(agent, context.chat, scheduleSource(agent, schedule, claim.runId, context, claim.dueAt), claim.runId, schedule.id);
          continue;
        }
        if (claim || schedule.running) {
          schedule.running = false; schedule.lastRunStatus = "cancelled";
          schedule.status = "paused"; schedule.nextRunAt = null; schedule.revision++; schedule.updatedAt = iso(now());
          if (claim) activity(agent, { id: claim.runId, kind: "schedule", title: schedule.title, summary: "服务重启打断了执行，任务已暂停，请检查后重新安排。", status: "cancelled", runId: claim.runId });
          delete state.claims[schedule.id]; changed = true;
        } else if (schedule.status === "active" && schedule.nextRunAt && Date.parse(schedule.nextRunAt) < now()) {
          // One missed run at most for a one-off task; recurring schedules resume
          // at their next future occurrence instead of replaying an outage backlog.
          if (schedule.schedule.kind !== "once") { schedule.nextRunAt = nextScheduleTime(schedule.schedule, now()); schedule.revision++; changed = true; }
        }
      }
    }
    if (changed) commit();
  };
  const timer = options.managedBackground ? undefined : setInterval(() => { void tick().catch(() => console.error("定时任务暂时无法更新")); }, 1_000);
  timer?.unref();
  return { register, tools, recordRun, syncSoul, view, workspace, start, tick, contextStore,
    goalSchedules(agent: Principal) {
      return (db.agentWorkspaces?.[agent.id]?.schedules ?? []).flatMap(schedule => {
        const context = scheduleContext(agent, schedule);
        return context ? [{ schedule: cloneStateValue(schedule), conversationId: context.chat.id }] : [];
      });
    },
    isBusy: () => executions.size > 0 || controllers.size > 0 || pendingResults.size > 0,
    cancelActive() { paused = true; for (const controller of controllers.values()) controller.abort(); },
    resume() { if (executions.size) throw new Error("Cannot resume while scheduled execution is active"); paused = false; },
    finishScheduledRun(runId: string, failed: boolean) {
      for (const agent of db.principals.filter(p => p.kind === "agent" && p.ownerId)) {
        const state = db.agentWorkspaces?.[agent.id];
        const entry = Object.entries(state?.claims ?? {}).find(([, claim]) => claim.runId === runId);
        if (!entry) continue;
        const [scheduleId, claim] = entry;
        const schedule = state!.schedules.find(item => item.id === scheduleId);
        if (!schedule) continue;
        const context = scheduleContext(agent, schedule, runId);
        if (!context) { revokeSchedule(agent, schedule); continue; }
        // This retry cache outlives a failed command; retain immutable scope IDs,
        // never draft objects that Immer revokes when that command settles.
        pendingResults.set(runId, { agentId: agent.id, ownerId: agent.ownerId!, conversationId: context.chat.id, scheduleId, result: { text: "", failed }, manual: !!claim.manual, dueAt: claim.dueAt, attempts: 0, retryAt: 0 });
        saveResult(runId, true);
      }
    },
    recordExternalTool(agent: Principal, chat: Conversation, runId: string, name: string, toolId: string, accepted: boolean) {
      activity(agent, { id: `${runId}:${toolId}`, kind: "tool", title: "使用扩展工具", summary: accepted ? "已执行，请查看工具返回的状态。" : "工具未能完成。", status: accepted ? "completed" : "failed", runId, conversationId: chat.id, toolName: name });
    }, close() { closed = true; paused = true; if (timer) clearInterval(timer); for (const controller of controllers.values()) controller.abort(); controllers.clear(); pendingResults.clear(); void runtime.close(); } };
}
