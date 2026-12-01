import type { Express, Request } from "express";
import type { Pool } from "pg";
import type { AgentToolCapability, AgentToolDefinition } from "./agent-tool-types.js";

export interface PlatformScope {
  ownerId: string;
  agentId: string;
  conversationId: string;
  runId: string;
  signal?: AbortSignal;
  readOnly?: boolean;
  /** Coordinator-only capability for advancing existing owner work; never accepted from model/HTTP arguments. */
  allowBackgroundStart?: boolean;
  /** Coordinator-only stable work identity, independent of a wake/reaction retry's run ID. */
  taskDedupeKey?: string;
  /** Coordinator-owned work provenance; never taken from a model's snapshot. */
  taskWorkId?: string;
  taskWorkStep?: number;
  /** Trusted coordinator provenance for an asynchronous browser continuation. */
  browserRequest?: { sourceMessageId: string; sourceVersion: string; parentOperationId?: string };
}
export interface CredentialCipher {
  seal(value: unknown, purpose: string): string;
  open<T = unknown>(value: string, purpose: string): T;
}
export interface PlatformRouteAuth {
  /** Authenticate under the state lease, then run owner-scoped I/O after releasing it. */
  detach?(work: () => Promise<void>): void;
  actor(req: Request): { id: string };
  assertOwner(req: Request): { ownerId: string; agentId: string };
  assertGoogleConversation?(req: Request, conversationId: string, agentId?: string): { ownerId: string; agentId: string };
}
export interface PlatformModule {
  /** One task owns one connection. The callback cannot resume a prior task's page. */
  runTask?(scope: PlatformScope, work: (tools: BrowserTaskTools) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>>;
  maintenance?(deadline?: number): Promise<void>;
  initialize(): Promise<void>;
  definitions(readOnly?: boolean): AgentToolDefinition[];
  capabilities(ownerId: string): Promise<AgentToolCapability[]>;
  execute(name: string, args: unknown, scope: PlatformScope): Promise<Record<string, unknown>>;
  register(app: Express, auth: PlatformRouteAuth): void;
  close(): Promise<void>;
}
export interface BrowserTaskTools {
  definitions: AgentToolDefinition[];
  execute(name: string, args: unknown, signal?: AbortSignal): Promise<Record<string, unknown>>;
  signal: AbortSignal;
}
export interface PlatformModuleOptions {
  billing?: import("./billing.js").BillingService;
  pool: Pool;
  cipher: CredentialCipher;
  env?: NodeJS.ProcessEnv;
}
