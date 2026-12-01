import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createStateCommands, type StateCommandAdapter, type StatePublication } from "./state-commands.js";
import { createSeed, type Database } from "./seed.js";
import { createPostgresDatabaseStore } from "./database-store.js";
import { captureDatabaseProjection, diffDatabaseProjection } from "./database-projection.js";

function gate() {
  let resolve!: () => void;
  return { promise: new Promise<void>(done => { resolve = done; }), open: () => resolve() };
}
function fixture(options: { persist?: StateCommandAdapter["persist"]; release?: () => Promise<void> } = {}) {
  const initial = createSeed(); initial.revision = 1;
  let stored = structuredClone(initial), writes = 0, held = false;
  const adapter: StateCommandAdapter = {
    async acquire() { assert.equal(held, false); held = true; return async () => { held = false; await options.release?.(); }; },
    async loadIfChanged(revision) { assert.equal(held, true); return revision === stored.revision ? undefined : structuredClone(stored); },
    async persist(draft, expected) {
      assert.equal(held, true); assert.equal(expected, stored.revision);
      await options.persist?.(draft, expected);
      stored = structuredClone(draft); writes++;
    },
  };
  return { initial, adapter, writes: () => writes, held: () => held, stored: () => stored,
    external: (change: (db: Database) => void) => { change(stored); stored.revision!++; } };
}

test("pending asynchronous commits expose only published state and serialize draft creation", async () => {
  const entered = gate(), finish = gate();
  let first = true;
  const f = fixture({ persist: async () => { if (first) { first = false; entered.open(); await finish.promise; } } });
  const commands = createStateCommands({ initial: f.initial, adapter: f.adapter });
  let leaked!: Database["messages"][number];
  const a = commands.mutate(db => { db.messages[0].text = "A"; leaked = db.messages[0]; commands.markDirty(); return db.messages[0]; });
  await entered.promise;
  assert.equal(commands.snapshot().messages[0].text, f.initial.messages[0].text);
  assert.equal(commands.db.messages[0].text, f.initial.messages[0].text);
  assert.throws(() => { leaked.text = "cannot change a pending draft"; }, TypeError);
  let bEntered = false;
  const b = commands.mutate(db => { bEntered = true; assert.equal(db.messages[0].text, "A"); db.messages[1].text = "B"; commands.markDirty(); });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bEntered, false);
  finish.open();
  const result = await a; await b;
  result.text = "caller owns the DTO";
  assert.equal(commands.snapshot().messages[0].text, "A");
  assert.equal(commands.snapshot().messages[1].text, "B");
  assert.equal(commands.revision(), 3);
  await commands.close();
});

test("a failed draft is discarded before the next command and cannot erase its successful state", async () => {
  const entered = gate(), finish = gate(); let first = true;
  const f = fixture({ persist: async () => { if (first) { first = false; entered.open(); await finish.promise; throw new Error("fixture commit failure"); } } });
  const commands = createStateCommands({ initial: f.initial, adapter: f.adapter });
  const a = commands.mutate(db => { db.messages[0].text = "failed A"; commands.markDirty(); });
  const rejected = assert.rejects(a, /fixture commit failure/);
  await entered.promise;
  const b = commands.mutate(db => { assert.equal(db.messages[0].text, f.initial.messages[0].text); db.messages[1].text = "successful B"; commands.markDirty(); });
  finish.open(); await rejected; await b;
  assert.equal(f.writes(), 1);
  assert.equal(commands.snapshot().messages[0].text, f.initial.messages[0].text);
  assert.equal(commands.snapshot().messages[1].text, "successful B");
  await commands.close();
});

test("commands refresh authority before authorization and ordinary reads cannot write", async () => {
  const f = fixture();
  const commands = createStateCommands({ initial: f.initial, adapter: f.adapter });
  assert.throws(() => { commands.db.revision = 100; }, /synchronous state command/);
  assert.throws(() => { commands.db.messages[0].text = "outside"; }, TypeError);
  assert.throws(() => { commands.snapshot().messages.push(f.initial.messages[0]); }, TypeError);
  f.external(db => { db.conversations[0].memberIds = []; });
  await assert.rejects(commands.mutate(db => {
    if (!db.conversations[0].memberIds.length) throw new Error("membership revoked");
    commands.markDirty();
  }), /membership revoked/);
  assert.equal(f.writes(), 0);
  assert.deepEqual(commands.snapshot().conversations[0].memberIds, []);
  f.external(db => { db.messages[0].text = "external writer"; });
  await commands.refresh();
  assert.equal(commands.snapshot().messages[0].text, "external writer");
  await commands.close();
});

test("async callbacks, thenables, nested commands and unmarked writes fail before persistence", async () => {
  const f = fixture();
  const commands = createStateCommands({ initial: f.initial, adapter: f.adapter });
  let ran = false;
  // @ts-expect-error Async callbacks are also rejected by the public TS contract.
  await assert.rejects(commands.mutate(async () => { ran = true; }), /synchronous/);
  assert.equal(ran, false);
  // @ts-expect-error Returning a Promise from an ordinary function is forbidden.
  await assert.rejects(commands.mutate(() => Promise.resolve(1)), /thenable/);
  await assert.rejects(commands.mutate(() => { commands.mutate(() => 1); }), /Nested/);
  await assert.rejects(commands.mutate(db => { db.messages[0].text = "not marked"; }), /without marking/);
  assert.throws(() => commands.markDirty(), /synchronous/);
  assert.throws(() => commands.afterCommit(() => {}), /synchronous/);
  assert.equal(f.writes(), 0);
  await commands.close();
});

test("non-cloneable results fail before persistence and escaped asynchronous child references stay frozen", async () => {
  const f = fixture();
  const commands = createStateCommands({ initial: f.initial, adapter: f.adapter });
  await assert.rejects(commands.mutate(db => { db.messages[0].text = "not committed"; commands.markDirty(); return () => {}; }), /could not be cloned|could not clone/i);
  assert.equal(f.writes(), 0);
  let child!: Database["messages"][number];
  await commands.mutate(db => { child = db.messages[0]; commands.markDirty(); });
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => { child.text = "late callback"; }, TypeError);
  assert.equal(commands.snapshot().messages[0].text, f.initial.messages[0].text);
  await commands.close();
});

test("after-commit effects run without a lease or draft, do not hold the queue, and cannot reverse success", async () => {
  const f = fixture(), effectGate = gate();
  const errors: unknown[] = []; let effects = 0, published = 0;
  const commands = createStateCommands({ initial: f.initial, adapter: f.adapter,
    onPublish: () => { assert.equal(f.held(), false); assert.equal(commands.isMutating(), false); published++; }, onEffectError: error => errors.push(error) });
  const result = await commands.mutate(db => {
    db.messages[0].text = "committed"; commands.markDirty();
    commands.afterCommit(() => { assert.equal(f.held(), false); assert.equal(commands.isMutating(), false); effects++; throw new Error("effect failed"); });
    commands.afterCommit(async () => { await effectGate.promise; effects++; });
    return "success";
  });
  assert.equal(result, "success"); assert.equal(effects, 1); assert.equal(errors.length, 1);
  await commands.mutate(db => { db.messages[1].text = "next command is not blocked by an effect"; commands.markDirty(); });
  assert.equal(published, 2);
  effectGate.open(); await new Promise(resolve => setImmediate(resolve)); assert.equal(effects, 2);
  await commands.close();
});

test("a successful commit followed by lease-release failure stays published and successful but closes admission", async () => {
  const f = fixture({ release: async () => { throw new Error("unlock outcome unknown"); } });
  const failures: unknown[] = []; let effects = 0;
  const commands = createStateCommands({ initial: f.initial, adapter: f.adapter, onUnavailable: error => failures.push(error), onPublish: () => { effects++; } });
  assert.equal(await commands.mutate(db => { db.messages[0].text = "durably committed"; commands.markDirty(); commands.afterCommit(() => { effects++; }); return "committed"; }), "committed");
  assert.equal(f.writes(), 1); assert.equal(commands.snapshot().messages[0].text, "durably committed");
  assert.equal(commands.revision(), 2); assert.equal(commands.isUnavailable(), true); assert.equal(failures.length, 1);
  assert.equal(effects, 0, "external effects cannot run under an uncertain still-held lease");
  await assert.rejects(commands.mutate(() => "later"), /unavailable/);
  await commands.close();
});

test("empty storage accepts an explicit initialRevision null and close drains admitted commands", async () => {
  const initial = createSeed(); initial.revision = 0;
  let saved: Database | undefined;
  const commands = createStateCommands({ initial, initialRevision: null, adapter: {
    async acquire() { return async () => {}; }, async loadIfChanged(revision) { return saved && revision !== saved.revision ? saved : saved ? undefined : null; },
    async persist(db, revision) { assert.equal(revision, saved?.revision ?? null); saved = structuredClone(db); },
  } });
  const work = commands.mutate(db => { db.messages[0].text = "initial import"; commands.markDirty(); });
  const closed = commands.close();
  await work; await closed;
  assert.equal(saved!.revision, 1);
  assert.equal(commands.snapshot().messages[0].text, "initial import");
  await assert.rejects(commands.mutate(() => 1), /closed/);
});

const url = process.env.MEWA_TEST_DATABASE_URL;
test("state commands use real PostgreSQL CAS and preserve independent-writer updates after rollback", { skip: !url }, async () => {
  const admin = new Pool({ connectionString: url });
  const schema = `commands_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const store = await createPostgresDatabaseStore({ connectionString: connection.href });
  const external = await createPostgresDatabaseStore({ connectionString: connection.href });
  const initial = createSeed(); initial.revision = 1;
  await store.importDatabase(initial);
  const commands = createStateCommands({ initial, adapter: { acquire: () => store.acquireLease(), loadIfChanged: revision => store.loadIfChanged(revision), persist: (db, expected) => store.save(db, expected) } });
  try {
    const fresh = (await external.load())!; fresh.messages[0].text = "external writer preserved"; fresh.revision = 2; await external.save(fresh, 1);
    await admin.query(`CREATE FUNCTION ${schema}.reject_command() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.text='reject command' THEN RAISE EXCEPTION 'fixture command failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_command BEFORE INSERT OR UPDATE ON ${schema}.mewa_messages FOR EACH ROW EXECUTE FUNCTION ${schema}.reject_command()`);
    await assert.rejects(commands.mutate(db => { db.messages[1].text = "reject command"; commands.markDirty(); }));
    assert.equal(commands.snapshot().messages[0].text, "external writer preserved");
    await commands.mutate(db => { db.messages[1].text = "success after failure"; commands.markDirty(); });
    assert.deepEqual(await external.load(), commands.snapshot());
    assert.equal(commands.revision(), 3);
  } finally {
    await commands.close(); await store.close(); await external.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end();
  }
});

test("async continuations inheriting a command context cannot mutate during persistence", async () => {
  const entered = gate(), finish = gate(), attempted = gate();
  const f = fixture({ persist: async () => { entered.open(); await finish.promise; } });
  const commands = createStateCommands({ initial: f.initial, adapter: f.adapter });
  const errors: unknown[] = [];
  const writing = commands.mutate(db => {
    const child = db.messages[0];
    db.messages[0].text = "candidate"; commands.markDirty();
    setImmediate(() => {
      for (const attempt of [() => { db.revision = 100; }, () => { db.messages[0].text = "late facade write"; }, () => { child.text = "late child write"; }, () => commands.markDirty()]) {
        try { attempt(); } catch (error) { errors.push(error); }
      }
      attempted.open();
    });
  });
  await entered.promise; await attempted.promise;
  assert.equal(errors.length, 4);
  assert.equal(commands.snapshot().messages[0].text, f.initial.messages[0].text);
  finish.open(); await writing;
  assert.equal(commands.snapshot().messages[0].text, "candidate");
  await commands.close();
});

test("multiple synchronous domain changes and dirty marks form one atomic command", async () => {
  const f = fixture();
  const commands = createStateCommands({ initial: f.initial, adapter: f.adapter });
  await commands.mutate(db => {
    const messageCommand = () => { db.messages[0].text = "one aggregate change"; commands.markDirty(); };
    const identityCommand = () => { db.principals[0].name = "another aggregate change"; commands.markDirty(); };
    messageCommand(); identityCommand();
  });
  assert.equal(f.writes(), 1);
  assert.equal(commands.revision(), 2);
  assert.equal(commands.snapshot().messages[0].text, "one aggregate change");
  assert.equal(commands.snapshot().principals[0].name, "another aggregate change");
  await commands.close();
});

test("release failure after a rejected command keeps the original failure and makes later admission unavailable", async () => {
  const f = fixture({ release: async () => { throw new Error("release failed too"); } });
  const commands = createStateCommands({ initial: f.initial, adapter: f.adapter });
  await assert.rejects(commands.mutate(db => { db.messages[0].text = "discard me"; throw new Error("business validation failed"); }), /business validation failed/);
  assert.equal(commands.snapshot().messages[0].text, f.initial.messages[0].text);
  assert.equal(f.writes(), 0); assert.equal(commands.isUnavailable(), true);
  await assert.rejects(commands.refresh(), /unavailable/);
  await commands.close();
});

test("ownership invalidation during persistence preserves a successful commit but suppresses old-owner effects", async () => {
  const entered = gate(), finish = gate();
  const f = fixture({ persist: async () => { entered.open(); await finish.promise; } });
  let effects = 0;
  const commands = createStateCommands({ initial: f.initial, adapter: f.adapter, onPublish: () => { effects++; } });
  const writing = commands.mutate(db => { db.messages[0].text = "committed before lease handoff"; commands.markDirty(); commands.afterCommit(() => { effects++; }); return "saved"; });
  await entered.promise;
  commands.invalidate(new Error("worker leadership lost"));
  finish.open();
  assert.equal(await writing, "saved");
  assert.equal(commands.snapshot().messages[0].text, "committed before lease handoff");
  assert.equal(effects, 0);
  await assert.rejects(commands.mutate(() => 1), /unavailable/);
  await commands.close();
});

test("independent committed reads finish during pending writes and old read completions cannot regress publication", async () => {
  const entered=gate(), finish=gate(), readEntered=gate(), readFinish=gate();
  const f=fixture({persist:async()=>{entered.open();await finish.promise;}});
  let reads=0;
  const commands=createStateCommands({initial:f.initial,adapter:{...f.adapter,async readCommitted(){
    reads++; const snapshot=structuredClone(f.stored());
    if(reads===2){readEntered.open();await readFinish.promise;}
    return snapshot;
  }}});
  const writing=commands.mutate(db=>{db.messages[0].text="committed next";commands.markDirty();});
  await entered.promise;
  await commands.refresh();
  assert.equal(commands.revision(),1);
  const stale=commands.refresh(); await readEntered.promise;
  const later=commands.refresh();
  assert.notEqual(later,stale,"a later request must start a fresh MVCC read");
  finish.open();await writing;
  assert.equal(commands.revision(),2);
  readFinish.open();await stale;await later;
  assert.equal(commands.revision(),2);assert.equal(commands.snapshot().messages[0].text,"committed next");
  await commands.close();
});

test("requests arriving after session revocation cannot share a delayed read that started before it",async()=>{
  const f=fixture(),entered=gate(),finish=gate();let reads=0;
  const commands=createStateCommands({initial:f.initial,adapter:{...f.adapter,async readCommitted(){
    reads++;const snapshot=structuredClone(f.stored());
    if(reads===1){entered.open();await finish.promise;}
    return snapshot;
  }}});
  const before=commands.refresh();await entered.promise;
  f.external(db=>{db.auth={accounts:{},sessions:{},challenges:{},limits:{}};});
  const after=commands.refresh(),coalesced=commands.refresh();assert.equal(after,coalesced);
  finish.open();await before;await after;
  assert.equal(reads,2);assert.equal(commands.revision(),2);assert.deepEqual(commands.snapshot().auth?.sessions,{});
  await commands.close();
});

test("a newer committed snapshot observed before writer acknowledgement cannot be overwritten by the delayed acknowledgement", async () => {
  const entered=gate(), finish=gate();
  const f=fixture({persist:async()=>{entered.open();await finish.promise;}});
  const future=structuredClone(f.initial);future.revision=3;future.messages[0].text="later independently committed state";
  const publications: Array<{ revision: number; publication: StatePublication }> = [];
  const commands=createStateCommands({initial:f.initial,adapter:{...f.adapter,async readCommitted(){return future;}},onPublish:(snapshot,publication)=>{publications.push({revision:snapshot.revision!,publication});}});
  const writing=commands.mutate(db=>{db.messages[0].text="revision two";commands.markDirty();return "durable";});
  await entered.promise;await commands.refresh();
  assert.equal(commands.revision(),3);
  finish.open();assert.equal(await writing,"durable");
  assert.equal(commands.revision(),3);assert.equal(commands.snapshot().messages[0].text,"later independently committed state");
  assert.ok(publications.every(item => item.revision === 3 && item.publication.reset), "revision-two changes cannot be attached to revision three");
  await commands.close();
});

test("publication covers an intervening lease refresh with reset, then emits exact local message changes", async () => {
  const f=fixture(), publications: StatePublication[]=[];
  const commands=createStateCommands({initial:f.initial,adapter:f.adapter,onPublish:(_db,pub)=>{publications.push(pub);}});
  f.external(db=>{db.messages[0].text="external";});
  await commands.mutate(db=>{db.messages[1].text="local";commands.markDirty();});
  assert.equal(publications[0].reset,true);assert.equal(publications[0].fromRevision,1);
  const old=commands.snapshot().messages[0];
  await commands.mutate(db=>{db.messages[0].id="replacement-id";db.messages[0].conversationId="replacement-scope";commands.markDirty();});
  assert.equal(publications[1].reset,false);assert.equal(publications[1].fromRevision,3);
  assert.deepEqual(publications[1].messageChanges?.removes,[{id:old.id,conversationId:old.conversationId}]);
  assert.equal(publications[1].messageChanges?.upserts[0].id,"replacement-id");
  await commands.close();
});

test("a delta whose base advanced during read is retried before refresh reports fresh authority",async()=>{
  const f=fixture(),entered=gate(),finish=gate();let reads=0;
  const second=structuredClone(f.initial);second.revision=2;second.messages[0].text="second";
  const third=structuredClone(second);third.revision=3;third.messages[1].text="third";
  const intermediate=diffDatabaseProjection(captureDatabaseProjection(f.initial),captureDatabaseProjection(second));
  const delta={...intermediate,revision:3,tables:{...intermediate.tables,messages:diffDatabaseProjection(captureDatabaseProjection(second),captureDatabaseProjection(third)).tables.messages}};
  const commands=createStateCommands({initial:f.initial,adapter:{...f.adapter,async readCommitted(revision){reads++;if(reads===1){entered.open();await finish.promise;return{kind:"delta",fromRevision:1,revision:3,delta};}assert.equal(revision,2);return third;}}});
  const reading=commands.refresh();await entered.promise;
  await commands.mutate(db=>{db.messages[0].text="second";commands.markDirty();});
  finish.open();await reading;
  assert.equal(reads,2);assert.equal(commands.revision(),3);assert.equal(commands.snapshot().messages[0].text,"second");assert.equal(commands.snapshot().messages[1].text,"third");
  await commands.close();
});

test("committed delta refresh preserves unchanged rows and publishes removals in the old conversation",async()=>{
  const f=fixture(),publications:StatePublication[]=[];
  const next=structuredClone(f.initial);next.revision=2;const removed=next.messages.shift()!;next.messages[0].text="fresh row";
  const delta=diffDatabaseProjection(captureDatabaseProjection(f.initial),captureDatabaseProjection(next));
  const commands=createStateCommands({initial:f.initial,adapter:{...f.adapter,async readCommitted(){return{kind:"delta",fromRevision:1,revision:2,delta};}},onPublish:(_db,pub)=>{publications.push(pub);}});
  const before=commands.snapshot();await commands.refresh();
  assert.equal(commands.snapshot().principals,before.principals);
  assert.equal(commands.snapshot().messages[1],before.messages[2]);
  assert.deepEqual(publications[0].messageChanges?.removes,[{id:removed.id,conversationId:removed.conversationId}]);
  assert.equal(publications[0].reset,false);assert.equal(publications[0].fromRevision,1);
  assert.equal(publications[0].messageChanges?.upserts.length,1,"physical position changes do not republish unchanged payloads");
  assert.equal(commands.snapshot().messages[0].text,"fresh row");await commands.close();
});

test("a one-row command preserves every unchanged published record and DTOs outlive revoked drafts", async()=>{
  const f=fixture(),commands=createStateCommands({initial:f.initial,adapter:f.adapter});
  const before=commands.snapshot();
  const result=await commands.mutate(db=>{db.messages[0].text="changed only one";commands.markDirty();return {row:db.messages[0],nested:{unchanged:db.messages[1]}};});
  const after=commands.snapshot();
  assert.notEqual(after.messages,before.messages);assert.notEqual(after.messages[0],before.messages[0]);
  assert.equal(after.messages[1],before.messages[1]);assert.equal(after.principals,before.principals);assert.equal(after.conversations,before.conversations);
  assert.equal(result.row.text,"changed only one");result.nested.unchanged.text="independent DTO";
  assert.equal(after.messages[1].text,before.messages[1].text);await commands.close();
});

test("one explicit deep freeze protects newly inserted plain objects before asynchronous persistence",async()=>{
  const entered=gate(),finish=gate();
  const f=fixture({persist:async draft=>{
    const row=draft.messages.at(-1)!;
    assert(Object.isFrozen(draft));assert(Object.isFrozen(draft.messages));assert(Object.isFrozen(row));assert(Object.isFrozen(row.reactions));assert(Object.isFrozen(row.reactions.me));
    entered.open();await finish.promise;
  }});
  const commands=createStateCommands({initial:f.initial,adapter:f.adapter});
  const inserted={...f.initial.messages[0],id:"plain-external-reference",reactions:{me:["one"]}};
  const writing=commands.mutate(db=>{db.messages.push(inserted);commands.markDirty();return inserted;});
  await entered.promise;
  assert.throws(()=>{inserted.reactions.me.push("outside write");},TypeError);
  assert.equal(commands.snapshot().messages.some(row=>row.id===inserted.id),false,"publication still waits for ACK");
  finish.open();const dto=await writing;dto.reactions.me.push("independent DTO");
  assert.deepEqual(commands.snapshot().messages.at(-1)!.reactions.me,["one"]);await commands.close();
});
