import type { PlanDefinition, PlanId } from "./billing-types.js";

export type PaidPlanId = Exclude<PlanId, "free">;
export type BillingCycle = "monthly" | "yearly";
export type CommerceOrderStatus = "pending" | "paid" | "closed" | "refunding" | "refunded";
export interface CommercePeriod {
  id: string;
  start: string;
  end: string;
  plan: PlanId;
}
export interface CreditBalance {
  granted: number;
  reserved: number;
  spent: number;
  available: number;
}
export interface CommerceAccount {
  registrationTrial?: boolean;
  enabled: boolean;
  paymentAvailable: boolean;
  plan: PlanId;
  rights: PlanDefinition;
  expiresAt: string | null;
  period: CommercePeriod;
  balance: CreditBalance;
  queuedPeriods: CommercePeriod[];
}
export interface CommerceOrder {
  id: string;
  ownerId: string;
  outTradeNo: string;
  tradeNo: string | null;
  plan: PaidPlanId;
  planName: string;
  billingCycle: BillingCycle;
  durationMonths: 1 | 12;
  amountFen: number;
  /** Allowance per service month, including annual purchases. */
  credits: number;
  status: CommerceOrderStatus;
  createdAt: string;
  expiresAt: string;
  paidAt: string | null;
  /** The entire order's service term; account.period remains one credit month. */
  period: CommercePeriod | null;
  checkoutUrl: string | null;
  refundedFen: number;
  refundEligible: boolean;
  refundIneligibleReason: string | null;
  refundPolicy: string;
}
export interface CommerceOrders {
  orders: CommerceOrder[];
  total: number;
  page: number;
  pageSize: number;
}
export interface CommerceRefund {
  id: string;
  orderId: string;
  requestId: string;
  amountFen: number;
  status: "pending" | "succeeded" | "failed";
  reason: string;
  createdAt: string;
}
export interface CommerceLedgerEntry {
  id: string;
  periodId: string;
  eventId: string | null;
  kind: "grant" | "reserve" | "release" | "debit" | "refund" | "reset";
  credits: number;
  createdAt: string;
}
export interface CommerceSummary {
  paidOrders: number;
  pendingOrders: number;
  grossFen: number;
  refundedFen: number;
  netFen: number;
  pendingRefunds: number;
  unresolvedReservations: number;
  reconciliationIssues: number;
}
export interface ReconciliationIssue {
  id: string;
  orderId: string | null;
  code: string;
  detail: string;
}
export interface CommerceReconciliation {
  id: string;
  date: string;
  status: "matched" | "issues" | "unavailable";
  checkedOrders: number;
  issues: ReconciliationIssue[];
  createdAt: string;
}
