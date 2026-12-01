import type { DeliverableFileMetadata } from './deliverable-file-types';
/** Private bot workspace. Returned only to the bot's authenticated owner. */
export interface AgentIdentity {
  mainPrompt: string;
  soul: string;
  memory: string;
  revision: number;
  updatedAt: string;
  memoryUpdatedAt: string | null;
}
export type AgentActivityStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "waiting_approval";
export interface AgentActivityRecord {
  id: string;
  agentId: string;
  kind: "run" | "tool" | "identity" | "memory" | "schedule";
  title: string;
  summary: string;
  status: AgentActivityStatus;
  createdAt: string;
  updatedAt: string;
  runId?: string;
  conversationId?: string;
  toolName?: string;
}
export type AgentScheduleSpec =
  | { kind: "once"; runAt: string; timezone: string }
  | { kind: "daily"; time: string; timezone: string }
  | { kind: "interval"; minutes: number; timezone: string };
export interface AgentScheduleInput {
  title: string;
  prompt: string;
  schedule: AgentScheduleSpec;
}
export interface AgentSchedule extends AgentScheduleInput {
  id: string;
  agentId: string;
  /** Original owner request, bound by the server for durable creation deduplication. */
  sourceMessageId?: string;
  status: "active" | "paused" | "completed";
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: "completed" | "failed" | "cancelled" | null;
  createdAt: string;
  updatedAt: string;
  revision: number;
  running: boolean;
}
export interface AgentApproval {
  id: string;
  agentId: string;
  kind: "create_schedule";
  title: string;
  summary: string;
  status: "pending" | "approved" | "rejected" | "expired";
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  proposal: AgentScheduleInput;
  scheduleId?: string;
  runId?: string;
}
export interface AgentWorkspace {
  agentId: string;
  identity: AgentIdentity;
  activities: AgentActivityRecord[];
  approvals: AgentApproval[];
  schedules: AgentSchedule[];
  files?: AgentWorkspaceFile[];
  artifacts?: import("./artifact-types").AgentArtifact[];
  plan?: AgentPlan;
  capabilities?: AgentToolCapability[];
}
export interface AgentWorkspaceFile extends DeliverableFileMetadata {
  writerScope?: string;
  id: string;
  name: string;
  content: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
export interface AgentPlan {
  title: string;
  steps: { title: string; status: "pending" | "in_progress" | "completed" }[];
  revision: number;
  updatedAt: string;
}
export interface AgentToolCapability {
  name: string;
  label: string;
  description: string;
  available: boolean;
  reason?: string;
  execution: "shared" | "ephemeral-container";
}
export interface AgentIdentityPatch {
  revision: number;
  mainPrompt?: string;
  soul?: string;
  memory?: string;
}
export interface AgentSchedulePatch {
  revision: number;
  /** Explicit owner checkbox actions; never a model scheduling argument. */
  action?: 'complete' | 'reopen';
  title?: string;
  prompt?: string;
  schedule?: AgentScheduleSpec;
  status?: "active" | "paused";
}
