import type { AgentAvatarActivity, AgentAvatarEvent } from "../src/avatar-types.js";
import { AVATAR_STATES } from "../src/avatar-types.js";
import type { AgentStatusActivity } from "../src/agent-status-types.js";
import type { Message } from "../src/types.js";

/** Bounded, disposable worker presentation state. Never grants authorization. */
export interface TransientState {
  activities: AgentAvatarActivity[];
  scheduledActivities: AgentAvatarActivity[];
  events: AgentAvatarEvent[];
  drafts: Message[];
  sources: Array<[string, string]>;
  scheduledRunOwners: Array<[string, string]>;
  status: AgentStatusActivity[];
}
export const emptyTransientState = (): TransientState => ({ activities: [], scheduledActivities: [], events: [], drafts: [], sources: [], scheduledRunOwners: [], status: [] });
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, maximum = 500): value is string => typeof value === "string" && value.length > 0 && value.length <= maximum;
const date = (value: unknown): value is string => text(value, 40) && Number.isFinite(Date.parse(value));
const phases = new Set(["queued", "thinking", "tool", "responding", "running", "waiting", "waiting_approval", "waiting_input", "paused", "blocked", "completed", "failed", "cancelled"]);
const sources = new Set(["chat", "background", "subtask", "schedule", "heartbeat", "connector", "reaction", "task_completed", "work", "approval", "document", "browser"]);

/** Validate Redis data and explicitly select fields before exposing any DTO. */
export function parseTransientState(input: unknown): TransientState | undefined {
  if (!record(input)) return;
  const rows = (key: keyof TransientState, maximum: number): unknown[] => Array.isArray(input[key]) && input[key].length <= maximum ? input[key] : [];
  const activity = (value: unknown): AgentAvatarActivity[] => {
    if (!record(value) || !text(value.conversationId) || !text(value.principalId) || !text(value.runId) || !["queued", "thinking", "tool", "responding"].includes(String(value.phase)) || !date(value.updatedAt)) return [];
    return [{ conversationId: value.conversationId, principalId: value.principalId, runId: value.runId, phase: value.phase as AgentAvatarActivity["phase"], updatedAt: value.updatedAt }];
  };
  const pairs = (key: "sources" | "scheduledRunOwners") => rows(key, 256).flatMap(value => Array.isArray(value) && value.length === 2 && value.every(item => text(item)) ? [[value[0], value[1]] as [string, string]] : []);
  return {
    activities: rows("activities", 128).flatMap(activity), scheduledActivities: rows("scheduledActivities", 128).flatMap(activity),
    sources: pairs("sources"), scheduledRunOwners: pairs("scheduledRunOwners"),
    events: rows("events", 128).flatMap(value => {
      if (!record(value) || !["id", "conversationId", "principalId", "runId"].every(key => text(value[key])) || !["expression", "completed", "failed", "cancelled", "notify"].includes(String(value.type)) || !date(value.createdAt) || !date(value.expiresAt) || Date.parse(value.expiresAt) < Date.now() || Date.parse(value.expiresAt) > Date.now() + 60_000 || value.state !== undefined && !AVATAR_STATES.includes(value.state as never)) return [];
      return [{ id: value.id as string, conversationId: value.conversationId as string, principalId: value.principalId as string, runId: value.runId as string, type: value.type as AgentAvatarEvent["type"], ...(value.state ? { state: value.state as AgentAvatarEvent["state"] } : {}), createdAt: value.createdAt, expiresAt: value.expiresAt }];
    }),
    drafts: rows("drafts", 32).flatMap(value => {
      if (!record(value) || !["id", "conversationId", "senderId", "replyToId"].every(key => text(value[key])) || !text(value.text, 8000) || !date(value.createdAt) || value.generating !== true) return [];
      return [{ id: value.id as string, conversationId: value.conversationId as string, senderId: value.senderId as string, replyToId: value.replyToId as string, text: value.text, createdAt: value.createdAt, generating: true, reactions: {} }];
    }),
    status: rows("status", 64).flatMap(value => {
      if (!record(value) || !["id", "principalId", "conversationId"].every(key => text(value[key])) || !sources.has(String(value.source)) || !phases.has(String(value.phase)) || !date(value.startedAt) || !date(value.updatedAt) || !Array.isArray(value.tools) || value.tools.length > 8) return [];
      const tools = value.tools.flatMap(tool => {
        if (!record(tool) || !text(tool.id) || !text(tool.name, 200) || !["running", "completed", "failed", "cancelled"].includes(String(tool.status)) || !date(tool.startedAt) || tool.finishedAt !== undefined && !date(tool.finishedAt)) return [];
        return [{ id: tool.id, name: tool.name, status: tool.status as AgentStatusActivity["tools"][number]["status"], startedAt: tool.startedAt, ...(tool.finishedAt ? { finishedAt: tool.finishedAt as string } : {}) }];
      });
      return [{ id: value.id as string, principalId: value.principalId as string, conversationId: value.conversationId as string, source: value.source as AgentStatusActivity["source"], phase: value.phase as AgentStatusActivity["phase"], startedAt: value.startedAt, updatedAt: value.updatedAt, ...(text(value.title, 200) ? { title: value.title } : {}), ...(text(value.toolName, 200) ? { toolName: value.toolName } : {}), tools }];
    }),
  };
}
