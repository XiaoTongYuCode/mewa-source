import { ModelRequestError } from './model-request.js';
import { cloneStateValue } from "./clone-state-value.js";
import { createHash } from "node:crypto";
import type { AgentWakeContext } from "./provider.js";
import type { StateCommands } from "./state-commands.js";
import { createBillingNotice } from "./billing-notice.js";

export const WAKE_TICK_MS = 30_000;
export interface WakeInput extends AgentWakeContext {
  id: string;
  ownerId: string;
  agentId: string;
  conversationId: string;
  /** Existing task output supplied as evidence to execute, never an automatic reply. */
  preparedText?: string;
  /** Authenticated owner requested this review now; not an automatic discovery slot. */
  requestedReview?: boolean;
  workId?: string;
  scheduleId?: string;
  connectorId?: string;
  notificationMode?: "proactive" | "requested";
  fingerprint?: string;
  reactionEmoji?: string;
  contextMessageId?: string;
  /** Only populated from the durable browser outbox, never a connector payload. */
  browserOperationId?: string;
  browserSourceVersion?: string;
  browserTaskCompleted?: boolean;
}
interface CreditBlock { ownerId: string; since: number; requiredCredits?: number; availableCredits?: number }
export interface WakeResult { progressKey?: string; artifacts?: import("../src/artifact-types.js").ArtifactReference[]; text: string; reason?: string; revisitAfterSeconds?: number; social?: boolean; ideaId?: string; replyOptions?: string[]; creditBlock?: CreditBlock; billingNotice?: import("../src/types.js").MessageBillingNotice }
export interface WakeRecord extends WakeInput {
  /** Discovery retries share one daily evaluation slot and stop after two attempts. */
  attempts?: number;
  status: "pending" | "running" | "ready" | "completed" | "quiet" | "failed" | "cancelled";
  availableAt: number;
  finishedAt?: number;
  result?: WakeResult;
}
export interface WakePolicy {
  enabled: boolean;
  timezone: string;
  quietStart: number;
  quietEnd: number;
  nextReviewAt: number;
  fingerprint?: string;
  lastNotifiedAt?: number;
  notifiedDay?: string;
  notifiedCount?: number;
  evaluationDay?: string;
  evaluationCount?: number;
  lastCheckedAt?: number;
  lastCheckReason?: string;
  workReviews?: Record<string, { fingerprint?: string; nextReviewAt: number; lastStartedOrder?: number }>;
  workSequence?: number;
  lastStartedOrder?: number;
  discoveryReview?: { fingerprint?: string; nextReviewAt: number; lastStartedOrder?: number };
  ideaReview?: { fingerprint?: string; nextReviewAt: number; lastStartedOrder?: number };
  ideaDay?: string;
  ideaCount?: number;
  discoveryDay?: string;
  discoveryCount?: number;
  creditBlock?: CreditBlock;
}
export interface AgentWakeState { events: WakeRecord[]; policies: Record<string, WakePolicy> }
export interface WakeCandidate {
  discovery?: boolean;
  ideasOnly?: boolean;
  ownerId: string; agentId: string; conversationId: string;
  lastHumanAt: number; fingerprint: string; hasOpenWork: boolean;
  workId?: string;
  nextReviewAt?: number;
}
export const wakeFingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function createAgentWakeService(options: {
  commands?: StateCommands;
  state(): AgentWakeState;
  commit(): void;
  candidates(): WakeCandidate[];
  valid(event: WakeInput): boolean;
  busy(event: WakeInput): boolean;
  execute(event: WakeInput, signal: AbortSignal): Promise<WakeResult>;
  deliver(event: WakeInput, result: WakeResult): void;
  deliverable?(event: WakeInput, result: WakeResult): boolean;
  /** Must be idempotent: a restart replays durable settlements, never model work. */
  settled?(event: WakeInput, result: WakeResult, status: "ready" | "failed" | "cancelled"): void;
  now?: () => number;
  enabled?: boolean;
  /** Account lookup only: never probe recovery with a paid model request. */
  creditBalance?(ownerId: string): Promise<number>;
}) {
  const now = options.now ?? Date.now;
  const mutate = <T>(action: () => T): Promise<T> => options.commands && !options.commands.isMutating()
    ? options.commands.mutate(() => action() as T & (T extends PromiseLike<unknown> ? never : unknown)) : Promise.resolve(action());
  const afterCommit = (effect: () => void) => options.commands?.isMutating() ? options.commands.afterCommit(effect) : effect();
  const active = new Map<string, AbortController>();
  // Retain generated answers over disk failures; never repeat model/tool work.
  const completed = new Map<string, WakeResult>();
  const failed = new Map<string, WakeResult>();
  const executionAttempts = new Map<string, number>();
  // Aborting cannot be rolled back with the database. Retain cancellation until
  // its terminal record is durable, even after the executor has already exited.
  const cancellations = new Set<string>();
  const acknowledged = new Map<string, string>();
  const creditCheckedAt = new Map<string, number>();
  // Presentation-only liveness is deliberately transient. Persist decisions,
  // quotas and nextReviewAt, not a global database revision for an idle scan.
  const observedChecks = new Map<string, { lastCheckedAt: number; lastCheckReason: string }>();
  let closed = false;
  let paused = false;
  let ticking = false;
  function policy(agentId: string): WakePolicy {
    const existing = options.state().policies[agentId];
    if (existing) return existing;
    const initial = { enabled: true, timezone: "Asia/Shanghai", quietStart: 23, quietEnd: 8, nextReviewAt: 0 };
    if (options.commands && !options.commands.isMutating()) return initial;
    options.state().policies[agentId] = initial;
    if (options.commands) options.commit();
    return initial;
  }
  function review(event: { agentId: string; workId?: string; discovery?: boolean; ideasOnly?: boolean }) {
    const p = policy(event.agentId);
    if (options.commands && !options.commands.isMutating()) {
      if (event.ideasOnly) return p.ideaReview ?? { nextReviewAt: 0 };
      if (event.discovery) return p.discoveryReview ?? { nextReviewAt: 0 };
      return event.workId ? p.workReviews?.[JSON.stringify(event.workId)] ?? { nextReviewAt: 0 } : p;
    }
    if (event.ideasOnly) { if (!p.ideaReview && options.commands) options.commit(); return p.ideaReview ??= { nextReviewAt: 0 }; }
    if (event.discovery) { if (!p.discoveryReview && options.commands) options.commit(); return p.discoveryReview ??= { nextReviewAt: 0 }; }
    if (!event.workId) return p;
    // JSON encoding avoids prototype keys even for externally supplied work IDs.
    if (!p.workReviews?.[JSON.stringify(event.workId)] && options.commands) options.commit();
    return (p.workReviews ??= {})[JSON.stringify(event.workId)] ??= { nextReviewAt: 0 };
  }
  function reviewed(event: WakeInput, result: WakeResult, failed = false) {
    if (!unsolicited(event)) return;
    const r = review(event);
    r.fingerprint = event.fingerprint ?? r.fingerprint;
    r.nextReviewAt = now() + (failed ? 300_000 : Math.max(60, Math.min(86_400, result.revisitAfterSeconds ?? 1800)) * 1000);
    if (event.workId && !event.discovery) policy(event.agentId).nextReviewAt = Math.min(...Object.values(policy(event.agentId).workReviews!).map(item => item.nextReviewAt));
  }
  function settle(event: WakeRecord) {
    const status = event.status === "failed" || event.status === "cancelled" ? event.status
      : ["ready", "completed", "quiet"].includes(event.status) ? "ready" : undefined;
    if (!status || acknowledged.get(event.id) === status) return;
    options.settled?.(cloneStateValue(event), cloneStateValue(event.result ?? { text: "" }), status);
    const id = event.id;
    afterCommit(() => acknowledged.set(id, status));
  }
  function day(p: WakePolicy) { return new Intl.DateTimeFormat("en-CA", { timeZone: p.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now()); }
  const creditBlocked = (ownerId: string) => Object.values(options.state().policies).some(p => p.creditBlock?.ownerId === ownerId);
  const pendingDisposition = (event: WakeRecord, selected: WakeRecord[] = []): "skip" | "cancel" | "launch" => {
    if (event.status !== "pending" || event.availableAt > now() || active.has(event.id) || cancellations.has(event.id)) return "skip";
    if (!options.valid(event)) return "cancel";
    const p = policy(event.agentId);
    if (creditBlocked(event.ownerId)) return "skip";
    if (unsolicited(event)) {
      if (!p.enabled) return "cancel";
      if (!event.requestedReview && !event.ideasOnly && !(event.discovery && event.attempts === 1) && p.evaluationDay === day(p) && (p.evaluationCount ?? 0) >= 24) return "skip";
      if (!event.requestedReview && event.ideasOnly && event.attempts !== 1 && p.ideaDay === day(p) && (p.ideaCount ?? 0) >= 2) return "skip";
      if (!event.requestedReview && event.discovery && !event.ideasOnly && event.attempts !== 1 && p.discoveryDay === day(p) && (p.discoveryCount ?? 0) >= 4) return "skip";
    }
    return options.busy(event) || selected.some(item => item.agentId === event.agentId)
      || [...active.keys()].some(id => options.state().events.find(e => e.id === id)?.agentId === event.agentId) ? "skip" : "launch";
  };
  function quietHours(p: WakePolicy) {
    if (p.quietStart === p.quietEnd) return false;
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: p.timezone, hour: "2-digit", hourCycle: "h23" }).format(now()));
    return p.quietStart < p.quietEnd ? hour >= p.quietStart && hour < p.quietEnd : hour >= p.quietStart || hour < p.quietEnd;
  }
  function unsolicited(e: WakeInput) { return e.notificationMode === "proactive" || e.kind === "heartbeat" || e.kind === "connector"; }
  function canNotify(event: WakeInput) {
    if (event.kind === "memory_review") return false;
    if (closed || cancellations.has(event.id) || options.state().events.some(item => item.id === event.id && item.status === "cancelled")) return false;
    if (!unsolicited(event)) return true;
    const p = policy(event.agentId);
    return p.enabled && !quietHours(p)
      && !(p.lastNotifiedAt && now() - p.lastNotifiedAt < 1800_000)
      && !(p.notifiedDay === day(p) && (p.notifiedCount ?? 0) >= 6);
  }
  function cancel(id: string) {
    cancellations.add(id);
    afterCommit(() => { active.get(id)?.abort(); completed.delete(id); failed.delete(id); });
    const event = options.state().events.find(item => item.id === id);
    if (event) {
      event.status = "cancelled"; event.finishedAt = now(); options.commit();
    }
    afterCommit(() => cancellations.delete(id));
    if (event) settle(event);
  }
  function prune() {
    const state = options.state();
    const terminal = state.events.filter(e => !["pending", "running", "ready"].includes(e.status));
    // A failed durable callback is still unfinished coordination work. Keep its
    // terminal event until acknowledgement succeeds, even over the history cap.
    const removable = terminal.filter(e => !options.settled || acknowledged.get(e.id) ===
      (e.status === "failed" || e.status === "cancelled" ? e.status : "ready"));
    const stale = new Set(removable.slice(0, Math.max(0, terminal.length - 500)).map(e => e.id));
    state.events = state.events.filter(e => !stale.has(e.id));
    afterCommit(() => { for (const id of stale) { acknowledged.delete(id); executionAttempts.delete(id); } });
  }
  function enqueue(input: WakeInput) {
    if (closed || !options.valid(input)) return false;
    const state = options.state();
    if (state.events.some(e => e.id === input.id)) return true;
    if (state.events.filter(e => ["pending", "running", "ready"].includes(e.status)).length >= 200) throw new Error("Wake queue full");
    // Rapid reaction replacements collapse to the most recent still-valid signal.
    if (input.kind === "reaction") for (const old of state.events) {
      if (old.status === "pending" && old.agentId === input.agentId && old.sourceMessageId === input.sourceMessageId && old.kind === "reaction") {
        old.status = "cancelled"; old.finishedAt = now();
      }
    }
    state.events.push({ ...input, summary: input.summary.slice(0, 16_000), status: "pending", availableAt: now() + (input.kind === "reaction" ? 750 : 0) });
    prune();
    if (options.commands) options.commit();
    return true;
  }
  function finish(id: string) {
    if (cancellations.has(id)) { cancel(id); return; }
    const event = options.state().events.find(e => e.id === id);
    const result = completed.get(id) ?? event?.result;
    if (!event || !result || closed) return;
    if (!options.valid(event) || (!policy(event.agentId).enabled && unsolicited(event))) {
      cancel(id); return;
    }
    settle(event);
    const p = policy(event.agentId);
    const text = options.deliverable?.(event, result) === false ? '' : result.text.trim();
    const duplicate = text && unsolicited(event) && options.state().events.some(previous => {
      if (previous.id === id || previous.agentId !== event.agentId || previous.status !== 'completed' || !previous.result?.text) return false;
      if (result.progressKey && previous.workId === event.workId && previous.result.progressKey === result.progressKey) return true;
      return previous.result.text.trim() === text && (previous.finishedAt ?? 0) > now() - 86_400_000;
    });
    const changed = text && !duplicate;
    if (changed && !canNotify(event)) return;
    const outgoing = changed ? { ...result, text } : { ...result, text: "", reason: result.reason ?? (text ? "相同结果已经告知" : "无需打扰") };
    event.result = outgoing;
    event.status = outgoing.text || outgoing.social ? "completed" : "quiet";
    event.finishedAt = now();
    if (outgoing.text) options.deliver(event, outgoing);
    if (unsolicited(event)) {
      if (outgoing.text || outgoing.social) {
        p.lastNotifiedAt = now();
        if (p.notifiedDay !== day(p)) { p.notifiedDay = day(p); p.notifiedCount = 0; }
        p.notifiedCount = (p.notifiedCount ?? 0) + 1;
      }
    }
    prune(); options.commit(); afterCommit(() => completed.delete(id));
  }
  function saveResult(id: string, result: WakeResult) {
    const event = options.state().events.find(e => e.id === id);
    if (!event || cancellations.has(id) || event.status === "cancelled") { completed.delete(id); return; }
    if (executionAttempts.has(id) && event.attempts !== executionAttempts.get(id)) { afterCommit(() => completed.delete(id)); return; }
    event.result = result; event.status = "ready";
    // Scheduling advances when work finishes, independently of notification delivery.
    reviewed(event, result);
    const replaced: string[] = [];
    const notificationKey = (item: WakeInput) => item.workId ? `work:${item.workId}`
      : item.kind === "heartbeat" ? "legacy-heartbeat" : item.connectorId ? `connector:${item.connectorId}` : undefined;
    const key = notificationKey(event);
    if (key && unsolicited(event) && result.text.trim()) {
      for (const old of options.state().events) if (old.id !== id && old.agentId === event.agentId
        && notificationKey(old) === key && unsolicited(old) && old.status === "ready" && old.result?.text.trim()) {
        old.status = "cancelled"; old.finishedAt = now();
        old.result = { text: "", reason: "同一事项已有更新的检查结果" };
        replaced.push(old.id);
      }
    }
    options.commit();
    afterCommit(() => { completed.delete(id); for (const old of replaced) completed.delete(old); });
  }
  function saveFailure(id: string, result: WakeResult) {
    const event = options.state().events.find(item => item.id === id);
    if (!event || cancellations.has(id) || event.status === "cancelled") { failed.delete(id); return; }
    if (executionAttempts.has(id) && event.attempts !== executionAttempts.get(id)) { afterCommit(() => failed.delete(id)); return; }
    event.status = "failed"; event.finishedAt = now(); event.result = result;
    if (result.creditBlock) policy(event.agentId).creditBlock = result.creditBlock;
    reviewed(event, result, true);
    options.commit(); afterCommit(() => failed.delete(id));
    settle(event);
  }
  async function run(event: WakeRecord) {
    const eventId = event.id;
    const controller = new AbortController(); active.set(eventId, controller);
    try {
      const claimed = await mutate(() => {
      const current = options.state().events.find(item => item.id === eventId);
      if (!current || current.status !== "pending" || !options.valid(current) || cancellations.has(current.id) || paused || closed) return undefined;
      // The selection happened before acquiring this command. Another process
      // may have claimed a sibling run or consumed the remaining daily budget.
      if (current.availableAt > now() || options.busy(current) || options.state().events.some(item => item.id !== current.id && item.agentId === current.agentId && item.status === "running")
        || Object.values(options.state().policies).some(item => item.creditBlock?.ownerId === current.ownerId)) return undefined;
      const currentPolicy = policy(current.agentId);
      if (unsolicited(current)) {
        if (!currentPolicy.enabled) return undefined;
        if (!current.requestedReview && !current.ideasOnly && !(current.discovery && current.attempts === 1) && currentPolicy.evaluationDay === day(currentPolicy) && (currentPolicy.evaluationCount ?? 0) >= 24) return undefined;
        if (!current.requestedReview && current.ideasOnly && current.attempts !== 1 && currentPolicy.ideaDay === day(currentPolicy) && (currentPolicy.ideaCount ?? 0) >= 2) return undefined;
        if (!current.requestedReview && current.discovery && !current.ideasOnly && current.attempts !== 1 && currentPolicy.discoveryDay === day(currentPolicy) && (currentPolicy.discoveryCount ?? 0) >= 4) return undefined;
      }
      current.status = "running";
      current.attempts = (current.attempts ?? 0) + 1;
      const p = policy(current.agentId);
      p.workSequence = (p.workSequence ?? 0) + 1;
      review(current).lastStartedOrder = p.workSequence;
      if (unsolicited(current) && !current.requestedReview && (!current.discovery || current.attempts === 1)) {
        const p = policy(current.agentId);
        if (!current.ideasOnly) {
          if (p.evaluationDay !== day(p)) { p.evaluationDay = day(p); p.evaluationCount = 0; }
          p.evaluationCount = (p.evaluationCount ?? 0) + 1;
        }
        if (current.ideasOnly) {
          if (p.ideaDay !== day(p)) { p.ideaDay = day(p); p.ideaCount = 0; }
          p.ideaCount = (p.ideaCount ?? 0) + 1;
        } else if (current.discovery) {
          if (p.discoveryDay !== day(p)) { p.discoveryDay = day(p); p.discoveryCount = 0; }
          p.discoveryCount = (p.discoveryCount ?? 0) + 1;
        }
      }
      options.commit();
      return cloneStateValue(current);
      });
      if (!claimed) return;
      event = claimed;
      executionAttempts.set(eventId, event.attempts!);
      const result = await options.execute(event, controller.signal);
      if (closed || controller.signal.aborted) return;
      completed.set(eventId, result);
      await mutate(() => { saveResult(eventId, result); finish(eventId); });
    } catch (error) {
      console.warn('Agent wake execution interrupted', { eventId,
        frames: error instanceof Error ? [...error.stack?.matchAll(/\/server\/([A-Za-z0-9_.-]+:[0-9]+:[0-9]+)/g) ?? []].slice(0, 4).map(match => match[1]) : [],
        code: error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^[A-Z_]{1,80}$/.test(error.code) ? error.code : error instanceof Error ? error.name : 'UnknownError',
        ...(error instanceof ModelRequestError ? { diagnostics: error.diagnostics, status: error.status } : {}) });
      // Storage failures after generation retain the result. Execution errors are
      // recorded quietly, with no fabricated chat reply and no automatic replay.
      if (!completed.has(eventId) && !closed && !controller.signal.aborted) {
        const current = options.state().events.find(e => e.id === eventId);
        if (current && current.status === "running") {
          const insufficient = error && typeof error === 'object' && 'code' in error && error.code === 'CREDIT_INSUFFICIENT';
          const details = error && typeof error === 'object' && 'details' in error ? error.details as Record<string, unknown> | undefined : undefined;
          const requiredCredits = typeof details?.requiredCredits === 'number' && Number.isFinite(details.requiredCredits) && details.requiredCredits > 0 ? details.requiredCredits : undefined;
          let availableCredits: number | undefined;
          if (insufficient && requiredCredits === undefined) {
            try { availableCredits = await options.creditBalance?.(event.ownerId); } catch { /* Remain blocked until account state is readable. */ }
          }
          const result: WakeResult = { text: "", reason: insufficient ? '积分不足，自动检查已等待额度恢复' : "本次检查未完成，稍后再检查",
            billingNotice: createBillingNotice(error, event.ownerId)?.billingNotice,
            ...(insufficient ? { creditBlock: { ownerId: event.ownerId, since: now(), requiredCredits, availableCredits } } : {}) };
          failed.set(eventId, result);
          try { await mutate(() => saveFailure(eventId, result)); } catch { /* Retry terminal persistence/settlement, never execute again. */ }
        }
      }
    } finally { active.delete(eventId); }
  }
  async function tick(checkHeartbeat = true, startPending = true) {
    if (closed || ticking) return;
    ticking = true;
    try {
      for (const id of [...cancellations]) { try { await mutate(() => cancel(id)); } catch { /* Retry durable cancellation. */ } }
      for (const id of [...active.keys()]) {
        if (cancellations.has(id)) continue;
        const observed = options.state().events.find(e => e.id === id);
        if (observed && options.valid(observed) && (!unsolicited(observed) || policy(observed.agentId).enabled)) continue;
        await mutate(() => {
          const event = options.state().events.find(e => e.id === id);
          if (!event || !options.valid(event) || (unsolicited(event) && !policy(event.agentId).enabled)) cancel(id);
        });
      }
      for (const [id, result] of [...completed].reverse()) {
        try { await mutate(() => saveResult(id, result)); } catch { /* Keep the result and retry its transaction only. */ }
      }
      for (const [id, result] of [...failed]) await mutate(() => saveFailure(id, result));
      const unsettled = options.state().events.filter(event => {
        const status = event.status === "failed" || event.status === "cancelled" ? event.status : ["ready", "completed", "quiet"].includes(event.status) ? "ready" : undefined;
        return status && acknowledged.get(event.id) !== status;
      });
      for (const id of unsettled.map(event => event.id)) await mutate(() => {
        const event = options.state().events.find(item => item.id === id);
        if (event) settle(event);
      });
      for (const id of options.state().events.filter(event => event.status === "ready" && event.result).map(event => event.id)) {
        try { await mutate(() => finish(id)); } catch { /* Failed delivery transaction remains ready for retry. */ }
      }
      // Ready notifications above still deliver while billing is blocked. All
      // companions of the same payer share the hold, including across restarts.
      if (options.creditBalance) for (const p of Object.values(options.state().policies)) {
        const block = p.creditBlock;
        if (!block || now() < (creditCheckedAt.get(block.ownerId) ?? 0)) continue;
        creditCheckedAt.set(block.ownerId, now() + WAKE_TICK_MS);
        let available: number;
        try { available = await options.creditBalance(block.ownerId); } catch { continue; }
        if (!Number.isFinite(available)) continue;
        const recovered = block.requiredCredits !== undefined ? available >= block.requiredCredits
          : block.availableCredits !== undefined && available > block.availableCredits;
        if (!recovered && block.availableCredits !== undefined) continue;
        await mutate(() => {
          for (const current of Object.values(options.state().policies)) {
            // A newer failed run can replace the credit hold while the lookup awaits.
            if (current.creditBlock?.ownerId !== block.ownerId || current.creditBlock.since !== block.since) continue;
            if (recovered) { delete current.creditBlock; options.commit(); }
            else if (current.creditBlock.availableCredits === undefined) { current.creditBlock.availableCredits = available; options.commit(); }
          }
        });
      }
      // Negative admission uses the latest published snapshot. Selection and
      // the eventual claim both revalidate under the command's fresh state.
      const heartbeat = checkHeartbeat && !paused && options.enabled !== false;
      const retryDue = !paused && options.enabled !== false && options.state().events.some(event => event.discovery && event.status === "failed"
        && !event.result?.creditBlock && !creditBlocked(event.ownerId) && event.attempts === 1 && event.finishedAt !== undefined
        && now() >= event.finishedAt + 300_000 && options.valid(event) && policy(event.agentId).enabled);
      const pendingDue = startPending && !paused && active.size < 2 && options.state().events.some(event => pendingDisposition(event) !== "skip");
      if (!heartbeat && !retryDue && !pendingDue) return;
      const launches = await mutate(() => {
      const selected: WakeRecord[] = [];
      // Discovery is read-only apart from idempotent proposals. One delayed retry
      // retains the same run ID, scope and daily slot; it never retries user actions.
      if (!paused && options.enabled !== false) for (const event of options.state().events) {
        if (event.discovery && event.status === 'failed' && !event.result?.creditBlock && !creditBlocked(event.ownerId) && event.attempts === 1 && now() >= (event.finishedAt ?? now()) + 300_000 && options.valid(event) && policy(event.agentId).enabled) {
          event.status = 'pending'; event.availableAt = now(); delete event.result;
          options.commit();
        }
      }
      const heartbeatBefore = JSON.stringify(options.state().policies);
      if (checkHeartbeat && !paused && options.enabled !== false) for (const candidate of options.candidates()) {
        const p = policy(candidate.agentId);
        const r = review(candidate);
        const explicitDeadline = candidate.workId && Number.isFinite(candidate.nextReviewAt) ? candidate.nextReviewAt : undefined;
        const explicitlyDue = explicitDeadline !== undefined && explicitDeadline <= now();
        let reason = "等待复查时间";
        if (!p.enabled) reason = "主动关注已暂停";
        else if (creditBlocked(candidate.ownerId)) reason = '积分不足，等待额度恢复';
        else if (candidate.ideasOnly && p.ideaDay === day(p) && (p.ideaCount ?? 0) >= 2) reason = "今日点子回顾已完成";
        else if (candidate.discovery && !candidate.ideasOnly && p.discoveryDay === day(p) && (p.discoveryCount ?? 0) >= 4) reason = "今日主动回顾额度已用完";
        else if (!candidate.ideasOnly && p.evaluationDay === day(p) && (p.evaluationCount ?? 0) >= 24) reason = "今日检查额度已用完";
        else if (!candidate.hasOpenWork) reason = "没有待跟进的计划或约定";
        else if (!explicitlyDue && now() - candidate.lastHumanAt < 300_000) reason = "正在聊天，暂不主动打扰";
        else if ((explicitDeadline === undefined || explicitlyDue)
          && !options.state().events.some(e => e.agentId === candidate.agentId && (candidate.ideasOnly ? e.ideasOnly : !e.ideasOnly && (!candidate.workId || e.workId === candidate.workId)) && ["pending", "running"].includes(e.status))
          && (r.fingerprint !== candidate.fingerprint || now() >= r.nextReviewAt)) {
          const workPart = candidate.workId ? `-${wakeFingerprint(candidate.workId).slice(0, 16)}` : "";
          const id = `heartbeat-${candidate.agentId}${candidate.ideasOnly ? '-suggestions' : candidate.discovery ? '-ideas' : ''}${workPart}-${Math.floor(now() / WAKE_TICK_MS)}`;
          enqueue({ ...candidate, id, eventId: id, kind: "heartbeat", summary: "检查当前聊天、未完成计划与已明确的约定：现在有没有能主动推进的小事或值得告知的新信息？不要重复之前的消息，没有实际价值就安静结束。", occurredAt: new Date(now()).toISOString() });
          reason = "已安排一次检查";
        }
        observedChecks.set(candidate.agentId, { lastCheckedAt: now(), lastCheckReason: reason });
        if (p.lastCheckReason !== reason) { p.lastCheckReason = reason; p.lastCheckedAt = now(); }
      }
      for (const id of observedChecks.keys()) if (!options.state().policies[id]) observedChecks.delete(id);
      if (JSON.stringify(options.state().policies) !== heartbeatBefore) options.commit();
      // Older pending events win within one work item; least-recently serviced
      // work wins across items, so a hot connector cannot monopolize its agent.
      const pending = options.state().events.filter(event => event.status === "pending")
        .sort((a, b) => (review(a).lastStartedOrder ?? 0) - (review(b).lastStartedOrder ?? 0));
      for (const event of pending) {
        if (!startPending || paused) break;
        if (closed || active.size + selected.length >= 2) break;
        const disposition = pendingDisposition(event, selected);
        if (disposition === "skip") continue;
        if (disposition === "cancel") { cancel(event.id); continue; }
        selected.push(cloneStateValue(event));
      }
      return selected;
      });
      for (const event of launches) void run(event);
    } finally { ticking = false; }
  }
  function recover() {
    let changed = false;
    for (const event of options.state().events) if (event.status === "running") {
      event.status = "failed"; event.finishedAt = now(); event.result = { text: "", reason: "上次检查被重启中断，未重复执行" }; changed = true;
      reviewed(event, event.result, true);
    }
    if (changed) options.commit();
    for (const event of options.state().events) settle(event);
  }
  return { enqueue, tick, recover, policy, canNotify,
    isBusy: () => active.size > 0 || completed.size > 0 || failed.size > 0 || cancellations.size > 0 || ticking,
    cancelActive() { paused = true; for (const controller of active.values()) controller.abort(); },
    resume() { if (active.size) throw new Error("Cannot resume while wake execution is active"); paused = false; },
    view(agentId: string) {
      return cloneStateValue({ policy: { ...policy(agentId), ...observedChecks.get(agentId) }, tickSeconds: WAKE_TICK_MS / 1000, events: options.state().events.filter(e => e.agentId === agentId).slice(-30).reverse().map(({ summary: _summary, preparedText: _prepared, ...e }) => e) });
    },
    close() {
      closed = true; paused = true;
      for (const controller of active.values()) controller.abort();
      // Uncommitted results have not been acknowledged to a user. Shutdown
      // leaves their durable claims for recovery, instead of keeping isBusy()
      // permanently true when tick() can no longer retry them.
      completed.clear(); failed.clear(); cancellations.clear();
    },
  };
}
