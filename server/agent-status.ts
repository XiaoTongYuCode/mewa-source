import type { AgentPhase, AgentPhaseDetail, AgentStatusActivity } from '../src/agent-status-types.js';
import { isTerminalPhase } from '../src/agent-status-types.js';

export function advanceAgentStatus(previous: AgentStatusActivity, phase: AgentPhase, detail?: AgentPhaseDetail, now = new Date().toISOString()): AgentStatusActivity {
  const tools = previous.tools.map(tool => ({ ...tool }));
  if (phase === 'tool' && detail && !tools.some(tool => tool.id === detail.toolId)) {
    tools.push({ id: detail.toolId, name: detail.toolName, status: 'running', startedAt: now });
  }
  if (isTerminalPhase(phase)) for (const tool of tools) if (tool.status === 'running') {
    // A run ending cannot serve as proof that an unfinished tool succeeded.
    tool.status = phase === 'failed' ? 'failed' : 'cancelled'; tool.finishedAt = now;
  }
  return { ...previous, phase, updatedAt: now, toolName: phase === 'tool' ? detail?.toolName : undefined, tools: tools.slice(-64) };
}
export function finishAgentTool(previous: AgentStatusActivity, detail: AgentPhaseDetail, accepted: boolean, now = new Date().toISOString()): AgentStatusActivity {
  return { ...previous, updatedAt: now, tools: previous.tools.map(tool => tool.id === detail.toolId ? { ...tool, status: accepted ? 'completed' : 'failed', finishedAt: now } : tool) };
}
export class AgentStatusTracker {
  private activities = new Map<string, AgentStatusActivity>();
  start(activity: Omit<AgentStatusActivity, 'tools' | 'startedAt' | 'updatedAt'>, now = new Date().toISOString()) {
    if (!this.activities.has(activity.id)) this.activities.set(activity.id, { ...activity, startedAt: now, updatedAt: now, tools: [] });
    this.prune();
  }
  phase(id: string, phase: AgentPhase, detail?: AgentPhaseDetail) {
    const previous = this.activities.get(id);
    if (previous) this.activities.set(id, advanceAgentStatus(previous, phase, detail));
  }
  tool(id: string, detail: AgentPhaseDetail, accepted: boolean) {
    const previous = this.activities.get(id);
    if (previous) this.activities.set(id, finishAgentTool(previous, detail, accepted));
  }
  list() { this.prune(); return [...this.activities.values()]; }
  private prune() {
    const cutoff = Date.now() - 5 * 60_000;
    for (const [id, activity] of this.activities) if (isTerminalPhase(activity.phase) && Date.parse(activity.updatedAt) < cutoff) this.activities.delete(id);
    if (this.activities.size > 500) for (const [id, activity] of this.activities) {
      if (isTerminalPhase(activity.phase)) this.activities.delete(id);
      if (this.activities.size <= 500) break;
    }
  }
}
