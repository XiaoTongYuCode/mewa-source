import type { AgentAvatarActivity, AgentAvatarEvent, AvatarState } from "../avatar-types";
import { STATE_BY_ID } from "./bloub/states";

export interface AvatarBehaviorInput {
  activities: AgentAvatarActivity[];
  events: AgentAvatarEvent[];
  sleeping?: boolean;
  unread?: boolean;
}
export interface AvatarBehaviorSnapshot {
  state: AvatarState;
  /** A distinct expression ID restarts even two consecutive identical expressions. */
  playbackKey: string;
  /** Next wall-clock deadline; callers need only one timer, never a polling loop. */
  nextAt: number | null;
}
interface OneShot { state: AvatarState; key: string; runId: string; created: number; until: number; priority: number }
const MIN_DWELL = 250;
const phaseState: Record<AgentAvatarActivity["phase"], AvatarState> = {
  queued: "thinking", thinking: "wide", tool: "orbit", responding: "play",
};
const phasePriority = { queued: 0, thinking: 1, responding: 2, tool: 3 };
export const avatarStateDuration = (state: AvatarState): number => (STATE_BY_ID.get(state)?.duration ?? 2.4) * 1000;

/**
 * Deterministic controller for one already-authorized avatar scope. The host
 * filters conversation/principal visibility before passing snapshots here.
 * Base behavior and one-shot expressions are separate: completing a one-shot
 * always reveals the CURRENT behavior, including work or unread changes made
 * while it played.
 */
export class AvatarBehaviorController {
  private activities: AgentAvatarActivity[] = [];
  private sleeping = false;
  private unread = false;
  private explicit: OneShot | null = null;
  private automatic: OneShot | null = null;
  private seen = new Map<string, number>();
  private terminal = new Map<string, number>();
  private shown: AvatarState = "idle";
  private shownKey = "auto:idle";
  private shownAt = -Infinity;

  update(input: AvatarBehaviorInput, now = Date.now()): AvatarBehaviorSnapshot {
    this.sleeping = !!input.sleeping;
    this.unread = !!input.unread;
    for (const [id, expiry] of this.seen) if (expiry < now) this.seen.delete(id);
    for (const [id, expiry] of this.terminal) if (expiry < now) this.terminal.delete(id);
    // Sort a copied list: wire order and simultaneous event batches are stable.
    const events = [...input.events].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    for (const event of events) {
      if (event.type !== "expression" && event.type !== "notify") {
        this.terminal.set(event.runId, Math.max(now + 60_000, Date.parse(event.expiresAt) || 0));
      }
    }
    this.activities = this.sleeping ? [] : input.activities.filter((a) => !this.terminal.has(a.runId));
    if (this.automatic && this.activities.some((a) =>
      a.runId !== this.automatic!.runId && Date.parse(a.updatedAt) > this.automatic!.created)) this.automatic = null;
    if (this.sleeping) {
      this.explicit = null;
      this.automatic = null;
    }
    for (const event of events) {
      if (this.seen.has(event.id)) continue;
      const created = Date.parse(event.createdAt);
      const expiry = Date.parse(event.expiresAt);
      this.seen.set(event.id, Math.max(now + 60_000, Number.isFinite(expiry) ? expiry : now));
      // Legacy incoming-run notifications do not describe this viewer's unread
      // messages. Only read receipts drive the persistent notification default.
      if (event.type === "notify") continue;
      if (event.type === "cancelled") {
        if (this.explicit?.runId === event.runId) this.explicit = null;
        if (this.automatic?.runId === event.runId) this.automatic = null;
        continue;
      }
      if (this.sleeping || !Number.isFinite(created) || !Number.isFinite(expiry) || expiry <= now || created > now + 1000) continue;
      // A delayed terminal update from an older run must not interrupt newer work.
      const newerWork = this.activities.some((a) => a.runId !== event.runId && Date.parse(a.updatedAt) > created);
      if (event.type !== "expression" && newerWork) continue;
      const state: AvatarState | undefined = event.type === "expression" ? event.state
        : event.type === "completed" ? "wink" : "alert";
      if (!state || !STATE_BY_ID.has(state)) continue;
      const until = Math.min(expiry, created + avatarStateDuration(state));
      if (until <= now) continue;
      const shot: OneShot = { state, key: event.id, runId: event.runId, created, until,
        priority: event.type === "expression" ? 4 : event.type === "failed" ? 3 : 1 };
      if (event.type === "expression") this.explicit = shot;
      // A successful run commonly finishes just after the agent deliberately
      // winked. That same automatic wink is already represented on screen;
      // queuing it would visibly replay the expression under a different ID.
      else if (this.explicit?.state === shot.state && this.explicit.until > now) continue;
      else if (!this.automatic || this.automatic.until <= now || shot.priority >= this.automatic.priority) this.automatic = shot;
    }
    return this.sample(now);
  }

  sample(now = Date.now()): AvatarBehaviorSnapshot {
    if (this.explicit && this.explicit.until <= now) this.explicit = null;
    if (this.automatic && this.automatic.until <= now) this.automatic = null;
    const activity = [...this.activities].sort((a, b) =>
      phasePriority[b.phase] - phasePriority[a.phase] || Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
    const base: AvatarState = activity ? phaseState[activity.phase] : this.sleeping ? "sleep" : this.unread ? "notify" : "idle";
    const shot = this.explicit ?? this.automatic;
    const target = shot?.state ?? base;
    const key = shot?.key ?? `auto:${base}`;
    const immediate = !!shot || this.sleeping || this.shownKey !== `auto:${this.shown}`;
    const changeAt = this.shownAt + MIN_DWELL;
    if ((target !== this.shown || key !== this.shownKey) && (immediate || now >= changeAt)) {
      this.shown = target;
      this.shownKey = key;
      this.shownAt = now;
    }
    const deadlines = [this.explicit?.until, this.automatic?.until,
      key !== this.shownKey ? changeAt : undefined].filter((t): t is number => t !== undefined && t > now);
    return { state: this.shown, playbackKey: this.shownKey, nextAt: deadlines.length ? Math.min(...deadlines) : null };
  }
}
