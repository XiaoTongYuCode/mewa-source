import test from "node:test";
import assert from "node:assert/strict";
import { Worker, MessageChannel } from "node:worker_threads";
import { Immer, enablePatches } from "immer";
import { captureDatabaseProjection, diffDatabaseProjection } from "./database-projection.js";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createSeed } from "./seed.js";
import { createPostgresStateBridge } from "./postgres-state-bridge.js";
import { createPostgresDatabaseStore } from "./database-store.js";
import { applyCommittedDelta, isCommittedStateDelta, isCommittedFullState } from "./committed-state.js";
enablePatches();

const url = process.env.MEWA_TEST_DATABASE_URL;

test("two bridges resume patch writes after a normalized full fallback instead of full-save ping-pong",{skip:!url,timeout:20_000},async()=>{
  const admin=new Pool({connectionString:url}),schema=`bridge_peers_${randomUUID().replaceAll("-","")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);const connection=new URL(url!);connection.searchParams.set("options",`-c search_path=${schema}`);
  const a=await createPostgresStateBridge(connection.href),b=await createPostgresStateBridge(connection.href),immutable=new Immer();
  const original=Worker.prototype.postMessage;const methods:string[]=[];
  Worker.prototype.postMessage=function(...args:Parameters<typeof original>){methods.push((args[0] as {method:string}).method);return original.apply(this,args);};
  try{
    const seed=createSeed();seed.revision=1;await a.acquire();await a.saveAsync(seed,null);await a.release();
    await b.acquire();const initial=await b.readChanges(null);assert(isCommittedFullState(initial));
    const[second,p2]=immutable.produceWithPatches(initial.database,draft=>{draft.messages[0].text="B2";draft.revision=2;});
    await b.saveAsync(second,1,[],{base:initial.database,patches:p2});assert.equal(methods.at(-1),"saveDelta");await b.release();
    await a.acquire();const external=await a.readChanges(1);assert(isCommittedStateDelta(external));const current=applyCommittedDelta(seed,external);
    const[third,p3]=immutable.produceWithPatches(current,draft=>{draft.messages[1].text="A3";draft.revision=3;});
    await a.saveAsync(third,2,[],{base:current,patches:p3});assert.equal(methods.at(-1),"saveDelta");await a.release();
    await b.acquire();const loaded=await b.loadAsync();assert(loaded);loaded.revision=4;await b.saveAsync(loaded,3);assert.equal(methods.at(-1),"save");await b.release();
    await a.acquire();const reset=await a.readChanges(3);assert(isCommittedFullState(reset));
    const[fifth,p5]=immutable.produceWithPatches(reset.database,draft=>{draft.messages[0].text="A5";draft.revision=5;});
    await a.saveAsync(fifth,4,[],{base:reset.database,patches:p5});assert.equal(methods.at(-1),"saveDelta");
    assert.deepEqual(await a.loadAsync(),fifth);await a.release();
  }finally{Worker.prototype.postMessage=original;await Promise.allSettled([a.close(),b.close()]);await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.end();}
});

test("patch bridge keeps failed plans retryable and a later committed read cannot be undone by delayed ACK", {skip:!url,timeout:20_000},async()=>{
  const admin=new Pool({connectionString:url}),schema=`bridge_patches_${randomUUID().replaceAll("-","")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);const connection=new URL(url!);connection.searchParams.set("options",`-c search_path=${schema}`);
  const bridge=await createPostgresStateBridge(connection.href),reader=await createPostgresDatabaseStore({connectionString:connection.href});
  const immutable=new Immer(),seed=createSeed();seed.revision=1;
  const original=Worker.prototype.postMessage;let hold=false,finishAck=()=>{},receivedAck=()=>{};
  let ack=new Promise<void>(resolve=>{receivedAck=resolve;});const methods:string[]=[];
  Worker.prototype.postMessage=function(...args:Parameters<typeof original>){
    const call=args[0] as {method:string;port:import("node:worker_threads").MessagePort};methods.push(call.method);
    if(hold&&call.method==="saveDelta"){
      hold=false;const relay=new MessageChannel();relay.port2.once("message",reply=>{finishAck=()=>{call.port.postMessage(reply);call.port.close();relay.port2.close();};receivedAck();});
      return original.call(this,{...call,port:relay.port1},[relay.port1]);
    }
    return original.apply(this,args);
  };
  try{
    await bridge.acquire();await bridge.saveAsync(seed,null);
    const [second,patches]=immutable.produceWithPatches(seed,draft=>{draft.messages[0].text="second";draft.requests["local-second"]={messageId:draft.messages[0].id,signature:"second"};draft.revision=2;});
    await admin.query(`CREATE FUNCTION ${schema}.reject_patch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$`);
    await admin.query(`CREATE TRIGGER reject_patch BEFORE UPDATE ON ${schema}.mewa_messages FOR EACH ROW EXECUTE FUNCTION ${schema}.reject_patch()`);
    await assert.rejects(bridge.saveAsync(second,1,[],{base:seed,patches}));
    await admin.query(`DROP TRIGGER reject_patch ON ${schema}.mewa_messages`);
    hold=true;const writing=bridge.saveAsync(second,1,[],{base:seed,patches});await ack;
    await bridge.release();const release=await reader.acquireLease();
    const third=structuredClone(second);third.revision=3;third.messages[1].text="external third";third.requests["external-third"]={messageId:third.messages[1].id,signature:"third"};
    await reader.saveDelta(diffDatabaseProjection(captureDatabaseProjection(second),captureDatabaseProjection(third)));await release();
    const fresh=await reader.readChanges(1);assert(isCommittedStateDelta(fresh));
    bridge.observeCommitted(fresh);finishAck();await writing;
    const base=applyCommittedDelta(seed,fresh),[fourth,nextPatches]=immutable.produceWithPatches(base,draft=>{draft.messages[0].text="fourth";draft.requests["local-fourth"]={messageId:draft.messages[0].id,signature:"fourth"};draft.revision=4;});
    await bridge.acquire();await bridge.saveAsync(fourth,3,[],{base,patches:nextPatches});
    assert.equal(methods.at(-1),"saveDelta","the acknowledged older write must not regress the later revision index");
    assert.deepEqual(await reader.load(),fourth);assert.equal(fourth.messages[1].text,"external third");await bridge.release();
  }finally{finishAck();Worker.prototype.postMessage=original;await Promise.allSettled([bridge.close(),reader.close()]);await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.end();}
});

test("a worker startup connection error fails promptly without exposing driver credentials", { timeout: 5_000 }, async () => {
  await assert.rejects(createPostgresStateBridge("postgresql://fixture_user:PRIVATE_PASSWORD_VALUE@127.0.0.1:1/unreachable"), (error: unknown) => {
    assert.equal((error as Error).message, "PostgreSQL state worker is unavailable");
    assert(!(error as Error).message.includes("PRIVATE_PASSWORD_VALUE"));
    return true;
  });
});

test("worker bridge acknowledges committed PostgreSQL state synchronously, rejects stale writes and rolls back failed commits", { skip: !url, timeout: 20_000 }, async () => {
  const admin = new Pool({ connectionString: url });
  const schema = `bridge_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const independent = await createPostgresDatabaseStore({ connectionString: connection.href });
  let bridge = await createPostgresStateBridge(connection.href);
  try {
    await bridge.acquire();
    assert.equal(bridge.load(), null);
    const database = createSeed();
    database.revision = 1;
    assert.equal(bridge.save(database, null), true);
    assert.equal(await bridge.loadIfChanged(1), undefined, "the committed in-memory revision needs no full snapshot reload");
    assert.deepEqual(await independent.load(), database, "returning from synchronous save means the independent PG reader already sees the durable commit");
    const next = structuredClone(database);
    next.revision = 2;
    next.messages.push({ id: "worker-committed", conversationId: "direct-corn", senderId: "me", text: "must survive immediately", createdAt: new Date().toISOString(), reactions: {} });
    assert.equal(bridge.save(next, 1), true);
    assert.deepEqual(await independent.load(), next);
    assert.deepEqual(await bridge.loadIfChanged(1), next, "another revision still returns the complete fresh state");
    assert.equal(await bridge.loadIfChanged(2), undefined);
    assert.throws(() => bridge.save({ ...database, revision: 2 }, 1), (error: unknown) => {
      assert.equal((error as { code: string }).code, "DATABASE_REVISION_CONFLICT");
      return true;
    });
    assert.deepEqual(await independent.load(), next, "CAS failure cannot change committed tables or revision");

    await admin.query(`CREATE FUNCTION ${schema}.reject_private_error() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'PRIVATE_DRIVER_ERROR_VALUE'; END $$`);
    await admin.query(`CREATE TRIGGER reject_private_error BEFORE INSERT ON ${schema}.mewa_messages FOR EACH ROW EXECUTE FUNCTION ${schema}.reject_private_error()`);
    assert.throws(() => bridge.save({ ...next, revision: 3 }, 2), (error: unknown) => {
      assert.equal((error as Error).message, "PostgreSQL state operation failed");
      assert(!(error as Error).message.includes("PRIVATE_DRIVER_ERROR_VALUE"));
      return true;
    });
    assert.deepEqual(await independent.load(), next, "driver failure rolls back entity replacement and revision atomically");
    await bridge.release();
    await assert.rejects(bridge.loadIfChanged(2), /active coordinator lease/);
    assert.throws(() => bridge.save({ ...next, revision: 3 }, 2), /active coordinator lease/);
    const release = await independent.acquireLease();
    await release();
    await bridge.close();
    bridge = await createPostgresStateBridge(connection.href);
    assert.deepEqual(bridge.load(), next, "a new worker reads the committed state without filesystem recovery");
  } finally {
    await bridge.close();
    await independent.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});


test("bridge transfers only changed rows after its explicit full save and keeps the baseline on failure", { skip: !url, timeout: 20_000 }, async () => {
  const admin = new Pool({ connectionString: url });
  const schema = `bridge_delta_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const bridge = await createPostgresStateBridge(connection.href);
  const independent = await createPostgresDatabaseStore({ connectionString: connection.href });
  const originalPost = Worker.prototype.postMessage;
  const sent: { method: string; bytes: number }[] = [];
  Worker.prototype.postMessage = function (...args: Parameters<typeof originalPost>) {
    const message = args[0] as { method: string; delta?: unknown };
    sent.push({ method: message.method, bytes: message.delta ? Buffer.byteLength(JSON.stringify(message.delta)) : 0 });
    return originalPost.apply(this, args);
  };
  try {
    await bridge.acquire();
    const db = createSeed();
    db.revision = 1;
    db.agentResultArtifacts = { evidence: { id: "evidence", ownerId: "me", agentId: "corn", conversationId: "direct-corn", runId: "run", toolName: "research", toolId: "tool", text: "evidence".repeat(1_000_000), contentVersion: "v1", createdAt: "2026-10-28", sources: [] } };
    bridge.save(db, null);
    assert.equal(sent.at(-1)!.method, "save");
    db.messages[0].text = "changed one message";
    db.revision = 2;
    bridge.save(db, 1);
    assert.equal(sent.at(-1)!.method, "saveDelta");
    assert.ok(sent.at(-1)!.bytes < 5_000, "historical evidence never crosses the worker boundary on warm saves");
    await admin.query(`CREATE FUNCTION ${schema}.reject_delta() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture failure'; END $$`);
    await admin.query(`CREATE TRIGGER reject_delta BEFORE INSERT OR UPDATE ON ${schema}.mewa_messages FOR EACH ROW EXECUTE FUNCTION ${schema}.reject_delta()`);
    db.messages[0].text = "retry the same failed delta";
    db.revision = 3;
    assert.throws(() => bridge.save(db, 2));
    await admin.query(`DROP TRIGGER reject_delta ON ${schema}.mewa_messages`);
    bridge.save(db, 2);
    assert.equal(sent.at(-1)!.method, "saveDelta");
    assert.deepEqual(await independent.load(), db);
    bridge.load();
    db.revision = 4;
    bridge.save(db, 3);
    assert.equal(sent.at(-1)!.method, "save", "load invalidates the physical-key baseline");
    await bridge.release();
  } finally {
    Worker.prototype.postMessage = originalPost;
    await bridge.close();
    await independent.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

test("async bridge commits leave the main event loop responsive and release waits for the queued transaction", { skip: !url, timeout: 20_000 }, async () => {
  const admin = new Pool({ connectionString: url });
  const schema = `bridge_async_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const bridge = await createPostgresStateBridge(connection.href);
  try {
    await bridge.acquire();
    assert.equal(await bridge.loadAsync(), null);
    const metrics=bridge.poolMetrics();assert(metrics);assert(metrics.total>=1);assert.equal(metrics.waiting,0);assert(metrics.idle<metrics.total,"held lease occupies a connection");
    const db = createSeed();
    db.revision = 1;
    assert.equal(await bridge.saveAsync(db, null), true);
    await admin.query(`CREATE FUNCTION ${schema}.delay_delta() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.15); RETURN NEW; END $$`);
    await admin.query(`CREATE TRIGGER delay_delta BEFORE UPDATE ON ${schema}.mewa_messages FOR EACH ROW EXECUTE FUNCTION ${schema}.delay_delta()`);
    const previous = captureDatabaseProjection(db);
    db.messages[0].text = "awaited durable update";
    db.revision = 2;
    const delta = diffDatabaseProjection(previous, captureDatabaseProjection(db));
    let ticks = 0;
    const heartbeat = setInterval(() => ticks++, 5);
    try {
      const committing = bridge.saveDeltaAsync(delta);
      const releasing = bridge.release();
      assert.equal(await committing, true);
      await releasing;
    } finally { clearInterval(heartbeat); }
    assert.ok(ticks >= 5, `event loop should run while PostgreSQL sleeps; observed ${ticks} ticks`);
    assert.deepEqual(await bridge.loadAsync(), db);
    await assert.rejects(bridge.saveDeltaAsync({ ...delta, expectedRevision: 2, revision: 3 }), /active coordinator lease/);
    const failedMetrics=bridge.poolMetrics();assert(failedMetrics);assert.equal(failedMetrics.idle,failedMetrics.total);failedMetrics.idle=-1;assert.notEqual(bridge.poolMetrics()!.idle,-1,"cached metrics are returned by value");
    await bridge.acquire();
    await assert.rejects(bridge.saveDeltaAsync(delta), error => (error as { code: string }).code === "DATABASE_REVISION_CONFLICT");
    assert.deepEqual(await bridge.loadAsync(), db);
    await bridge.release();
  } finally {
    await bridge.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

test("a failed first full save does not establish a delta baseline", { skip: !url, timeout: 20_000 }, async () => {
  const admin = new Pool({ connectionString: url });
  const schema = `bridge_full_failure_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const bridge = await createPostgresStateBridge(connection.href);
  const originalPost = Worker.prototype.postMessage;
  const methods: string[] = [];
  Worker.prototype.postMessage = function (...args: Parameters<typeof originalPost>) {
    methods.push((args[0] as { method: string }).method);
    return originalPost.apply(this, args);
  };
  try {
    await bridge.acquire();
    await admin.query(`CREATE FUNCTION ${schema}.reject_initial() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture initial failure'; END $$`);
    await admin.query(`CREATE TRIGGER reject_initial BEFORE INSERT ON ${schema}.mewa_messages FOR EACH ROW EXECUTE FUNCTION ${schema}.reject_initial()`);
    const db = createSeed(); db.revision = 1;
    assert.throws(() => bridge.save(db, null));
    assert.equal(methods.at(-1), "save");
    await admin.query(`DROP TRIGGER reject_initial ON ${schema}.mewa_messages`);
    // The full import is retried, not converted into a delta against an absent row.
    assert.equal(await bridge.saveAsync(db, null), true);
    assert.equal(methods.at(-1), "save");
    db.revision = 2; db.messages[0].text = "first delta after the successful retry";
    assert.equal(await bridge.saveAsync(db, 1), true);
    assert.equal(methods.at(-1), "saveDelta");
    assert.deepEqual(await bridge.loadAsync(), db);
    await bridge.release();
  } finally {
    Worker.prototype.postMessage = originalPost;
    await bridge.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
