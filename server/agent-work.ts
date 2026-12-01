import { cloneStateValue } from "./clone-state-value.js";
import { createHash, randomUUID } from "node:crypto";
import type { AgentToolDefinition } from "./agent-tool-types.js";
import { HttpError } from "./http-error.js";
import type { AgentProgressCheckpoint } from './agent-progress.js';

export type AgentWorkStatus = "active" | "waiting" | "paused" | "blocked" | "completed" | "cancelled";
export interface AgentWorkTaskRecord {
  taskId: string;
  step: number;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  result?: string;
  error?: string;
  notificationMode?: "proactive" | "requested";
}
export interface AgentWorkItem {
  id: string;
  ownerId: string;
  agentId: string;
  conversationId: string;
  sourceKey: string;
  privateOnly?: boolean;
  title: string;
  instruction: string;
  constraints?: string[];
  acceptanceCriteria?: string[];
  status: AgentWorkStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
  nextReviewAt?: string;
  reason?: string;
  sourceMessageId?: string;
  scheduleId?: string;
  connectorId?: string;
  /** Coordinator-owned suspension; an explicit owner decision clears it. */
  sourcePaused?: boolean;
  sourcePauseState?: { status: "active" | "waiting"; nextReviewAt?: string; reason?: string };
  step: number;
  /** Persisted before submitting to PostgreSQL; retries must use this same key. */
  pendingStepKey?: string;
  pendingNotificationMode?: "proactive" | "requested";
  activeTaskId?: string;
  lastTaskId?: string;
  taskHistory: AgentWorkTaskRecord[];
  lastEventId?: string;
  lastOutcome?: string;
  completionEvidence?: string;
  progressCheckpoint?: AgentProgressCheckpoint & { runId: string; savedAt: string };
  /** Consecutive failed steps, reset after a successful task; capped at three. */
  attempts: number;
}
export interface AgentWorkState { items: AgentWorkItem[] }
export interface AgentWorkScope {
  ownerId: string;
  agentId: string;
  conversationId: string;
  /** All provenance fields are coordinator-supplied, never model or HTTP arguments. */
  sourceKey?: string;
  sourceMessageId?: string;
  scheduleId?: string;
  connectorId?: string;
  passive?: boolean;
  privateOnly?: boolean;
}
export interface AgentWorkCreateInput { title: string; instruction: string; constraints?: string[]; acceptanceCriteria?: string[] }
export interface AgentWorkStepClaim { workId: string; step: number; stepKey: string; taskId?: string; work: AgentWorkItem }
export interface AgentWorkTaskResult {
  stepKey: string;
  taskId: string;
  status: "completed" | "failed" | "cancelled";
  result?: string;
  error?: string;
  eventId?: string;
}
export interface AgentWorkUpdateInput {
  revision: number;
  action: "edit" | "pause" | "resume" | "wait" | "block" | "advance" | "complete" | "cancel";
  title?: string;
  instruction?: string;
  constraints?: string[];
  acceptanceCriteria?: string[];
  reason?: string;
  nextReviewAt?: string | number;
  evidence?: string;
}
const TERMINAL = new Set<AgentWorkStatus>(["completed", "cancelled"]);
const TASK_TERMINAL = new Set(["completed", "failed", "cancelled"]);
/** Read-only admission hint; callers must recheck inside the durable command. */
export function needsWorkSourceReconciliation(item: AgentWorkItem, issue?: string, settlement: { noPendingTask?: boolean } = {}): boolean {
  if (issue !== undefined) return (["active", "waiting"].includes(item.status) || item.status === "paused" && !!item.sourcePaused)
    && !(item.status === "paused" && item.sourcePaused && item.reason === issue.trim());
  if (!item.sourcePaused || item.status !== "paused" || item.activeTaskId) return false;
  const task = item.taskHistory.find(record => record.step === item.step);
  return !item.pendingStepKey || !!task && TASK_TERMINAL.has(task.status) || !!settlement.noPendingTask && !task;
}
const MAX_HISTORY = 50;
const MAX_FAILURES = 3;
const MAX_RESULT_CHARS = 2_000_000;
const actionNames = ["edit", "pause", "resume", "wait", "block", "advance", "complete", "cancel"];
const str = { type: "string" };
const requirementList = { type: "array", maxItems: 12, items: { type: "string", minLength: 1, maxLength: 1000 }, description: "仅记录主人实际委托的约束或验收条件；每组最多12条，每条1000字符，合计最多6000字符。空数组可清空。" };
const requirementFields = ["constraints", "acceptanceCriteria"] as const;
const paging = {
  offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1 },
  contentVersion: { type: "string", description: "使用上页返回的版本继续分页；内容变化时重新从 offset 0 读取" },
};
const tool = (name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []): AgentToolDefinition => ({
  type: "function", function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } },
});
const TOOLS = [
  tool("list_work", "分页读取当前私聊的轻量工作目录。返回当前状态和 revision，不含完整结果；用 get_work 看目标，用 read_work_result 查证结果。limit 默认 10，最多 20，继续分页时带 contentVersion；若目录带 currentWorkId 则一并传入以保持排序。后台步骤结束不代表整个目标完成。", { ...paging, currentWorkId: str, limit: { type: "integer", minimum: 1, maximum: 20 } }),
  tool("get_work", "读取当前私聊一件工作的最新状态、目标和最新结果预览，不包含完整 taskHistory。预览被截短的字段和原始结果用 read_work_result 按需读取。", { workId: str }, ["workId"]),
  tool("read_work_result", "按需读取真实工作资料。仅 workId 时返回历史任务索引（limit 默认 10，最多 20）；加 taskId 读取该任务 result，或 field=error 读取错误全文。未传 taskId 时可用 field=instruction/completionEvidence/lastOutcome/reason 读取工作原文，constraints/acceptanceCriteria 读取完整 JSON 数组。正文 offset/limit 单位为 Unicode 字符，limit 默认 4000，最多 8000；每页返回完整 JSON 对象和 content 字符串，继续分页时带 contentVersion。revision 是当前工作版本，contentVersion 是所读内容版本；旧步骤结果不能覆盖当前状态。", {
    workId: str, taskId: str, field: { type: "string", enum: ["result", "error", "instruction", "completionEvidence", "lastOutcome", "reason", "progressCheckpoint", ...requirementFields] },
    ...paging, limit: { type: "integer", minimum: 1, maximum: 8000 },
  }, ["workId"]),
  tool("create_work", "把主人真实委托的长期事项登记为持久工作，无需审批。只有协调层提供真实请求来源才能创建；被动心跳、连接器事件不能自行制造新工作。constraints 和 acceptanceCriteria 须忠于这次委托，不得自行扩大范围。", { title: { type: "string", maxLength: 200 }, instruction: { type: "string", maxLength: 6000 }, constraints: requirementList, acceptanceCriteria: requirementList }, ["title", "instruction"]),
  tool("update_work", "按 revision 更新持久工作。先读取真实任务结果，再明确 advance 进入下一步；有活动任务时不能新开步骤。wait 必须有下一次检查时间或既有连接器/定时器。complete 必须提供完成目标的证据，不能仅因一个后台任务成功就完成整件事。主人可 pause/resume/cancel/edit；被动运行不能恢复暂停、阻塞或已结束的工作。", {
    workId: str, revision: { type: "integer", minimum: 1 }, action: { type: "string", enum: actionNames }, title: { type: "string", maxLength: 200 },
    instruction: { type: "string", maxLength: 6000 }, constraints: requirementList, acceptanceCriteria: requirementList, reason: { type: "string", maxLength: 1000 }, nextReviewAt: { type: "string", description: "包含时区的 ISO 时间" }, evidence: { type: "string", maxLength: 4000 },
  }, ["workId", "revision", "action"]),
];
const fail = (code: string, message: string, status = 400): never => { throw new HttpError(status, message, code); };
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail("WORK_INVALID_INPUT", "工作参数必须是对象");
  return value as Record<string, unknown>;
}
function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) return fail("WORK_INVALID_INPUT", `${name} 无效或过长`);
  return value.trim();
}
function requirements(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length > 12) return fail("WORK_INVALID_INPUT", `${name} 必须是最多12条的数组`);
  const items = Array.from(value, item => text(item, name, 1000));
  if (value.reduce((total: number, item: string) => total + item.length, 0) > 6000) return fail("WORK_INVALID_INPUT", `${name} 合计不能超过6000字符`);
  return items;
}
function time(value: unknown): string {
  if ((typeof value !== "number" && typeof value !== "string") || (typeof value === "string" && !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value))) return fail("WORK_INVALID_INPUT", "检查时间须包含时区");
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return fail("WORK_INVALID_INPUT", "检查时间无效");
  try { return new Date(ms).toISOString(); } catch { return fail("WORK_INVALID_INPUT", "检查时间无效"); }
}
function matches(item: AgentWorkItem, scope: AgentWorkScope): boolean { return item.ownerId === scope.ownerId && item.agentId === scope.agentId && item.conversationId === scope.conversationId; }
const copy = <T>(value: T): T => cloneStateValue(value);
const WORK_STATUSES = new Set(["active", "waiting", "paused", "blocked", "completed", "cancelled"]);
const TASK_STATUSES = new Set(["queued", "running", "completed", "failed", "cancelled"]);
const recordObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const validPositiveInt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const chars = (value: string) => Array.from(value);
const preview = (value: string, max: number) => chars(value).slice(0, max).join("");
const version = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function taskRecords(value: unknown): AgentWorkTaskRecord[] {
  return Array.isArray(value) ? value.filter((task): task is AgentWorkTaskRecord => recordObject(task) && typeof task.taskId === "string" && !!task.taskId && task.taskId.length <= 200 && validPositiveInt(task.step) && typeof task.status === "string" && TASK_STATUSES.has(task.status) && (task.result === undefined || typeof task.result === "string") && (task.error === undefined || typeof task.error === "string")) : [];
}
function taskReference(workId: string, task: AgentWorkTaskRecord) {
  return {
    taskId: task.taskId, step: task.step, status: task.status,
    resultPreview: task.result === undefined ? undefined : preview(task.result, 240), errorPreview: task.error === undefined ? undefined : preview(task.error, 160),
    resultChars: chars(task.result ?? "").length, errorChars: chars(task.error ?? "").length,
    contentVersion: version([workId, task.taskId, task.step, task.status, task.result ?? null, task.error ?? null]),
  };
}
export interface CompactAgentWork {
  id: string; title: string; status: AgentWorkStatus; revision: number; step: number;
  instruction?: string; reason?: string; lastOutcome?: string; completionEvidence?: string;
  constraints?: string[]; acceptanceCriteria?: string[];
  fieldRefs?: Partial<Record<(typeof requirementFields)[number], { workId: string; field: string; contentVersion: string; readTool: "read_work_result"; itemCount: number }>>;
  createdAt?: string; updatedAt?: string; nextReviewAt?: string; activeTaskId?: string; lastTaskId?: string;
  sourceMessageId?: string; scheduleId?: string; connectorId?: string;
  attempts?: number; pendingStep: boolean; taskCount: number; truncatedFields: string[];
  latestTask?: ReturnType<typeof taskReference>;
  progressCheckpoint?: { runId: string; savedAt: string; reason: string; summary: string; readTool: 'read_work_result'; field: 'progressCheckpoint' };
}
/** Prompt projection only. Callers must supply already authorized work; no owner fields or history are projected. */
export function compactWork(value: unknown): CompactAgentWork | undefined {
  if (!recordObject(value) || typeof value.id !== "string" || !value.id || value.id.length > 200 || typeof value.title !== "string" || !value.title.trim() || typeof value.status !== "string" || !WORK_STATUSES.has(value.status) || !validPositiveInt(value.revision) || !validPositiveInt(value.step)) return undefined;
  const tasks = taskRecords(value.taskHistory).filter(task => task.step <= (value.step as number)).sort((a, b) => b.step - a.step || a.taskId.localeCompare(b.taskId));
  const latest = tasks.find(task => task.taskId === value.activeTaskId) ?? tasks[0];
  const view: CompactAgentWork = {
    id: value.id, title: preview(value.title, 200), status: value.status as AgentWorkStatus, revision: value.revision, step: value.step,
    pendingStep: typeof value.pendingStepKey === "string" && !!value.pendingStepKey && !tasks.some(task => task.step === value.step && TASK_TERMINAL.has(task.status)), taskCount: tasks.length, truncatedFields: [],
    ...(latest ? { latestTask: taskReference(value.id, latest) } : {}),
  };
  for (const field of requirementFields) {
    const items = value[field];
    if (!Array.isArray(items) || items.length > 12 || Array.from(items).some(item => typeof item !== "string" || !item.trim() || item.length > 1000 || item.includes("\0")) || items.reduce((length: number, item: string) => length + item.length, 0) > 6000) continue;
    view[field] = items.slice(0, 4).map(item => preview(item, 120));
    (view.fieldRefs ??= {})[field] = { workId: value.id, field, contentVersion: version([value.id, field, JSON.stringify(items)]), readTool: "read_work_result", itemCount: items.length };
    if (items.length > 4 || items.some(item => chars(item).length > 120)) view.truncatedFields.push(field);
  }
  for (const [key, max] of [["instruction", 1000], ["reason", 240], ["lastOutcome", 320], ["completionEvidence", 320]] as const) {
    if (typeof value[key] !== "string") continue;
    view[key] = preview(value[key], max);
    if (chars(value[key]).length > max) view.truncatedFields.push(key);
  }
  for (const key of ["createdAt", "updatedAt", "nextReviewAt", "activeTaskId", "lastTaskId", "sourceMessageId", "scheduleId", "connectorId"] as const)
    if (typeof value[key] === "string" && value[key].length <= 200) view[key] = value[key];
  if (Number.isSafeInteger(value.attempts) && (value.attempts as number) >= 0) view.attempts = value.attempts as number;
  if (recordObject(value.progressCheckpoint) && typeof value.progressCheckpoint.summary === 'string') {
    const checkpoint = value.progressCheckpoint;
    view.progressCheckpoint = { runId: String(checkpoint.runId), savedAt: String(checkpoint.savedAt), reason: String(checkpoint.reason), summary: preview(checkpoint.summary as string, 240), readTool: 'read_work_result', field: 'progressCheckpoint' };
  }
  return view;
}
function directoryEntries(value: unknown, currentWorkId?: string) {
  // The directory never needs result references: avoid hashing large task bodies just to list titles.
  return (Array.isArray(value) ? value : []).map(item => compactWork(recordObject(item) ? { ...item, taskHistory: undefined } : item)).filter((item): item is CompactAgentWork => !!item)
    .sort((a, b) => Number(b.id === currentWorkId) - Number(a.id === currentWorkId) || Number(TERMINAL.has(a.status)) - Number(TERMINAL.has(b.status)) || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.id.localeCompare(b.id))
    .map(item => ({ id: item.id, title: item.title, status: item.status, revision: item.revision, step: item.step,
      ...(item.id === currentWorkId ? { current: true } : {}), nextReviewAt: item.nextReviewAt,
      reason: item.reason === undefined ? undefined : preview(item.reason, 120), activeTaskId: item.activeTaskId,
      lastTaskId: item.lastTaskId, lastOutcome: item.lastOutcome === undefined ? undefined : preview(item.lastOutcome, 160),
    }));
}
/** Bounded first page for provider context; list_work can retrieve the remaining authorized directory. */
export function workDirectory(items: unknown, currentWorkId?: string) {
  const entries = directoryEntries(items, currentWorkId), limit = 10;
  return { items: entries.slice(0, limit), total: entries.length, offset: 0, limit, nextOffset: entries.length > limit ? limit : null, eof: entries.length <= limit,
    contentVersion: version(entries), ...(currentWorkId ? { currentWorkId } : {}) };
}
function page(args: Record<string, unknown>, total: number, contentVersion: string, defaultLimit: number, maxLimit: number) {
  const offset = args.offset ?? 0, limit = args.limit ?? defaultLimit;
  if (!Number.isSafeInteger(offset) || (offset as number) < 0 || !Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > maxLimit) fail("WORK_INVALID_CURSOR", `分页 offset 必须是非负整数，limit 必须是 1 到 ${maxLimit} 的整数`);
  if (args.contentVersion !== undefined && (typeof args.contentVersion !== "string" || !/^[a-f0-9]{64}$/.test(args.contentVersion))) fail("WORK_INVALID_CURSOR", "内容版本无效");
  if ((offset as number) > 0 && args.contentVersion === undefined) fail("WORK_CURSOR_VERSION_REQUIRED", "继续分页时请带上上一页的 contentVersion");
  if (args.contentVersion !== undefined && args.contentVersion !== contentVersion) fail("WORK_CONTENT_CHANGED", "所读内容已变化，请从 offset 0 重新读取", 409);
  if ((offset as number) > total) fail("WORK_INVALID_CURSOR", "分页位置超过内容末尾");
  const next = Math.min(total, (offset as number) + (limit as number));
  return { offset: offset as number, limit: limit as number, total, nextOffset: next < total ? next : null, eof: next === total, contentVersion };
}
function onlyArgs(args: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(args).some(key => !allowed.includes(key))) fail("WORK_INVALID_INPUT", "工作读取参数无效");
}

export function createAgentWorkService(options: { state(): AgentWorkState; commit(): void; now?: () => number }) {
  const now = options.now ?? Date.now;
  const stamp = () => new Date(now()).toISOString();
  function scopeCheck(scope: AgentWorkScope) {
    if (!scope.ownerId || !scope.agentId || !scope.conversationId) fail("WORK_PRIVATE_CHAT_REQUIRED", "工作仅限主人与本伙伴的私聊", 403);
  }
  function get(id: string, scope: AgentWorkScope): AgentWorkItem {
    scopeCheck(scope);
    const item = options.state().items.find(item => item.id === id && matches(item, scope));
    if (!item) return fail("WORK_NOT_FOUND", "工作不存在", 404);
    return item;
  }
  function persist(change: (state: AgentWorkState) => void) {
    const previous = copy(options.state());
    try { change(options.state()); options.commit(); }
    catch (error) { Object.assign(options.state(), previous); throw error; }
  }
  function changed(item: AgentWorkItem) { item.revision++; item.updatedAt = stamp(); }
  function clearSourcePause(item: AgentWorkItem) { delete item.sourcePaused; delete item.sourcePauseState; }
  function passiveCheck(item: AgentWorkItem, scope: AgentWorkScope, action: string) {
    if (!scope.passive) return;
    if (!["active", "waiting"].includes(item.status) || !["advance", "wait", "block", "complete", "review", "claim"].includes(action))
      fail("WORK_PASSIVE_RESTRICTED", "被动事件只能推进现有进行中工作，不能编辑、恢复或重新开启工作", 403);
  }
  function create(input: AgentWorkCreateInput, scope: AgentWorkScope): AgentWorkItem {
    scopeCheck(scope);
    if (scope.passive) fail("WORK_PASSIVE_RESTRICTED", "被动事件不能自行创建新工作", 403);
    const sourceKey = text(scope.sourceKey, "真实请求来源", 500);
    const existing = options.state().items.find(item => matches(item, scope) && item.sourceKey === sourceKey);
    if (existing) return copy(existing);
    const args = object(input);
    if (Object.keys(args).some(key => !["title", "instruction", ...requirementFields].includes(key))) fail("WORK_INVALID_INPUT", "工作绑定来源只能由协调层提供");
    if (options.state().items.filter(item => item.ownerId === scope.ownerId && !TERMINAL.has(item.status)).length >= 100 || options.state().items.length >= 10_000) fail("WORK_LIMIT", "持久工作数量已达上限，请先结束不再需要的事项", 429);
    const item: AgentWorkItem = {
      id: randomUUID(), ownerId: scope.ownerId, agentId: scope.agentId, conversationId: scope.conversationId, sourceKey,
      title: text(args.title, "标题", 200), instruction: text(args.instruction, "工作要求", 6000), status: "active", revision: 1, createdAt: stamp(), updatedAt: stamp(), nextReviewAt: stamp(), step: 1, taskHistory: [], attempts: 0,
      ...(args.constraints === undefined ? {} : { constraints: requirements(args.constraints, "约束") }),
      ...(args.acceptanceCriteria === undefined ? {} : { acceptanceCriteria: requirements(args.acceptanceCriteria, "验收条件") }),
      ...(scope.privateOnly ? { privateOnly: true } : {}),
      ...(scope.sourceMessageId ? { sourceMessageId: text(scope.sourceMessageId, "消息来源", 200) } : {}),
      ...(scope.scheduleId ? { scheduleId: text(scope.scheduleId, "定时任务", 200) } : {}),
      ...(scope.connectorId ? { connectorId: text(scope.connectorId, "连接器", 200) } : {}),
    };
    persist(state => { state.items.push(item); }); return copy(item);
  }
  function update(id: string, input: AgentWorkUpdateInput, scope: AgentWorkScope): AgentWorkItem {
    const item = get(id, scope), args = object(input);
    if (Object.keys(args).some(key => !["revision", "action", "title", "instruction", "reason", "nextReviewAt", "evidence", ...requirementFields].includes(key)) || !actionNames.includes(input.action)) fail("WORK_INVALID_INPUT", "工作更新参数无效");
    if (!Number.isSafeInteger(input.revision) || input.revision !== item.revision) fail("WORK_REVISION_CONFLICT", "工作已有更新，请重新读取后再修改", 409);
    passiveCheck(item, scope, input.action);
    const changesRequirements = input.constraints !== undefined || input.acceptanceCriteria !== undefined;
    if (changesRequirements && scope.passive) fail("WORK_PASSIVE_RESTRICTED", "被动事件不能修改委托约束或验收条件", 403);
    if (changesRequirements && input.action !== "edit") fail("WORK_INVALID_INPUT", "修改约束或验收条件需要 edit 操作");
    if (TERMINAL.has(item.status)) fail("WORK_TERMINAL", "这件工作已经结束；新的委托请新建工作", 409);
    const reason = input.reason === undefined ? undefined : text(input.reason, "原因", 1000);
    const nextReviewAt = input.nextReviewAt === undefined ? undefined : time(input.nextReviewAt);
    if (["advance", "complete"].includes(input.action) && item.activeTaskId) fail("WORK_TASK_ACTIVE", "当前步骤仍有后台任务，先等待或取消该任务", 409);
    if (input.action === "advance" && !["active", "waiting"].includes(item.status)) fail("WORK_NOT_ACTIVE", "请由主人恢复工作后再推进下一步", 409);
    if (["advance", "complete"].includes(input.action) && item.pendingStepKey && !item.taskHistory.some(record => record.step === item.step && TASK_TERMINAL.has(record.status))) fail("WORK_STEP_PENDING", "当前步骤已领取但尚未确认后台任务，不能跳过这次提交", 409);
    if (input.action === "wait" && !nextReviewAt && !item.connectorId && !item.scheduleId) fail("WORK_WAIT_TARGET_REQUIRED", "等待需要下一次检查时间或已绑定的连接器/定时任务");
    if (input.action === "block" && !reason) fail("WORK_REASON_REQUIRED", "阻塞工作需要说明原因");
    const evidence = input.action === "complete" ? text(input.evidence, "完成证据", 4000) : undefined;
    const title = input.title === undefined ? undefined : text(input.title, "标题", 200);
    const instruction = input.instruction === undefined ? undefined : text(input.instruction, "工作要求", 6000);
    const constraints = input.constraints === undefined ? undefined : requirements(input.constraints, "约束");
    const acceptanceCriteria = input.acceptanceCriteria === undefined ? undefined : requirements(input.acceptanceCriteria, "验收条件");
    if (input.action === "edit" && title === undefined && instruction === undefined && !changesRequirements) fail("WORK_INVALID_INPUT", "请提供要修改的标题、要求、约束或验收条件");
    if (input.action === "edit" && (instruction !== undefined || changesRequirements) && item.activeTaskId) fail("WORK_TASK_ACTIVE", "后台任务进行中时不能修改其工作要求", 409);
    persist(() => {
      const live = get(id, scope); if (reason !== undefined) live.reason = reason;
      if (input.action === "pause" && live.sourcePaused && reason === undefined) live.reason = "已由你暂停。";
      if (input.action !== "edit") clearSourcePause(live);
      switch (input.action) {
        case "edit":
          if (title !== undefined) live.title = title;
          if (instruction !== undefined) live.instruction = instruction;
          if (constraints !== undefined) live.constraints = constraints;
          if (acceptanceCriteria !== undefined) live.acceptanceCriteria = acceptanceCriteria;
          break;
        case "pause": live.status = "paused"; delete live.nextReviewAt; break;
        case "resume": live.status = "active"; live.attempts = 0; live.nextReviewAt = stamp(); live.reason = live.taskHistory.some(task => task.step === live.step && TASK_TERMINAL.has(task.status)) ? "上一步已结束，接下来会检查并继续下一步。" : "已恢复，将继续跟进。"; break;
        case "wait": live.status = "waiting"; if (nextReviewAt) live.nextReviewAt = nextReviewAt; else delete live.nextReviewAt; break;
        case "block": live.status = "blocked"; delete live.nextReviewAt; break;
        case "advance": live.step++; delete live.pendingStepKey; delete live.pendingNotificationMode; live.status = "active"; live.nextReviewAt = stamp(); break;
        case "complete": live.status = "completed"; live.completionEvidence = evidence; delete live.nextReviewAt; break;
        case "cancel": live.status = "cancelled"; delete live.nextReviewAt; break;
      }
      changed(live);
    }); return copy(get(id, scope));
  }
  return {
    create, update,
    /** Only the owner's HTTP checkbox can undo completion; never exposed as a model tool. */
    reopenCompleted(id: string, revision: number, scope: AgentWorkScope): AgentWorkItem {
      const item = get(id, scope);
      if (scope.passive) fail("WORK_PASSIVE_RESTRICTED", "只有主人可以恢复已完成的目标", 403);
      if (!Number.isSafeInteger(revision) || revision !== item.revision) fail("WORK_REVISION_CONFLICT", "工作已有更新，请重新读取后再修改", 409);
      if (item.status !== 'completed') fail("WORK_NOT_COMPLETED", "只有已完成的目标可以恢复", 409);
      persist(() => {
        const live = get(id, scope);
        live.status = 'active'; live.attempts = 0; live.nextReviewAt = stamp();
        live.reason = '已由你恢复，将继续跟进。';
        delete live.completionEvidence;
        clearSourcePause(live); changed(live);
      });
      return copy(get(id, scope));
    },
    /** Call after checking a bound source, then cancel any active task while paused.
     * Recovery waits for task settlement; invoke again on subsequent coordinator ticks. */
    reconcileSource(id: string, scope: AgentWorkScope, issue?: string, settlement: { noPendingTask?: boolean } = {}): AgentWorkItem {
      const item = get(id, scope);
      const reason = issue === undefined ? undefined : text(issue, "来源状态", 1000);
      if (!needsWorkSourceReconciliation(item, reason, settlement)) return copy(item);
      if (issue !== undefined) {
        persist(() => {
          const live = get(id, scope);
          if (live.status === "active" || live.status === "waiting") live.sourcePauseState = { status: live.status, nextReviewAt: live.nextReviewAt, reason: live.reason };
          live.sourcePaused = true; live.status = "paused"; live.reason = reason; delete live.nextReviewAt; changed(live);
        });
        return copy(get(id, scope));
      }
      // Only the coordinator can attest that PG has no matching task and no
      // submission is still in flight. Keep the original key for the next retry.
      persist(() => {
        const live = get(id, scope), previous = live.sourcePauseState;
        if (live.attempts >= MAX_FAILURES) {
          live.status = "blocked"; live.reason = "连续三次后台步骤失败，已停止自动重试"; delete live.nextReviewAt;
        } else {
          live.status = previous?.status ?? "active";
          if (previous?.nextReviewAt) live.nextReviewAt = previous.nextReviewAt;
          else if (live.status === "active") live.nextReviewAt = stamp();
          else delete live.nextReviewAt;
          if (previous?.reason) live.reason = previous.reason;
          else live.reason = "来源已恢复，将继续跟进。";
        }
        clearSourcePause(live); changed(live);
      });
      return copy(get(id, scope));
    },
    definitions(readOnly = false) { return TOOLS.filter(tool => !readOnly || ["list_work", "get_work", "read_work_result"].includes(tool.function.name)); },
    resolve(id: string, scope: AgentWorkScope): AgentWorkItem | undefined {
      scopeCheck(scope);
      const item = options.state().items.find(item => item.id === id && matches(item, scope));
      return item ? copy(item) : undefined;
    },
    forScope(scope: AgentWorkScope) { scopeCheck(scope); return options.state().items.filter(item => matches(item, scope)).map(copy); },
    due(scope?: AgentWorkScope) {
      if (scope) scopeCheck(scope);
      return options.state().items.filter(item => (!scope || matches(item, scope)) && ["active", "waiting"].includes(item.status) && !item.activeTaskId &&
        (item.nextReviewAt ? Date.parse(item.nextReviewAt) <= now() : item.status === "active")).map(copy);
    },
    claimStep(id: string, scope: AgentWorkScope, notificationMode: "proactive" | "requested" = "requested"): AgentWorkStepClaim | undefined {
      const item = get(id, scope);
      if (item.status !== "active") return undefined;
      passiveCheck(item, scope, "claim");
      if (item.taskHistory.some(record => record.step === item.step && TASK_TERMINAL.has(record.status))) return undefined;
      if (!item.pendingStepKey) persist(() => { const live = get(id, scope); live.pendingStepKey = `work:${live.id}:step:${live.step}`; live.pendingNotificationMode = notificationMode; changed(live); });
      const live = get(id, scope);
      return { workId: id, step: live.step, stepKey: live.pendingStepKey!, taskId: live.activeTaskId, work: copy(live) };
    },
    linkTask(id: string, scope: AgentWorkScope, input: { stepKey: string; taskId: string; notificationMode?: "proactive" | "requested" }): AgentWorkItem {
      const item = get(id, scope), taskId = text(input.taskId, "后台任务", 200);
      if (!item.pendingStepKey || input.stepKey !== item.pendingStepKey) fail("WORK_STEP_CONFLICT", "后台任务不属于当前已领取步骤", 409);
      if (item.activeTaskId && item.activeTaskId !== taskId) fail("WORK_TASK_ACTIVE", "当前步骤已经绑定其他后台任务", 409);
      const existing = item.taskHistory.find(record => record.taskId === taskId);
      if (existing) { if (existing.step !== item.step) fail("WORK_TASK_CONFLICT", "后台任务已属于另一个步骤", 409); return copy(item); }
      if (item.taskHistory.some(record => record.step === item.step)) fail("WORK_STEP_CONFLICT", "同一步骤不能绑定第二个后台任务", 409);
      persist(() => {
        const live = get(id, scope); live.activeTaskId = taskId; live.lastTaskId = taskId;
        live.taskHistory.push({ taskId, step: live.step, status: "queued", notificationMode: live.pendingNotificationMode ?? input.notificationMode }); live.taskHistory = live.taskHistory.slice(-MAX_HISTORY); changed(live);
      }); return copy(get(id, scope));
    },
    recordTaskResult(id: string, scope: AgentWorkScope, input: AgentWorkTaskResult): AgentWorkItem {
      const item = get(id, scope), record = item.taskHistory.find(record => record.taskId === input.taskId);
      if (!record) return fail("WORK_TASK_NOT_FOUND", "后台结果不属于这件工作的已绑定步骤", 404);
      if (input.stepKey !== `work:${id}:step:${record.step}`) fail("WORK_TASK_NOT_FOUND", "后台结果不属于这件工作的已绑定步骤", 404);
      if (!TASK_TERMINAL.has(input.status)) fail("WORK_INVALID_INPUT", "只接受已结束的后台任务结果");
      if (TASK_TERMINAL.has(record.status)) return copy(item);
      for (const value of [input.result, input.error]) {
        if (value !== undefined && typeof value !== "string") fail("WORK_INVALID_INPUT", "后台结果必须是文本");
        if (value !== undefined && value.length > MAX_RESULT_CHARS) fail("WORK_RESULT_TOO_LARGE", "后台结果超过 2000000 字符，请将正文保存在文件后返回摘要和文件引用", 413);
      }
      const result = input.result, error = input.error;
      const eventId = input.eventId === undefined ? `task:${input.taskId}:${input.status}` : text(input.eventId, "事件", 300);
      persist(() => {
        const live = get(id, scope), task = live.taskHistory.find(task => task.taskId === input.taskId)!;
        task.status = input.status; task.result = result; task.error = error;
        // Historical callbacks can update their own audit record, never the current step's state or review clock.
        if (task.step !== live.step) { changed(live); return; }
        if (live.activeTaskId === input.taskId) delete live.activeTaskId;
        live.lastTaskId = input.taskId; live.lastEventId = eventId;
        live.lastOutcome = preview(input.status === "completed" ? (result || "当前后台步骤已完成，等待评估整个工作") : (error || "当前后台步骤未完成"), 2000);
        live.attempts = input.status === "completed" ? 0 : input.status === "failed" ? Math.min(MAX_FAILURES, live.attempts + 1) : live.attempts;
        // A late task callback is still recorded, but cannot revive paused/blocked/terminal owner decisions.
        if (["active", "waiting"].includes(live.status)) {
          if (live.attempts >= MAX_FAILURES || input.status === "cancelled") {
            live.status = "blocked"; live.reason = input.status === "cancelled" ? "关联后台任务已取消，需要主人决定下一步" : "连续三次后台步骤失败，已停止自动重试"; delete live.nextReviewAt;
          } else { live.status = "waiting"; live.nextReviewAt = stamp(); live.reason = "后台步骤已结束，等待根据结果决定下一步"; }
        }
        changed(live);
      }); return copy(get(id, scope));
    },
    saveCheckpoint(id: string, scope: AgentWorkScope, runId: string, checkpoint: AgentProgressCheckpoint): AgentWorkItem {
      const item = get(id, scope);
      if (TERMINAL.has(item.status) || item.status === 'paused' || item.status === 'blocked') return copy(item);
      persist(() => {
        const live = get(id, scope);
        live.progressCheckpoint = { ...copy(checkpoint), runId, savedAt: stamp() };
        live.lastOutcome = checkpoint.summary;
        if (checkpoint.reason === 'no_progress' && !live.activeTaskId) {
          live.status = 'waiting'; live.nextReviewAt = new Date(now() + 21_600_000).toISOString();
        }
        changed(live);
      });
      return copy(get(id, scope));
    },
    touchReview(id: string, scope: AgentWorkScope, input: { eventId: string; outcome: string; nextReviewAt: string | number }): AgentWorkItem {
      const item = get(id, scope); passiveCheck(item, scope, "review");
      if (!['active', 'waiting'].includes(item.status)) return copy(item);
      const eventId = text(input.eventId, "事件", 300), outcome = text(input.outcome, "检查结果", 2000), nextReviewAt = time(input.nextReviewAt);
      if (item.lastEventId === eventId) return copy(item);
      persist(() => { const live = get(id, scope); live.lastEventId = eventId; live.lastOutcome = outcome; live.nextReviewAt = nextReviewAt; changed(live); });
      return copy(get(id, scope));
    },
    execute(name: string, value: unknown, scope: AgentWorkScope): Record<string, unknown> {
      try {
        scopeCheck(scope);
        const args = object(value ?? {});
        if (name === "list_work") {
          onlyArgs(args, ["offset", "limit", "contentVersion", "currentWorkId"]);
          const currentWorkId = args.currentWorkId === undefined ? undefined : get(text(args.currentWorkId, "工作", 200), scope).id;
          const entries = directoryEntries(options.state().items.filter(item => matches(item, scope)), currentWorkId);
          const pagination = page(args, entries.length, version(entries), 10, 20);
          return { ...pagination, ...(currentWorkId ? { currentWorkId } : {}), items: entries.slice(pagination.offset, pagination.offset + pagination.limit) };
        }
        if (name === "get_work") {
          onlyArgs(args, ["workId"]);
          return { work: compactWork(get(text(args.workId, "工作", 200), scope)) };
        }
        if (name === "read_work_result") {
          onlyArgs(args, ["workId", "taskId", "field", "offset", "limit", "contentVersion"]);
          const work = get(text(args.workId, "工作", 200), scope);
          if (args.taskId === undefined && args.field === undefined) {
            const tasks = [...work.taskHistory].sort((a, b) => b.step - a.step || a.taskId.localeCompare(b.taskId)).map(task => taskReference(work.id, task));
            const pagination = page(args, tasks.length, version(tasks), 10, 20);
            return { workId: work.id, revision: work.revision, workStatus: work.status, currentStep: work.step,
              retainedHistoryOnly: true, historyRetentionLimit: MAX_HISTORY, ...pagination,
              items: tasks.slice(pagination.offset, pagination.offset + pagination.limit) };
          }
          let field: string, content: string, contentVersion: string;
          let task: AgentWorkTaskRecord | undefined;
          if (args.taskId !== undefined) {
            const taskId = text(args.taskId, "后台任务", 200);
            task = work.taskHistory.find(task => task.taskId === taskId);
            if (!task) return fail("WORK_TASK_NOT_FOUND", "后台结果不属于这件工作的已保留步骤", 404);
            field = args.field === undefined ? (task.result === undefined && task.error !== undefined ? "error" : "result") : String(args.field);
            if (field !== "result" && field !== "error") fail("WORK_INVALID_INPUT", "后台任务仅支持 result 或 error 字段");
            content = task[field as "result" | "error"] ?? "";
            contentVersion = taskReference(work.id, task).contentVersion;
          } else {
            if (typeof args.field !== "string" || !["instruction", "completionEvidence", "lastOutcome", "reason", "progressCheckpoint", ...requirementFields].includes(args.field)) fail("WORK_INVALID_INPUT", "工作原文字段无效");
            field = args.field as string;
            content = field === 'progressCheckpoint' ? JSON.stringify(work.progressCheckpoint ?? null) : field === "constraints" || field === "acceptanceCriteria" ? JSON.stringify(work[field] ?? []) : work[field as "instruction" | "completionEvidence" | "lastOutcome" | "reason"] ?? "";
            contentVersion = version([work.id, field, content]);
          }
          const codepoints = chars(content), pagination = page(args, codepoints.length, contentVersion, 4000, 8000);
          return { workId: work.id, revision: work.revision, workStatus: work.status, currentStep: work.step,
            ...(task ? { taskId: task.taskId, step: task.step, taskStatus: task.status } : {}), field, offsetUnit: "unicode-codepoints",
            ...pagination, content: codepoints.slice(pagination.offset, pagination.offset + pagination.limit).join("") };
        }
        if (name === "create_work") return { work: compactWork(create(args as unknown as AgentWorkCreateInput, scope)), saved: true, requiresApproval: false };
        if (name === "update_work") {
          const { workId, ...input } = args;
          return { work: compactWork(update(text(workId, "工作", 200), input as unknown as AgentWorkUpdateInput, scope)), saved: true, requiresApproval: false };
        }
        return { error: "未知工作工具", code: "WORK_TOOL_NOT_FOUND" };
      } catch (error) {
        if (error instanceof HttpError) return { error: error.message, code: error.code };
        return { error: "工作状态未能保存，请稍后重新读取。", code: "WORK_UNAVAILABLE" };
      }
    },
  };
}
export type AgentWorkService = ReturnType<typeof createAgentWorkService>;
