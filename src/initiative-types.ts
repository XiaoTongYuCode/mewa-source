import type { AgentScheduleSpec } from './agent-details-types';

export type IdeaStatus = 'suggested' | 'accepted' | 'dismissed';
export type IdeaCategory = 'work' | 'life' | 'learning' | 'relationships' | 'other';
export interface IdeaAttention {
  status: 'ready' | 'reviewing' | 'paused' | 'credits' | 'unavailable' | 'new';
  lastReviewedAt?: number;
}
export interface IdeaComponent { id: string; title: string; description: string; instruction: string }
export interface AgentIdea {
  id: string; ownerId: string; agentId: string; conversationId: string;
  topicKey: string; title: string; summary: string; reason: string; nextStep: string;
  category: IdeaCategory; sourceMessageIds: string[]; evidence: string;
  assessment: { relevance: number; value: number; novelty: number; confidence: number; timing: number };
  status: IdeaStatus; revision: number; createdAt: string; updatedAt: string; expiresAt: string;
  delivery: 'ideas' | 'chat'; notificationReason?: string; notifiedAt?: string;
  notificationText?: string;
  notificationReview?: { verdict: 'pending' | 'notify' | 'idea' | 'reject'; reason: string; reviewedAt: string };
  runId: string; workId?: string;
  components?: IdeaComponent[]; howItWorks?: string;
  moreLikeAt?: string; acceptedComponentIds?: string[];
}
// Older suggestions remain actionable without inventing extra work for them.
export function ideaComponents(idea: AgentIdea): IdeaComponent[] {
  return idea.components?.length ? idea.components : [{ id: 'next-step', title: idea.title, description: idea.nextStep, instruction: idea.nextStep }];
}
export interface GoalItem {
  id: string; agentId: string; conversationId: string; title: string; instruction: string;
  status: 'active' | 'waiting' | 'paused' | 'blocked' | 'completed' | 'cancelled';
  revision: number; updatedAt: string; nextReviewAt?: string; reason?: string;
  lastOutcome?: string; completionEvidence?: string; activeTaskId?: string;
  scheduleId?: string;
  /** A schedule row is an overview of the actual timer, not a new work item. */
  schedule?: {
    id: string; revision: number; status: 'active' | 'paused' | 'completed';
    spec: AgentScheduleSpec; nextRunAt: string | null; lastRunAt: string | null;
    lastRunStatus: 'completed' | 'failed' | 'cancelled' | null;
  };
  constraints?: string[]; acceptanceCriteria?: string[];
  taskHistory: { taskId: string; step: number; status: string; result?: string; error?: string }[];
}
