export type PlanId = "free" | "plus" | "pro";
export interface PlanDefinition {
  id: PlanId;
  name: string;
  monthlyPrice: number;
  yearlyPrice: number;
  credits: number;
  schedules: number;
  intervalMinutes: number;
  browserConcurrency: number;
  code: boolean;
  backgroundConcurrency: number;
}
export type PlanCatalog = Record<PlanId, PlanDefinition>;
export interface PlanConfiguration {
  revision: number;
  plans: PlanCatalog;
  updatedAt: string | null;
}
export const PLANS: PlanCatalog = {
  free: {
    id: "free",
    name: "Free",
    monthlyPrice: 0,
    yearlyPrice: 0,
    credits: 200,
    schedules: 1,
    intervalMinutes: 1440,
    browserConcurrency: 0,
    code: false,
    backgroundConcurrency: 0,
  },
  plus: {
    id: "plus",
    name: "Plus",
    monthlyPrice: 39,
    yearlyPrice: 273,
    credits: 3000,
    schedules: 5,
    intervalMinutes: 60,
    browserConcurrency: 1,
    code: true,
    backgroundConcurrency: 1,
  },
  pro: {
    id: "pro",
    name: "Pro",
    monthlyPrice: 129,
    yearlyPrice: 903,
    credits: 10000,
    schedules: 30,
    intervalMinutes: 5,
    browserConcurrency: 2,
    code: true,
    backgroundConcurrency: 3,
  },
};
export type UsageKind = "model" | "search" | "code" | "browser";
export type UsageSource =
  | "chat"
  | "schedule"
  | "proactive"
  | "background"
  | "browser";
export interface UsageScope {
  ownerId: string;
  agentId: string;
  conversationId: string;
  runId: string;
  source: UsageSource;
}
export interface ModelUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number | null;
  cacheWriteTokens?: number;
  cacheWrite30mTokens?: number;
  cacheWrite12hTokens?: number;
}
export interface UsageEvent extends UsageScope {
  id: string;
  kind: UsageKind;
  model: string | null;
  status: "pending" | "measured" | "unknown";
  outcome: "success" | "failed" | null;
  usage: ModelUsage | null;
  quantity: number | null;
  credits: number | null;
  rateVersion: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** Mode at request start; absent only on receipts created by older versions. */
  billingMode?: "metering" | "commerce";
  /** Immutable price used when this paid request reserved its budget. */
  priceSnapshot?: ModelRate | null;
}
export interface PendingUsageReceipt {
  id: string;
  ownerId: string;
  kind: UsageKind;
  model: string | null;
  startedAt: string;
  status: "pending" | "unknown";
  reservedCredits: number;
  reservationExpiresAt?: string;
  reservationReleasedAt?: string | null;
  reconcilable: boolean;
}
export interface UsageReconciliationInput {
  reason: string;
  evidence: string;
  noCharge?: boolean;
  usage?: unknown;
  quantity?: number;
}
export interface ModelRate {
  input: number;
  cachedInput: number;
  output: number;
  cacheWrite30m?: number;
  cacheWrite12h?: number;
  version: string;
}
export interface BillingOverview {
  registrationTrial?: boolean;
  mode: "metering" | "commerce";
  commerce?: import("./commerce-types.js").CommerceAccount;
  plans: PlanCatalog;
  plan: PlanId;
  expiresAt: string | null;
  period: { start: string; end: string };
  totals: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    requests: number;
    unknown: number;
    unpriced: number;
    credits: number;
    searchCalls: number;
    codeSeconds: number;
    browserSeconds: number;
  };
  events: UsageEvent[];
  hasMore: boolean;
  nextCursor: string | null;
  rates: Record<string, ModelRate>;
}

export interface SiteUsageTotals {
  events: number;
  activeAccounts: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  credits: number;
  unknown: number;
  unpriced: number;
  failed: number;
  searchCalls: number;
  browserSeconds: number;
  codeSeconds: number;
}
export interface SiteUsage {
  days: number;
  start: string;
  end: string;
  generatedAt: string;
  totals: SiteUsageTotals;
  daily: (SiteUsageTotals & { date: string })[];
  models: {
    model: string;
    requests: number;
    tokens: number;
    credits: number;
    unpriced: number;
    priced: number;
  }[];
  sources: { source: string; events: number; credits: number }[];
}
