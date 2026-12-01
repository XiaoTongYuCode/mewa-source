export type AgentPhase = 'queued' | 'thinking' | 'tool' | 'responding' | 'running' | 'waiting' | 'waiting_approval' | 'waiting_input' | 'paused' | 'blocked' | 'completed' | 'failed' | 'cancelled';
export type AgentActivitySource = 'chat' | 'background' | 'subtask' | 'schedule' | 'heartbeat' | 'connector' | 'reaction' | 'task_completed' | 'work' | 'approval' | 'document' | 'browser';
export interface AgentToolProgress {
  id: string;
  name: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startedAt: string;
  finishedAt?: string;
}
export interface AgentStatusActivity {
  id: string;
  principalId: string;
  conversationId: string;
  source: AgentActivitySource;
  phase: AgentPhase;
  title?: string;
  toolName?: string;
  startedAt: string;
  updatedAt: string;
  tools: AgentToolProgress[];
}
export interface AgentPhaseDetail { toolName: string; toolId: string }

export const isActivePhase = (phase: AgentPhase) => ['queued', 'thinking', 'tool', 'responding', 'running'].includes(phase);
export const isTerminalPhase = (phase: AgentPhase) => ['completed', 'failed', 'cancelled'].includes(phase);
