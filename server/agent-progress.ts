import { cloneStateValue } from "./clone-state-value.js";
import { createHash } from 'node:crypto';
import { compactContextData } from './agent-context.js';

export interface AgentProgressCheckpoint {
  reason: 'no_progress' | 'credit_insufficient';
  summary: string;
  observations: { tool: string; arguments: unknown; result: unknown }[];
}

// Receipt IDs, clocks and presentation hints must not turn the same evidence
// into apparent progress. Content, page offsets, task states and file hashes do.
const incidental = new Set(['resultRef', 'runId', 'toolId', 'createdAt', 'updatedAt', 'checkedAt', 'fetchedAt', 'reused', 'nextAction', 'score', 'revision']);
function semantic(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(semantic);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !incidental.has(key)).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, semantic(item)]));
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Detect repeated evidence cycles, never a maximum number of tool calls. */
export function createAgentProgressTracker() {
  const evidence = new Set<string>();
  const repeated = new Map<string, number>();
  const observations: AgentProgressCheckpoint['observations'] = [];
  return {
    observe(tool: string, args: unknown, result: Record<string, unknown>) {
      observations.push({ tool, arguments: compactContextData(args, 800), result: compactContextData(result, 2000) });
      if (observations.length > 16) observations.shift(); // Checkpoint size only.
      const metadata = /^(get_current_time|display_expression|get_proactivity)$/.test(tool);
      const normalized = semantic(result) as Record<string, unknown>;
      // Query wording and fetch timing can vary while returning identical facts.
      if (tool === 'web_search' || tool === 'web_fetch') for (const key of ['query', 'url', 'durationMs']) delete normalized[key];
      const changedContent = /^(write_file|create_file|run_code)$/.test(tool) ? semantic(args) : undefined;
      const key = digest([tool, metadata ? null : normalized, changedContent]);
      if (!metadata && !evidence.has(key)) {
        evidence.add(key); repeated.clear(); return false;
      }
      const count = (repeated.get(key) ?? 0) + 1;
      repeated.set(key, count);
      // Fresh evidence or a changed result resets this. Alternating old reads,
      // cache hits and changing query wording cannot keep a stagnant run alive.
      return count >= 3;
    },
    checkpoint(reason: AgentProgressCheckpoint['reason']): AgentProgressCheckpoint {
      return { reason, summary: reason === 'no_progress'
        ? '重复读取或尝试未带来新进展，已保存检查点，本轮结束；下次从已有证据继续。'
        : '可用积分不足，已保存当前进度，等待额度恢复后继续。', observations: cloneStateValue(observations) };
    },
  };
}
