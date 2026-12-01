import { PLANS, type BillingOverview, type UsageEvent } from '../billing-types';
import type { CommerceAccount, CommerceOrders } from '../commerce-types';
import type { AgentIdea, GoalItem } from '../initiative-types';
import type { AgentWorkspace } from '../agent-details-types';

// Render-only samples. They keep the actual view components mounted and must
// never be put in API state, persisted, or used to authorize an action.
export const skeletonDate = '2026-01-01T00:00:00.000Z';
export const skeletonPeriod = { start: skeletonDate, end: '2026-02-01T00:00:00.000Z' };
export const skeletonAccount: CommerceAccount = {
  enabled: true, paymentAvailable: false, plan: 'free', rights: PLANS.free,
  expiresAt: null, period: { ...skeletonPeriod, id: 'skeleton', plan: 'free' },
  balance: { granted: 1000, reserved: 0, spent: 0, available: 1000 }, queuedPeriods: [],
};
export const skeletonUsage: UsageEvent = {
  id: 'skeleton', ownerId: '', agentId: '', conversationId: '', runId: '', source: 'chat',
  kind: 'model', model: null, status: 'measured', outcome: 'success', usage: null,
  quantity: 100, credits: 0, rateVersion: null, startedAt: skeletonDate, finishedAt: skeletonDate,
};
export const skeletonBilling: BillingOverview = {
  mode: 'commerce', plans: PLANS, plan: 'free', expiresAt: null, period: skeletonPeriod,
  totals: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, requests: 0, unknown: 0, unpriced: 0, credits: 0, searchCalls: 0, codeSeconds: 0, browserSeconds: 0 },
  events: Array.from({ length: 3 }, (_, i) => ({ ...skeletonUsage, id: `skeleton-${i}` })), hasMore: false, nextCursor: null, rates: {},
};
export const skeletonOrders: CommerceOrders = {
  page: 1, pageSize: 20, total: 3,
  orders: Array.from({ length: 3 }, (_, i) => ({
    id: `skeleton-${i}`, ownerId: '', outTradeNo: '', tradeNo: null, plan: 'plus', planName: 'Plus',
    billingCycle: 'monthly', durationMonths: 1, amountFen: 0, credits: 0, status: 'paid',
    createdAt: skeletonDate, expiresAt: skeletonDate, paidAt: skeletonDate, period: null,
    checkoutUrl: null, refundedFen: 0, refundEligible: false, refundIneligibleReason: null, refundPolicy: '',
  })),
};
export const skeletonIdeas: AgentIdea[] = Array.from({ length: 3 }, (_, i) => ({
  id: `skeleton-${i}`, ownerId: '', agentId: '', conversationId: '', topicKey: '',
  title: '一起发现值得尝试的新方向', summary: '根据最近的交流，整理接下来可以做的事。',
  reason: '', nextStep: '', category: 'work', sourceMessageIds: [], evidence: '',
  assessment: { relevance: 0, value: 0, novelty: 0, confidence: 0, timing: 0 },
  status: 'suggested', revision: 0, createdAt: skeletonDate, updatedAt: skeletonDate,
  expiresAt: skeletonDate, delivery: 'ideas', runId: '',
}));
export const skeletonGoals: GoalItem[] = Array.from({ length: 2 }, (_, i) => ({
  id: `skeleton-${i}`, agentId: '', conversationId: '', title: '一起推进接下来想完成的目标',
  instruction: '', status: 'active', revision: 0, updatedAt: skeletonDate, taskHistory: [],
  ...(i === 0 ? { scheduleId: 'skeleton-schedule' } : {}),
}));
export const skeletonWorkspace: AgentWorkspace = {
  agentId: '', identity: { mainPrompt: '', soul: '', memory: '', revision: 0, updatedAt: skeletonDate, memoryUpdatedAt: null },
  activities: Array.from({ length: 3 }, (_, i) => ({ id: `skeleton-${i}`, agentId: '', kind: 'run', title: '最近的伙伴动态', summary: '查看交流与任务进展', status: 'completed', createdAt: skeletonDate, updatedAt: skeletonDate })),
  approvals: [], schedules: [], files: [], artifacts: [], capabilities: [],
};
