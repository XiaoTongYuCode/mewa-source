export interface AgentToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export type { AgentToolCapability } from "../src/agent-details-types.js";
