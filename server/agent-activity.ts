import type { AgentActivityRecord, AgentWorkspace } from '../src/agent-details-types.js';
import type { Principal } from '../src/types.js';
import type { Database } from './seed.js';

const internal = /^(?:discover_tools|read_identity|read_file|list_files|read_tool_result|list_tool_results|read_work_result|get_work|list_work|read_context_summary|read_task_context|read_background_result|read_chat_message|list_attachments|list_skills|read_skill|get_current_time|get_proactivity|update_plan|display_expression|react_to_message|send_sticker|finish_without_reply|unsupported)$/;
const clean = (value: string, max: number) => {
  const text = value.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/^[#>\s]+/gm, '').replace(/[*`]/g, '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/** Owner-facing events, projected from durable receipts. Raw execution records
 * stay intact for diagnosis; retries and housekeeping never become feed rows. */
export function meaningfulActivities(db: Database, agent: Principal, state: AgentWorkspace): AgentActivityRecord[] {
  const events: AgentActivityRecord[] = [];
  const runs = new Map<string, AgentActivityRecord[]>();
  const messages = new Map(db.messages.filter(item => item.senderId === agent.id || item.senderId === agent.ownerId).map(item => [item.id, item]));
  const deliveredArtifacts = new Set([...messages.values()].filter(item => item.senderId === agent.id && !item.deletedAt).flatMap(item => item.artifacts?.map(artifact => artifact.id) ?? []));
  const wakes = new Map(db.agentWakes?.events.filter(item => item.agentId === agent.id).map(item => [item.id, item]));
  const works = new Map(db.agentWork?.items.filter(item => item.agentId === agent.id).map(item => [item.id, item]));
  for (const item of state.activities) {
    if (item.runId) {
      const group = runs.get(item.runId) ?? [];
      group.push(item); runs.set(item.runId, group);
    } else if (['identity', 'memory', 'schedule'].includes(item.kind) || item.toolName === 'delete_file') events.push(item);
  }
  for (const [runId, records] of runs) {
    const visible = records.filter(item => item.kind !== 'tool' || !internal.test(item.toolName ?? 'unsupported'));
    const tools = visible.filter(item => item.kind !== 'run');
    const run = records.find(item => item.kind === 'run');
    const wake = wakes.get(runId);
    const work = wake?.workId ? works.get(wake.workId) : undefined;
    const chatId = run?.conversationId ?? records.find(item => item.conversationId)?.conversationId ?? wake?.conversationId;
    const sourceId = runId.startsWith('reply-') && runId.endsWith(`-${agent.id}`) ? runId.slice(6, -(agent.id.length + 1)) : wake?.sourceMessageId ?? work?.sourceMessageId;
    const candidate = sourceId ? messages.get(sourceId) : undefined;
    const source = candidate && candidate.conversationId === chatId && candidate.senderId === agent.ownerId ? candidate : undefined;
    if (source?.deletedAt) continue;
    const response = messages.get(runId);
    const reply = response && response.conversationId === chatId && response.senderId === agent.id && !response.deletedAt ? response : undefined;
    const artifacts = state.artifacts?.filter(item => item.runId === runId && item.conversationId === chatId) ?? [];
    const changes = tools.filter(item => ['memory', 'identity', 'schedule'].includes(item.kind));
    // A quiet poll or ordinary conversation is already represented elsewhere.
    if (!tools.length && !artifacts.length && !['failed', 'cancelled', 'waiting_approval'].includes(run?.status ?? '')) continue;
    if (!reply && !run && !artifacts.length && !changes.length && !(work && wake?.status === 'failed')) continue;
    const latest = [...records].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    const change = changes.at(-1);
    const title = artifacts[0]?.title ?? (tools.length === changes.length && change ? change.title : work?.title ?? source?.text) ?? change?.title;
    if (!title) continue;
    const publish = [...records].reverse().find(item => item.toolName === 'publish_artifact');
    const awaitingDelivery = artifacts.some(item => !deliveredArtifacts.has(item.id));
    const status = run && ['queued', 'running', 'failed', 'cancelled'].includes(run.status) ? run.status
      : (publish?.status === 'failed' && !artifacts.length) || wake?.status === 'failed' ? 'failed'
      : awaitingDelivery ? 'queued' : run?.status ?? change?.status ?? 'completed';
    const summary = artifacts.length ? `${awaitingDelivery ? '文件已通过检查，等待交付' : '已交付'}：${artifacts.map(item => item.title).join('、')}。${artifacts[0].summary}`
      : reply?.text || change?.summary || run?.summary || wake?.result?.reason || '已保存本次进展。';
    events.push({ id: runId, agentId: agent.id, kind: change && tools.length === changes.length ? change.kind : 'run',
      title: clean(title, 64), summary: clean(summary, 220), status, runId, conversationId: chatId,
      createdAt: latest.updatedAt, updatedAt: latest.updatedAt });
  }
  return events.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
