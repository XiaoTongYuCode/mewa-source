import test from "node:test";
import assert from "node:assert/strict";
import { createSeed, type Database } from "./seed.js";
import { captureDatabaseProjection, diffDatabaseProjection } from "./database-projection.js";
import { applyCommittedDelta, isCommittedStateDelta, isCommittedFullState, type CommittedStateDelta } from "./committed-state.js";
import { freezeStateValue } from "./database-snapshot.js";

function update(before: Database, after: Database): CommittedStateDelta {
  const delta = diffDatabaseProjection(captureDatabaseProjection(before), captureDatabaseProjection({ ...after, revision: (before.revision ?? 0) + 1 }));
  return { kind: "delta", fromRevision: before.revision ?? 0, revision: after.revision!, delta: { ...delta, revision: after.revision! } };
}
function fixture() {
  const db = createSeed(); db.revision = 1;
  db.auth = { accounts: {}, sessions: { session: { actorId: "me", expiresAt: 2_000_000_000_000 } }, challenges: {}, limits: {} };
  db.agentWakes = { events: [], policies: {} };
  db.agentIdeas = { items: [] };
  return db;
}

test("committed delta reconstructs memberships, positions, maps and removed sections without mutating its base", () => {
  const base = freezeStateValue(fixture()), next = structuredClone(base);
  next.revision = 4;
  next.messages[0].text = "new committed text";
  next.messages.splice(1, 1);
  next.messages.reverse();
  next.conversations[0].memberIds = next.conversations[0].memberIds.slice(1).reverse();
  next.conversations[1].name = "Updated title";
  next.auth!.sessions = {};
  next.auth!.accounts.owner = { id: "me", email: "owner@example.test", createdAt: 1, onboarded: false };
  next.friendsByActor.me = [...(next.friendsByActor.me ?? [])].reverse();
  next.requests.new = { messageId: next.messages[0].id, signature: "test" };
  delete next.agentIdeas;
  const fresh = applyCommittedDelta(base, update(base, next));
  assert.deepEqual(fresh, next);
  assert.equal(fresh.principals, base.principals);
  assert.equal(fresh.agentWakes, base.agentWakes);
  const unaffected = base.messages.find(row => row.id === next.messages[0].id)!;
  assert.equal(fresh.messages.find(row => row.id === unaffected.id), unaffected);
  assert.equal(base.auth!.sessions.session.actorId, "me");
  assert(Object.isFrozen(fresh) && Object.isFrozen(fresh.messages));
  assert.throws(() => applyCommittedDelta({ ...base, revision: 2 }, update(base, next)), /base revision/);
});

test("large history append and position-stable edit avoid sorting and preserve all untouched payloads", () => {
  const before = fixture();
  before.messages = Array.from({ length: 10_000 }, (_, i) => ({ ...before.messages[0], id: `m-${i}`, text: `message ${i}` }));
  const base = freezeStateValue(before), next = structuredClone(base); next.revision = 2;
  next.messages[1234].text = "updated";
  next.messages.push({ ...next.messages[0], id: "tail", text: "new tail" });
  const delta = update(base, next);
  const sorting = Array.prototype.sort;
  let fresh: Database;
  try {
    Array.prototype.sort = () => { throw new Error("unexpected history sort"); };
    fresh = applyCommittedDelta(base, delta);
  } finally { Array.prototype.sort = sorting; }
  assert.deepEqual(captureDatabaseProjection(fresh), captureDatabaseProjection(next));
  assert.equal(fresh.messages[1233], base.messages[1233]);
  assert.equal(fresh.messages[9999], base.messages[9999]);
  assert.notEqual(fresh.messages[1234], base.messages[1234]);
});

test("entry map delete/reinsert and leading delete preserve durable key positions", () => {
  const before = fixture();
  before.auth!.sessions = Object.fromEntries(["opaque:a", "opaque:b", "__proto__"].map(actorId => [actorId, { actorId, expiresAt: 10 }]));
  let base = freezeStateValue(before);
  for (const keys of [["opaque:b", "__proto__", "opaque:a"], ["__proto__", "opaque:a"]]) {
    const next = structuredClone(base); next.revision!++;
    next.auth!.sessions = Object.fromEntries(keys.map(key => [key, base.auth!.sessions[key]]));
    const fresh = applyCommittedDelta(base, update(base, next));
    assert.deepEqual(Object.keys(fresh.auth!.sessions), keys);
    assert.deepEqual(captureDatabaseProjection(fresh), captureDatabaseProjection(next));
    base = fresh;
  }
});

test("legacy root attributes cannot collide with the committed delta discriminant", () => {
  assert.equal(isCommittedStateDelta(Object.assign(fixture(), { kind: "delta" })), false);
  assert.equal(isCommittedFullState(Object.assign(fixture(), { kind: "full" })), false);
  const before = fixture(), after = { ...before, revision: 2 };
  assert.equal(isCommittedStateDelta(update(before, after)), true);
});

test("committed entry array edits preserve stable ids and map special keys as own data", () => {
  const before = fixture();
  before.agentWakes!.events = [{ id: "a", status: "ready" }, { id: "b", status: "ready" }] as never;
  const base = freezeStateValue(before), next = structuredClone(base); next.revision = 2;
  next.agentWakes!.events = [{ id: "b", status: "delivered" }, { id: "c", status: "ready" }] as never;
  next.auth!.sessions = Object.fromEntries([["__proto__", { actorId: "me", expiresAt: 10 }]]);
  const fresh = applyCommittedDelta(base, update(base, next));
  assert.deepEqual(fresh, next);
  assert(Object.hasOwn(fresh.auth!.sessions, "__proto__"));
  assert.equal(Object.getPrototypeOf(fresh.auth!.sessions), Object.prototype);
  assert.equal(fresh.messages, base.messages);
});
