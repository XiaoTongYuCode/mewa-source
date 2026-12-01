import test from "node:test";
import { Immer, enablePatches } from "immer";
import { freezeStateValue } from "./database-snapshot.js";
import assert from "node:assert/strict";
import { captureDatabaseProjection, diffDatabaseProjection, projectDatabase, databaseTableNames, prepareDatabaseProjectionDelta } from "./database-projection.js";
import { createSeed } from "./seed.js";
import { freezeResultArtifact } from "./database-snapshot.js";
enablePatches();

test("request key edits and tail appends preserve full projection ordinals without visiting unrelated payloads", () => {
  const immutable = new Immer(), initial = createSeed(); initial.revision = 1;
  initial.requests = JSON.parse('{"__proto__":{"messageId":"first","signature":"old"},"constructor":{"messageId":"second","signature":"old"},"last":{"messageId":"third","signature":"old"}}');
  let base = freezeStateValue(initial), baseline = captureDatabaseProjection(base);
  for (const change of [
    (draft: typeof base) => { draft.requests.last.signature = "updated"; },
    (draft: typeof base) => { draft.requests.tail = { messageId: "tail", signature: "new" }; },
    (draft: typeof base) => { draft.requests.last.signature = "again"; draft.requests.tail2 = { messageId: "tail2", signature: "new" }; draft.messages.push({ ...draft.messages[0], id: "multi-aggregate" }); },
  ]) {
    const [next, patches] = immutable.produceWithPatches(base, draft => { change(draft); draft.revision!++; });
    const oracle = diffDatabaseProjection(captureDatabaseProjection(base), captureDatabaseProjection(next));
    const guard = (requests: typeof base.requests) => new Proxy(requests, { get(target, key, receiver) {
      if (key === "__proto__" || key === "constructor") throw new Error("Unchanged request payload visited");
      return Reflect.get(target, key, receiver);
    } });
    const planned = prepareDatabaseProjectionDelta(baseline, { ...next, requests: guard(next.requests) }, { base: { ...base, requests: guard(base.requests) }, patches });
    assert.deepEqual(planned.delta, oracle);
    assert.equal(baseline.revision, base.revision, "the sparse request plan does not advance its accepted index");
    baseline = planned.accept(); base = next;
    const full = captureDatabaseProjection(base);
    for (const table of databaseTableNames) assert.deepEqual([...baseline.tables[table]].sort(), [...full.tables[table]].sort());
  }
});

test("request deletes, numeric insertion, replacement and pure insertion-order changes match full reconciliation", () => {
  const immutable = new Immer(), initial = createSeed(); initial.revision = 1;
  initial.requests = { first: { messageId: "first", signature: "old" }, second: { messageId: "second", signature: "old" } };
  let base = freezeStateValue(initial), baseline = captureDatabaseProjection(base);
  for (const change of [
    (draft: typeof base) => { const value = draft.requests.first; delete draft.requests.first; draft.requests.first = value; },
    (draft: typeof base) => { draft.requests["0"] = { messageId: "numeric", signature: "new" }; },
    (draft: typeof base) => { delete draft.requests.second; },
    (draft: typeof base) => { draft.requests = Object.fromEntries(Object.entries(draft.requests).reverse()); },
    (draft: typeof base) => { draft.requests = {}; },
  ]) {
    const [next, patches] = immutable.produceWithPatches(base, draft => { change(draft); draft.revision!++; });
    const oracle = diffDatabaseProjection(captureDatabaseProjection(base), captureDatabaseProjection(next));
    const planned = prepareDatabaseProjectionDelta(baseline, next, { base, patches });
    assert.deepEqual(planned.delta, oracle);
    baseline = planned.accept(); base = next;
  }
});

test("changed map references reconcile insertion-order changes that Immer does not encode as patches", () => {
  const immutable = new Immer(), initial = createSeed(); initial.revision = 1;
  const pair = () => ({ first: { value: 1 }, second: { value: 2 } });
  initial.auth = { accounts: {}, sessions: pair() as never, challenges: pair() as never, limits: pair() as never };
  initial.invitations = pair() as never;
  initial.agentWakes = { events: [], policies: pair() } as never;
  initial.agentContext = { scopes: pair() } as never;
  const base = freezeStateValue(initial), baseline = captureDatabaseProjection(base);
  const [next, patches] = immutable.produceWithPatches(base, draft => {
    for (const map of [draft.auth!.sessions, draft.auth!.challenges, draft.auth!.limits, draft.invitations!, draft.agentWakes!.policies, draft.agentContext!.scopes]) {
      const values = map as Record<string, unknown>, first = values.first;
      delete values.first; values.first = first;
    }
    draft.revision!++;
  });
  assert.deepEqual(patches.map(patch => patch.path), [["revision"]], "the reference safety net must cover genuinely absent patches");
  const planned = prepareDatabaseProjectionDelta(baseline, next, { base, patches });
  assert.deepEqual(planned.delta, diffDatabaseProjection(captureDatabaseProjection(base), captureDatabaseProjection(next)));
  assert.equal(planned.delta.tables.entries.upserts.length, 12);
});

test("patch-selected projection equals full capture for edits, identities, order, maps and section removal", () => {
  const immutable = new Immer(), initial = createSeed(); initial.revision = 1;
  const opaque: string = "constructor";
  initial.auth = { accounts: {}, sessions: {}, challenges: {}, limits: {} };
  let database = freezeStateValue(initial), baseline = captureDatabaseProjection(database), sequence = 0;
  const changes: Array<(draft: typeof database) => void> = [
    draft => { draft.messages[0].text = "nested edit"; },
    draft => { draft.messages.push({ ...draft.messages[0], id: "new-message" }); },
    draft => { draft.messages[0].id = "new-id"; },
    draft => { draft.messages.reverse(); },
    draft => { draft.messages.splice(1, 2); },
    draft => { draft.conversations[0].memberIds.reverse(); },
    draft => { draft.friendsByActor[opaque] = ["friend"]; },
    draft => { draft.auth!.sessions[opaque] = { actorId: "me" } as never; },
    draft => { draft.auth!.sessions[opaque] = { actorId: "other" } as never; },
    draft => { delete draft.auth!.sessions[opaque]; },
    draft => { draft.agentWork = { items: [{ id: "stable", title: "one" }, { title: "legacy ordinal" }] as never }; },
    draft => { draft.agentWork!.items[1].id = "now-stable"; },
    draft => { draft.agentWork!.items.reverse(); },
    draft => { draft.agentWork = undefined; },
    draft => { delete draft.auth; },
    draft => { draft.messages = []; },
  ];
  for (const change of changes) {
    const [next, patches] = immutable.produceWithPatches(database, draft => { change(draft); draft.revision!++; });
    freezeStateValue(next);
    const oracle = diffDatabaseProjection(captureDatabaseProjection(database), captureDatabaseProjection(next));
    const planned = prepareDatabaseProjectionDelta(baseline, next, { base: database, patches });
    assert.deepEqual(planned.delta, oracle, `change ${sequence++}`);
    baseline = planned.accept(); database = next;
    const full = captureDatabaseProjection(next);
    for (const table of databaseTableNames) assert.deepEqual([...baseline.tables[table]].sort(), [...full.tables[table]].sort());
  }
});

test("patch-selected validation rejects invalid rows and collisions with an untouched row before ACK", () => {
  const immutable = new Immer(), initial = createSeed(); initial.revision = 1;
  const database = freezeStateValue(initial), baseline = captureDatabaseProjection(database);
  for (const change of [
    (draft: typeof database) => { draft.messages[0].id = draft.messages[1].id; },
    (draft: typeof database) => { draft.messages[0].text = null as never; },
    (draft: typeof database) => { draft.principals[0].kind = "invalid" as never; },
    (draft: typeof database) => { draft.messages = null as never; },
    (draft: typeof database) => { draft.friendsByActor = null as never; },
  ]) {
    const [next, patches] = immutable.produceWithPatches(database, draft => { change(draft); draft.revision!++; });
    assert.throws(() => prepareDatabaseProjectionDelta(baseline, next, { base: database, patches }));
    assert.equal(baseline.revision, 1);
  }
});

test("deterministic mixed mutation sequence stays equivalent to full projection at every revision", () => {
  const immutable=new Immer(),initial=createSeed();initial.revision=1;
  initial.requests=JSON.parse('{"__proto__":{"messageId":"first","signature":"old"}}');
  initial.auth={accounts:{},sessions:{},challenges:{},limits:{}};
  let base=freezeStateValue(initial),index=captureDatabaseProjection(base),random=9317;
  for(let i=0;i<100;i++){
    random=(random*1664525+1013904223)>>>0;const operation=random%8;
    const[next,patches]=immutable.produceWithPatches(base,draft=>{
      if(operation===0)draft.messages.push({...initial.messages[0],id:`new-${i}`});
      else if(operation===1&&draft.messages.length)draft.messages.splice(random%draft.messages.length,1);
      else if(operation===2)draft.messages.reverse();
      else if(operation===3&&draft.messages.length)draft.messages[random%draft.messages.length].text=`edit-${i}`;
      else if(operation===4)draft.requests=Object.fromEntries([...Object.entries(draft.requests),[i%2?"constructor":"__proto__",{messageId:`opaque-${i}`,signature:`s-${i}`}]]);
      else if(operation===5)delete draft.requests[i%2?"constructor":"__proto__"];
      else if(operation===6)draft.auth!.accounts[`account-${i%3}`]={id:`owner-${i%3}`,email:`email-${i%3}`,createdAt:i,onboarded:true};
      else if(operation===7)delete draft.auth!.accounts[`account-${i%3}`];
      draft.revision!++;
    });
    const oracle=diffDatabaseProjection(captureDatabaseProjection(base),captureDatabaseProjection(next));
    const plan=prepareDatabaseProjectionDelta(index,next,{base,patches});assert.deepEqual(plan.delta,oracle,`mutation ${i}`);
    index=plan.accept();base=next;
  }
});

test("one message patch does not read unrelated message payloads during validation or encoding", () => {
  const immutable = new Immer(), initial = createSeed(); initial.revision = 1;
  const database = freezeStateValue(initial), baseline = captureDatabaseProjection(database);
  const [next, patches] = immutable.produceWithPatches(database, draft => { draft.messages[0].text = "changed"; draft.revision!++; });
  const guarded = { ...next, messages: new Proxy(next.messages, { get(target, key, receiver) {
    if (typeof key === "string" && /^\d+$/.test(key) && key !== "0") throw new Error("Unchanged message was visited");
    return Reflect.get(target, key, receiver);
  } }) };
  const planned = prepareDatabaseProjectionDelta(baseline, guarded, { base: database, patches });
  assert.equal(planned.mode, "selected");
  assert.equal(planned.delta.tables.messages.upserts.length, 1);
  assert.equal(planned.delta.tables.principals.upserts.length, 0);
  assert.equal(baseline.revision, 1, "planning does not advance baseline before durable ACK");
});

test("all verified immutable rows reuse encoding while one copied message and reorders remain visible",()=>{
  const initial=createSeed();initial.revision=1;
  const db=freezeStateValue(initial),before=captureDatabaseProjection(db),immutable=new Immer();
  const next=freezeStateValue(immutable.produce(db,draft=>{draft.messages[0].text="one changed message";draft.revision=2;}));
  const after=captureDatabaseProjection(next),delta=diffDatabaseProjection(before,after);
  assert.equal(delta.tables.messages.upserts.length,1);
  assert.equal(after.tables.messages.get(JSON.stringify([db.messages[1].id])),before.tables.messages.get(JSON.stringify([db.messages[1].id])));
  assert.equal(after.tables.principals.values().next().value,before.tables.principals.values().next().value);
  assert.equal(after.tables.conversations.values().next().value,before.tables.conversations.values().next().value);
  const reordered=freezeStateValue(immutable.produce(next,draft=>{draft.messages.reverse();draft.revision=3;}));
  assert.ok(diffDatabaseProjection(after,captureDatabaseProjection(reordered)).tables.messages.upserts.length>1);
});

test("projection snapshots retain immutable baselines and deltas omit unchanged evidence", () => {
  const db = createSeed();
  db.revision = 1;
  db.agentResultArtifacts = { evidence: { id: "evidence", ownerId: "me", agentId: "corn", conversationId: "direct-corn", runId: "run", toolName: "research", toolId: "tool", text: "evidence".repeat(100_000), contentVersion: "v1", createdAt: "2026-10-28", sources: [] } };
  const before = captureDatabaseProjection(db);
  db.messages[0].text = "Only this message changed";
  db.revision = 2;
  const delta = diffDatabaseProjection(before, captureDatabaseProjection(db));
  assert.equal(delta.tables.messages.upserts.length, 1);
  assert.equal(delta.tables.entries.upserts.length, 0);
  assert.equal(JSON.stringify(delta).includes("evidenceevidence"), false);
  assert.ok(JSON.stringify(delta).length < 5_000);
  assert.notEqual(JSON.parse([...before.tables.messages.values()][0].json).text, db.messages[0].text);
  assert.equal(databaseTableNames.reduce((sum, key) => sum + delta.tables[key].upserts.length + delta.tables[key].deletes.length, 0), 1);
});

test("projection does not mutate operational containers and uses stable entity keys for arrays", () => {
  const db = createSeed();
  db.agentWork = { items: ["one", "two"].map(id => ({ id, ownerId: "me", agentId: "corn", conversationId: "direct-corn", sourceKey: id, title: id, instruction: id, status: "waiting" as const, revision: 1, createdAt: "2026-10-28", updatedAt: "2026-10-28", step: 1, attempts: 0, taskHistory: [] })) };
  const before = structuredClone(db);
  const projection = projectDatabase(db);
  assert.deepEqual(db, before);
  assert.deepEqual(projection.entries.filter(row => row.collection === "agentWork.items").map(row => row.key), ["id:one", "id:two"]);
  db.revision = 1;
  const captured = captureDatabaseProjection(db);
  db.agentWork.items.shift();
  db.revision = 2;
  const delta = diffDatabaseProjection(captured, captureDatabaseProjection(db));
  assert.deepEqual(delta.tables.entries.deletes, [{ collection: "agentWork.items", key: "id:one" }]);
  assert.equal(JSON.parse(delta.tables.entries.upserts[0]).key, "id:two");
});

test("projection preserves opaque map keys including prototype-like names", () => {
  const db = createSeed();
  db.requests = JSON.parse('{"__proto__":{"messageId":"c1","signature":"a"},"constructor":{"messageId":"c2","signature":"b"}}');
  const projection = captureDatabaseProjection(db);
  assert.deepEqual([...projection.tables.entries.values()].filter(row => row.key.collection === "requests").map(row => row.key.key), ["__proto__", "constructor"]);
});

test("mutable evidence is always re-encoded, even when only nested source metadata changes", () => {
  const db = createSeed(); db.revision = 1;
  db.agentResultArtifacts = { evidence: { id: "evidence", ownerId: "me", agentId: "corn", conversationId: "direct-corn", runId: "run", toolName: "research", toolId: "tool", text: "original", contentVersion: "v1", createdAt: "2026-10-28", sources: [{ messageId: "c1", fingerprint: "old" }] } };
  const previous = captureDatabaseProjection(db);
  db.agentResultArtifacts.evidence.text = "changed";
  db.agentResultArtifacts.evidence.sources![0].fingerprint = "new";
  db.revision = 2;
  const delta = diffDatabaseProjection(previous, captureDatabaseProjection(db));
  assert.equal(delta.tables.entries.upserts.length, 1);
  assert.equal(JSON.parse(delta.tables.entries.upserts[0]).payload.text, "changed");
  assert.equal(JSON.parse(delta.tables.entries.upserts[0]).payload.sources[0].fingerprint, "new");
});

test("only deeply frozen evidence reuses its encoded row and reorders update its physical position", () => {
  const db = createSeed(); db.revision = 1;
  const artifact = { id: "first", ownerId: "me", agentId: "corn", conversationId: "direct-corn", runId: "run", toolName: "research", toolId: "tool", text: "evidence".repeat(100_000), contentVersion: "v1", createdAt: "2026-10-28", sources: [{ messageId: "c1", fingerprint: "v1" }] };
  const first = freezeResultArtifact(artifact);
  const second = freezeResultArtifact({ ...artifact, id: "second" });
  db.agentResultArtifacts = { first, second } as unknown as NonNullable<typeof db.agentResultArtifacts>;
  const before = captureDatabaseProjection(db), again = captureDatabaseProjection(db);
  const row = (snapshot: ReturnType<typeof captureDatabaseProjection>, id: string) => [...snapshot.tables.entries.values()].find(row => row.key.collection === "agentResultArtifacts" && row.key.key === id)!;
  assert.equal(row(before, "first"), row(again, "first"), "the exact encoded row is reused, so neither body encoding nor body comparison runs");
  db.agentResultArtifacts = { second, first } as unknown as NonNullable<typeof db.agentResultArtifacts>;
  db.revision = 2;
  const reordered = captureDatabaseProjection(db);
  assert.notEqual(row(before, "first"), row(reordered, "first"));
  assert.equal(JSON.parse(row(reordered, "first").json).position, 1);
  assert.equal(diffDatabaseProjection(before, reordered).tables.entries.upserts.length, 2);
  assert.equal(row(reordered, "first"), row(captureDatabaseProjection(db), "first"));
});

test("shallow-frozen evidence cannot hide changes inside its mutable sources array", () => {
  const db = createSeed(); db.revision = 1;
  const artifact = Object.freeze({ id: "evidence", ownerId: "me", agentId: "corn", conversationId: "direct-corn", runId: "run", toolName: "research", toolId: "tool", text: "original", contentVersion: "v1", createdAt: "2026-10-28", sources: [{ messageId: "c1", fingerprint: "old" }] });
  db.agentResultArtifacts = { evidence: artifact };
  const previous = captureDatabaseProjection(db);
  artifact.sources[0].fingerprint = "changed"; db.revision = 2;
  const delta = diffDatabaseProjection(previous, captureDatabaseProjection(db));
  assert.equal(delta.tables.entries.upserts.length, 1);
  assert.equal(JSON.parse(delta.tables.entries.upserts[0]).payload.sources[0].fingerprint, "changed");
});
