import type { Database } from "./seed.js";
import type { AgentResultArtifact } from "./agent-result-store.js";
import { current, isDraft, type Draft } from "immer";
import { cloneStateValue } from "./clone-state-value.js";

const frozenEvidence = new WeakSet<object>();
const immutableArtifacts = new WeakSet<object>();
function deepFreeze(value: object): void {
  if (frozenEvidence.has(value)) return;
  for (const child of Object.values(value)) if (child && typeof child === "object") deepFreeze(child);
  Object.freeze(value);
  frozenEvidence.add(value);
}

/** Register only recursively frozen state; shallow Object.freeze is insufficient. */
export function freezeStateValue<T>(value: T): T {
  if (value && typeof value === "object") deepFreeze(value);
  return value;
}
export function isImmutableStateValue(value: unknown): value is object {
  return value !== null && typeof value === "object" && frozenEvidence.has(value);
}

/** Tool evidence is immutable by contract; withdrawal removes its reference. */
export function freezeResultArtifact<T extends AgentResultArtifact>(artifact: T): T {
  if (isDraft(artifact)) artifact = current(artifact as Draft<T>);
  deepFreeze(artifact);
  immutableArtifacts.add(artifact);
  return artifact;
}

/** Only values deep-frozen through this module qualify for reference caching. */
export function isImmutableResultArtifact(value: unknown): value is AgentResultArtifact {
  return value !== null && typeof value === "object" && immutableArtifacts.has(value);
}

/** Copy rollback state without duplicating immutable multi-megabyte evidence. */
export function cloneDatabaseState(database: Database): Database {
  const { agentResultArtifacts, ...mutable } = database;
  const snapshot: Database = cloneStateValue(mutable);
  if (Object.hasOwn(database, "agentResultArtifacts")) {
    snapshot.agentResultArtifacts = agentResultArtifacts === undefined ? undefined
      : Object.fromEntries(Object.entries(agentResultArtifacts).map(([key, value]) => [key, freezeResultArtifact(value)]));
  }
  return snapshot;
}
