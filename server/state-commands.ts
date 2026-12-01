import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { cloneDatabaseState, freezeStateValue } from "./database-snapshot.js";
import type { Database } from "./seed.js";
import type { ToolResultBodyWrite } from "./tool-result-bodies.js";
import { Immer, enablePatches, type Patch } from "immer";
import type { StateProjectionChanges } from "./database-projection.js";
import type { Message } from "../src/types.js";
import { cloneStateValue } from "./clone-state-value.js";
import { applyCommittedDelta, isCommittedStateDelta, isCommittedFullState, type StateReadResult } from "./committed-state.js";
enablePatches();

export interface StatePublication {
  fromRevision: number;
  /** Internal binding prevents a delayed notification from attaching changes to a newer snapshot. */
  toRevision?: number;
  messageChanges?: { upserts: readonly Message[]; removes: readonly { id: string; conversationId: string }[] };
  reset: boolean;
}
function messagePublication(base: Readonly<Database>, next: Readonly<Database>, patches: readonly Patch[]): StatePublication {
  const indices = new Set<number>(); let full = false;
  for (const { path } of patches) if (path[0] === "messages") {
    if (typeof path[1] === "number") indices.add(path[1]); else full = true;
  }
  const select = (rows: readonly Message[]) => full ? rows : [...indices].filter(index => index < rows.length).map(index => rows[index]);
  return publicationFromMessages(base.revision ?? 0, select(base.messages), select(next.messages));
}
function publicationFromMessages(fromRevision: number, previous: readonly Message[], next: readonly Message[]): StatePublication {
  const before = new Map(previous.map(message => [message.id, message])), after = new Map(next.map(message => [message.id, message]));
  const removes = previous.filter(message => !message.generating && (!after.has(message.id) || after.get(message.id)!.generating || after.get(message.id)!.conversationId !== message.conversationId)).map(({ id, conversationId }) => ({ id, conversationId }));
  const upserts = next.filter(message => !message.generating && before.get(message.id) !== message);
  return { fromRevision, reset: false, messageChanges: { removes, upserts } };
}

export interface StateCommandAdapter {
  acquire(): Promise<() => Promise<void>>;
  loadIfChanged(revision: number | null): Promise<StateReadResult>;
  /** Independent MVCC reader; never acquires the mutation lease. */
  readCommitted?(revision: number | null): Promise<StateReadResult>;
  /** Must resolve only after the durable transaction commits. */
  persist(database: Database, expectedRevision: number | null, resultBodies?: readonly ToolResultBodyWrite[], changes?: StateProjectionChanges): Promise<void>;
}
type Effect = () => void | Promise<void>;
type Phase = "draft" | "persist" | "closed";
type CommandContext = { draft: Database; phase: Phase; dirty: boolean; effects: Effect[]; resultBodies: Map<string, ToolResultBodyWrite> };
export type SyncResult<T> = T & (T extends PromiseLike<unknown> ? never : unknown);

export interface StateCommands {
  /** Stable facade. Writes are allowed only inside the synchronous command. */
  readonly db: Database;
  snapshot(): Readonly<Database>;
  revision(): number | null;
  mutate<T>(fn: (database: Database) => SyncResult<T>): Promise<T>;
  markDirty(): void;
  registerResultBody(body: ToolResultBodyWrite): void;
  afterCommit(effect: Effect): void;
  isMutating(): boolean;
  isUnavailable(): boolean;
  /** Reject future commands after a lost worker lease or other unsafe ownership change. */
  invalidate(error: unknown): void;
  refresh(): Promise<void>;
  close(): Promise<void>;
}

/** A short command queue; provider/network work belongs outside its callbacks. */
export function createStateCommands(options: {
  initial: Database;
  initialRevision?: number | null;
  adapter: StateCommandAdapter;
  onPublish?: (database: Readonly<Database>, publication: StatePublication) => void | Promise<void>;
  onEffectError?: (error: unknown) => void;
  onUnavailable?: (error: unknown) => void;
  /** Diagnostics only; failures cannot reject a command. */
  onQueueWait?: (milliseconds: number) => void;
}): StateCommands {
  const contexts = new AsyncLocalStorage<CommandContext>();
  // Freeze once through freezeStateValue below, synchronously before persist or
  // publication. It also registers immutable rows for projection reuse; Immer's
  // automatic freeze would traverse the same new array containers a second time.
  const immutable = new Immer({ autoFreeze: false });
  const freeze = freezeStateValue;
  let published = freeze(cloneDatabaseState(options.initial));
  let revision = options.initialRevision === undefined ? published.revision ?? 0 : options.initialRevision;
  let serial: Promise<unknown> = Promise.resolve();
  let refreshing: Promise<void> | undefined;
  let refreshStarted = false;
  let nextRefresh: Promise<void> | undefined;
  let closed = false;
  let unavailable = false;
  const report = (error: unknown) => {
    try { contexts.exit(() => options.onEffectError?.(error)); } catch { /* Diagnostics cannot reverse a durable commit. */ }
  };
  const failAvailability = (error: unknown) => {
    unavailable = true;
    try { contexts.exit(() => options.onUnavailable?.(error)); } catch (failure) { report(failure); }
  };
  const assertAvailable = () => {
    if (closed) throw new Error("State command executor is closed");
    if (unavailable) throw new Error("State command executor is unavailable");
  };
  const active = () => {
    const context = contexts.getStore();
    if (!context || context.phase !== "draft") throw new Error("Durable state writes require a synchronous state command");
    return context;
  };
  const current = () => {
    const context = contexts.getStore();
    return context?.phase === "draft" ? context.draft : published;
  };
  const db = new Proxy({} as Database, {
    get: (_target, key) => Reflect.get(current(), key),
    has: (_target, key) => Reflect.has(current(), key),
    ownKeys: () => Reflect.ownKeys(current()),
    getOwnPropertyDescriptor: (_target, key) => {
      const descriptor = Object.getOwnPropertyDescriptor(current(), key);
      return descriptor ? { ...descriptor, configurable: true } : undefined;
    },
    getPrototypeOf: () => Object.getPrototypeOf(current()),
    set: (_target, key, value) => Reflect.set(active().draft, key, value),
    deleteProperty: (_target, key) => Reflect.deleteProperty(active().draft, key),
    defineProperty: (_target, key, descriptor) => Reflect.defineProperty(active().draft, key, descriptor),
    setPrototypeOf: () => { throw new Error("State command facade prototype is fixed"); },
    preventExtensions: () => { throw new Error("State command facade cannot be frozen"); },
  });
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    try { assertAvailable(); }
    catch (error) { return Promise.reject(error); }
    const queuedAt = performance.now();
    const result = serial.then(() => {
      try { options.onQueueWait?.(performance.now() - queuedAt); } catch (error) { report(error); }
      // close() drains already-admitted commands. Lease failures prevent later
      // queued commands from executing against an uncertain lock owner.
      if (unavailable) throw new Error("State command executor is unavailable");
      return work();
    });
    serial = result.catch(() => {});
    return result;
  };
  const adopt = (fresh: StateReadResult): StatePublication | false | "retry" => {
    if (fresh === null) {
      if (revision !== null) throw new Error("PostgreSQL application state is missing");
      return false;
    }
    if (fresh === undefined) return false;
    if (revision !== null && (fresh.revision ?? 0) <= revision) return false;
    const previousRevision = revision ?? 0;
    if (isCommittedStateDelta(fresh)) {
      if (fresh.fromRevision !== revision) return "retry";
      const before = published;
      published = applyCommittedDelta(published, fresh);
      revision = fresh.revision;
      const ids = new Set([...fresh.delta.tables.messages.upserts.map(value => (JSON.parse(value).payload as Message).id), ...fresh.delta.tables.messages.deletes.map(key => key.id)]);
      if (!ids.size) return publicationFromMessages(previousRevision, [], []);
      return publicationFromMessages(previousRevision, before.messages.filter(message => ids.has(message.id)), published.messages.filter(message => ids.has(message.id)));
    }
    // This is already committed external state, safe to expose while our next
    // private draft is waiting for its own transaction acknowledgement.
    const database = isCommittedFullState(fresh) ? fresh.database : fresh;
    if (isCommittedFullState(fresh) && fresh.revision !== database.revision) throw new Error("Committed full state revision mismatch");
    published = freeze(cloneDatabaseState(database));
    revision = database.revision ?? 0;
    return { fromRevision: previousRevision, reset: true };
  };
  const readAndAdopt = async (reader: (revision: number | null) => Promise<StateReadResult>): Promise<StatePublication | undefined> => {
    for (let attempt = 0; ; attempt++) {
      const fresh = await reader(attempt < 4 ? revision : null);
      const result = adopt(fresh);
      if (result !== "retry") return result ? { ...result, toRevision: revision ?? 0 } : undefined;
      if (attempt >= 4) throw new Error("Committed state reader returned an incompatible base");
    }
  };
  const refreshUnderLease = () => readAndAdopt(value => options.adapter.loadIfChanged(value));
  const notify = (snapshot: Database, effects: Effect[], publication?: StatePublication) => {
    if (publication && publication.toRevision !== snapshot.revision) publication = { fromRevision: publication.fromRevision, reset: true };
    const confirmed = publication;
    contexts.exit(() => {
      const callbacks: Effect[] = [...(confirmed && options.onPublish ? [() => options.onPublish!(snapshot, confirmed)] : []), ...effects];
      for (const effect of callbacks) {
        // Invoke after release, outside both the draft context and command
        // queue's awaited work. Network effects never delay the next command.
        try { void Promise.resolve(effect()).catch(report); } catch (error) { report(error); }
      }
    });
  };
  const refreshCommitted = (): Promise<void> => {
    try { assertAvailable(); } catch (error) { return Promise.reject(error); }
    if (refreshing) {
      if (!refreshStarted) return refreshing;
      // A request arriving after revocation COMMIT must not reuse a read that
      // started before it. Coalesce those arrivals into the next MVCC read.
      if (!nextRefresh) nextRefresh = refreshing.then(() => {
        nextRefresh = undefined;
        return refreshCommitted();
      }, error => { nextRefresh = undefined; throw error; });
      return nextRefresh;
    }
    const reading = Promise.resolve().then(() => {
      refreshStarted = true;
      return readAndAdopt(value => options.adapter.readCommitted!(value));
    }).then(publication => {
      if (!closed && !unavailable && publication) notify(published, [], publication);
    });
    refreshing = reading.finally(() => { refreshing = undefined; refreshStarted = false; });
    return refreshing;
  };

  return {
    db,
    snapshot: () => published,
    revision: () => revision,
    isMutating: () => contexts.getStore()?.phase === "draft",
    isUnavailable: () => unavailable,
    invalidate: failAvailability,
    markDirty() { active().dirty = true; },
    registerResultBody(body) {
      const context = active(), key = JSON.stringify([body.id, body.contentVersion]);
      const previous = context.resultBodies.get(key);
      if (previous && !isDeepStrictEqual(previous, body)) throw new Error("Immutable tool result body conflict");
      context.resultBodies.set(key, Object.freeze({ ...body, body: Object.freeze({ ...body.body }) }));
    },
    afterCommit(effect) { active().effects.push(effect); },
    mutate<T>(fn: (database: Database) => SyncResult<T>): Promise<T> {
      if (contexts.getStore()?.phase === "draft") throw new Error("Nested state commands are not allowed; use the current draft");
      if (fn.constructor.name === "AsyncFunction") return Promise.reject(new Error("State command callbacks must be synchronous"));
      return enqueue(async () => {
        const release = await options.adapter.acquire();
        let context: CommandContext | undefined;
        let refreshed: StatePublication | undefined, committed = false, released = false;
        let publication: StatePublication | undefined, publicationRevision: number | undefined;
        let value!: T;
        let failure: unknown, failed = false;
        try {
          refreshed = await refreshUnderLease();
          const base = published;
          context = { draft: base, phase: "draft", dirty: false, effects: [], resultBodies: new Map() };
          const command = context;
          const [draft, patches] = immutable.produceWithPatches(base, candidate => {
            command.draft = candidate;
            const result = contexts.run(command, () => fn(db));
            if (result && (typeof result === "object" || typeof result === "function") && typeof (result as { then?: unknown }).then === "function") {
              void Promise.resolve(result).catch(report);
              throw new Error("State command callbacks must not return a thenable");
            }
            // Normalize returned draft references before produce revokes them;
            // invalid DTOs still fail before any durable transaction begins.
            value = cloneStateValue(result);
            if (command.dirty) candidate.revision = (revision ?? base.revision ?? 0) + 1;
          });
          context.draft = draft;
          context.phase = "persist";
          freeze(draft);
          if (!context.dirty && (context.resultBodies.size || !isDeepStrictEqual(draft, base))) throw new Error("State command changed data without marking it dirty");
          if (context.dirty) {
            await options.adapter.persist(draft, revision, [...context.resultBodies.values()], { base, patches });
            publication = refreshed ? { fromRevision: refreshed.fromRevision, reset: true } : messagePublication(base, draft, patches);
            publicationRevision = draft.revision;
            publication.toRevision = draft.revision;
            // An independent reader can observe this COMMIT (or a later one)
            // before the writer's acknowledgement arrives. Never regress it.
            if (revision === null || draft.revision! >= revision) { published = draft; revision = draft.revision!; }
            committed = true;
          }
        } catch (error) { failure = error; failed = true; }
        finally {
          if (context) context.phase = "closed"; // produce already revoked every draft, including failure paths
          try { await release(); released = true; }
          catch (error) {
            failAvailability(error);
            // COMMIT has already succeeded: preserve publication and return its
            // successful result, even if unlocking the lease became uncertain.
            if (!committed && !failed) { failure = error; failed = true; }
          }
        }
        if (released && !unavailable) notify(published, !failed ? context?.effects ?? [] : [], committed
          ? publicationRevision === published.revision ? publication : { fromRevision: publication?.fromRevision ?? 0, reset: true }
          : refreshed);
        if (failed) throw failure;
        return value;
      });
    },
    refresh() {
      if (contexts.getStore()?.phase === "draft") throw new Error("Cannot refresh inside a state command");
      if (options.adapter.readCommitted) {
        return refreshCommitted();
      }
      return enqueue(async () => {
        const release = await options.adapter.acquire();
        let changed: StatePublication | undefined;
        try { changed = await refreshUnderLease(); }
        finally {
          try { await release(); }
          catch (error) { failAvailability(error); throw error; }
        }
        if (changed && !unavailable) notify(published, [], changed);
      });
    },
    async close() { closed = true; await Promise.allSettled([serial, refreshing, nextRefresh]); },
  };
}
