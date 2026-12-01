import type { Message, MessageBillingNotice } from "../src/types.js";

export const BILLING_NOTICE_FALLBACK = "本次回复暂未完成。";

function notice(value: unknown): MessageBillingNotice | undefined {
  if (!value || typeof value !== "object" || (value as { type?: unknown }).type !== "credit_insufficient") return undefined;
  const raw = (value as { resetAt?: unknown }).resetAt;
  const time = typeof raw === "string" && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(raw) ? Date.parse(raw) : NaN;
  return { type: "credit_insufficient", ...(Number.isFinite(time) ? { resetAt: new Date(time).toISOString() } : {}) };
}

/** Only a structured billing error can mint this receipt; never parse model text. */
export function createBillingNotice(error: unknown, payerId: string): Pick<Message, "billingNotice" | "billingNoticeOwnerId"> | undefined {
  if (!payerId || !error || typeof error !== "object" || (error as { code?: unknown }).code !== "CREDIT_INSUFFICIENT") return undefined;
  const details = (error as { details?: unknown }).details;
  return { billingNotice: notice({ type: "credit_insufficient", resetAt: details && typeof details === "object" ? (details as { resetAt?: unknown }).resetAt : undefined })!, billingNoticeOwnerId: payerId };
}

/** All public message surfaces remove the private payer marker, including owner views. */
export function publicBillingMessage<T extends Message>(message: T, viewerId: string): T {
  const { billingNoticeOwnerId, billingNotice, ...publicFields } = message;
  const visible = !message.deletedAt && !!billingNoticeOwnerId && billingNoticeOwnerId === viewerId ? notice(billingNotice) : undefined;
  return { ...publicFields, ...(visible ? { billingNotice: visible } : {}) } as T;
}
