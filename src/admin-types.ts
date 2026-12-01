import type { PlanId, SiteUsage } from "./billing-types";
import type { CommercePeriod, CreditBalance } from "./commerce-types";

export interface UsageResetAccount {
  id: string;
  name: string;
  avatar?: string;
  email: string;
  plan: PlanId;
  period: CommercePeriod;
  balance: CreditBalance;
}
export interface UsageResetPreview {
  accounts: UsageResetAccount[];
  version: string;
  generatedAt: string;
}
export interface UsageResetResult {
  requestId: string;
  resetAt: string;
  totalAccounts: number;
  resetAccounts: number;
  restoredCredits: number;
}

export interface AdminAccount {
  id: string;
  email: string;
  name: string;
  avatar?: string;
  onboarded: boolean;
  createdAt: string;
  lastActiveAt: string | null;
  plan: PlanId;
  assignedPlan: PlanId;
  registrationTrial?: boolean;
  expiresAt: string | null;
  revision: number;
  activeDays: number;
  messages: number;
  requests: number;
  tokens: number;
  credits: number;
  unpriced: number;
  unknown: number;
}
export interface ActivityDay {
  date: string;
  activeAccounts: number;
  messages: number;
  newAccounts: number;
}
export interface AccountAnalytics {
  days: number;
  generatedAt: string;
  totalAccounts: number;
  newAccounts: number;
  activeToday: number;
  activeWeek: number;
  activeMonth: number;
  activeAccounts: number;
  messages: number;
  daily: ActivityDay[];
  plans: { plan: PlanId; count: number }[];
}
export interface AccountList {
  accounts: AdminAccount[];
  total: number;
  page: number;
  pageSize: number;
}
export interface AccountDetail {
  account: AdminAccount;
  usage: SiteUsage;
  activity: { date: string; messages: number }[];
  grants: {
    id: string;
    plan: PlanId;
    expiresAt: string | null;
    reason: string;
    createdAt: string;
  }[];
}
