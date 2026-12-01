import { PLANS, type SiteUsage, type PlanConfiguration } from '../billing-types';
import type { AccountAnalytics, AccountDetail, AccountList, AdminAccount } from '../admin-types';
import type { CommerceSummary } from '../commerce-types';
import { skeletonDate, skeletonPeriod } from '../components/loading-placeholders';

const skeletonTotals = { events: 1, activeAccounts: 0, requests: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, credits: 0, unknown: 0, unpriced: 0, failed: 0, searchCalls: 0, browserSeconds: 0, codeSeconds: 0 };
export const skeletonSiteUsage: SiteUsage = {
  days: 30, ...skeletonPeriod, generatedAt: skeletonDate,
  totals: skeletonTotals,
  daily: Array.from({ length: 30 }, (_, i) => ({ ...skeletonTotals, date: `2026-01-${String(i + 1).padStart(2, '0')}` })), models: [], sources: [],
};
export const skeletonAnalytics: AccountAnalytics = {
  days: 30, generatedAt: skeletonDate, totalAccounts: 0, newAccounts: 0, activeToday: 0,
  activeWeek: 0, activeMonth: 0, activeAccounts: 0, messages: 0, daily: skeletonSiteUsage.daily.map(row => ({ date: row.date, activeAccounts: 0, messages: 0, newAccounts: 0 })), plans: [],
};
const skeletonUser: AdminAccount = {
  id: 'skeleton', email: 'account@example.com', name: '用户名称', onboarded: true,
  createdAt: skeletonDate, lastActiveAt: skeletonDate, plan: 'free', assignedPlan: 'free',
  expiresAt: null, revision: 0, activeDays: 0, messages: 0, requests: 0, tokens: 0,
  credits: 0, unpriced: 0, unknown: 0,
};
export const skeletonUsers: AccountList = {
  accounts: Array.from({ length: 5 }, (_, i) => ({ ...skeletonUser, id: `skeleton-${i}` })),
  total: 5, page: 1, pageSize: 20,
};
export const skeletonUserDetail: AccountDetail = { account: skeletonUser, usage: skeletonSiteUsage, activity: [], grants: [] };
export const skeletonConfig: PlanConfiguration = { revision: 0, updatedAt: null, plans: PLANS };
export const skeletonCommerce: CommerceSummary = {
  paidOrders: 0, pendingOrders: 0, grossFen: 0, refundedFen: 0, netFen: 0,
  pendingRefunds: 0, unresolvedReservations: 0, reconciliationIssues: 0,
};
