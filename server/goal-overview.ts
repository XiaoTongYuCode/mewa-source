import type { AgentSchedule } from '../src/agent-details-types.js';
import type { GoalItem } from '../src/initiative-types.js';
import type { AgentWorkItem } from './agent-work.js';

/** Read-only projection: future timers are visible before their first run, and
 * recurring executions do not become duplicate goals or new authorizations. */
export function goalOverview(works: AgentWorkItem[], schedules: { schedule: AgentSchedule; conversationId: string }[]): GoalItem[] {
  const scheduledIds = new Set(schedules.map(({ schedule }) => schedule.id));
  const items: GoalItem[] = works.filter(work => !work.scheduleId || !scheduledIds.has(work.scheduleId)).map(work => ({ ...work,
    lastOutcome: work.lastOutcome?.slice(0, 1000), completionEvidence: work.completionEvidence?.slice(0, 4000),
    taskHistory: recentTasks(work.taskHistory),
  }));
  for (const { schedule, conversationId } of schedules) {
    const linked = works.filter(work => work.scheduleId === schedule.id && work.conversationId === conversationId)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    const latest = linked.at(-1);
    items.push({
      id: `schedule:${schedule.id}`, agentId: schedule.agentId, conversationId,
      title: schedule.title, instruction: schedule.prompt, revision: schedule.revision,
      status: schedule.status === 'active' ? 'waiting' : schedule.status,
      updatedAt: latest && latest.updatedAt > schedule.updatedAt ? latest.updatedAt : schedule.updatedAt,
      ...(schedule.nextRunAt ? { nextReviewAt: schedule.nextRunAt } : {}),
      ...(schedule.running ? { activeTaskId: latest?.activeTaskId || `schedule:${schedule.id}` } : {}),
      lastOutcome: latest?.lastOutcome?.slice(0, 1000),
      ...(schedule.status === 'completed' ? { completionEvidence: latest?.completionEvidence?.slice(0, 4000) } : {}),
      taskHistory: recentTasks(linked.flatMap(work => work.taskHistory)),
      scheduleId: schedule.id,
      schedule: { id: schedule.id, revision: schedule.revision, status: schedule.status, spec: schedule.schedule,
        nextRunAt: schedule.nextRunAt, lastRunAt: schedule.lastRunAt, lastRunStatus: schedule.lastRunStatus },
    });
  }
  return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function recentTasks(tasks: AgentWorkItem['taskHistory']) {
  return tasks.slice(-5).map(task => ({ ...task, result: task.result?.slice(0, 800), error: task.error?.slice(0, 800) }));
}
