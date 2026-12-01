import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createSeed } from "./seed.js";
import { createPostgresDatabaseStore } from "./database-store.js";
import { createToolResultBodyReader } from "./tool-result-body-repository.js";
import { createAgentResultStore, type AgentResultArtifact } from "./agent-result-store.js";
import { createStateCommands } from "./state-commands.js";

const url = process.env.MEWA_TEST_DATABASE_URL;
const scope = { ownerId: "me", agentId: "corn", conversationId: "direct-corn" };
async function fixture(t: TestContext) {
  const admin = new Pool({ connectionString: url }), schema = `tool_bodies_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const sql = new Pool({ connectionString: connection.href });
  const store = await createPostgresDatabaseStore({ connectionString: connection.href, externalResultBodies: true });
  const readerStore = await createPostgresDatabaseStore({ pool: sql, externalResultBodies: true });
  const reader = createToolResultBodyReader({ pool: sql });
  const db = createSeed(); db.revision = 1;
  t.after(async () => { await store.close(); await readerStore.close(); await sql.end(); await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); });
  const commands = async () => {
    const state = createStateCommands({ initial: (await store.load())!, adapter: {
      acquire: () => store.acquireLease(), loadIfChanged: value => store.loadIfChanged(value), readCommitted: value => readerStore.loadIfChanged(value),
      persist: (draft,revision,bodies) => store.save(draft,revision,bodies),
    } });
    t.after(() => state.close());
    return state;
  };
  return { db, store, sql, reader, commands, connection: connection.href };
}
function artifact(id: string, text: string): AgentResultArtifact {
  return { ...scope, id, runId: "migration", toolName: "web_fetch", toolId: id, text,
    contentVersion: createHash("sha256").update(text).digest("hex"), createdAt: "2026-10-28T00:00:00Z", sources: [] };
}

test("explicit migration hashes every copied body, preserves Unicode and leaves future snapshots metadata-only", { skip: !url }, async t => {
  const f = await fixture(t);
  const originals = Array.from({ length: 40 }, (_, i) => artifact(`body-${i.toString().padStart(2,"0")}`, JSON.stringify({ text: `证据🙂𠮷é-${i}-`.repeat(1000) })));
  f.db.agentResultArtifacts = Object.fromEntries(originals.map(item => [item.id,item]));
  await f.store.importDatabase(f.db);
  assert.equal((await f.store.load())!.agentResultArtifacts![originals[0].id].text, originals[0].text, "load never silently migrates legacy rows");
  const release = await f.store.acquireLease();
  const migrated = await f.store.migrateResultBodies(); await release();
  assert.equal(migrated.count, originals.length);
  assert.equal(migrated.bytes, originals.reduce((n,item) => n + Buffer.byteLength(item.text!),0));
  const snapshot = (await f.store.load())!;
  assert.equal(snapshot.revision, 2);
  assert.ok(Object.values(snapshot.agentResultArtifacts!).every(item => item.text === undefined && item.body?.storage === "postgres"));
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 40_000);
  for (const original of originals) {
    const row = (await f.sql.query("SELECT text,sha256 FROM mewa_tool_result_bodies WHERE id=$1", [original.id])).rows[0];
    assert.equal(row.text, original.text);
    assert.equal(createHash("sha256").update(row.text).digest("hex"), row.sha256);
  }
  const page = await f.reader.read(scope, originals[0].id, originals[0].contentVersion, 11, 31);
  assert.equal(page?.content, Array.from(originals[0].text!).slice(11,42).join(""));
  assert.equal(await f.reader.read({ ...scope,ownerId:"xia" }, originals[0].id, originals[0].contentVersion,0,10), undefined);
  assert.deepEqual(await f.store.migrateResultBodies(), { count: 0, bytes: 0 });
  assert.equal((await f.store.load())!.revision, 2, "idempotent migration does not manufacture revisions");
  const compatibility = await createPostgresDatabaseStore({ connectionString: f.connection });
  try { assert.equal((await compatibility.load())!.agentResultArtifacts![originals[0].id].text, originals[0].text); } finally { await compatibility.close(); }
});

test("migration failure rolls back both body copies and metadata removal", { skip: !url }, async t => {
  const f = await fixture(t); f.db.agentResultArtifacts = { first: artifact("first","FIRST_COMPLETE_EVIDENCE"), second: artifact("second","SECOND_COMPLETE_EVIDENCE") };
  await f.store.importDatabase(f.db);
  await f.sql.query(`CREATE FUNCTION reject_migration() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.key='second' AND NOT (NEW.payload ? 'text') THEN RAISE EXCEPTION 'migration rejection'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_migration BEFORE UPDATE ON mewa_state_entries FOR EACH ROW EXECUTE FUNCTION reject_migration()`);
  await assert.rejects(f.store.migrateResultBodies(), /migration rejection/);
  assert.deepEqual(await f.store.load(), f.db);
  assert.equal(Number((await f.sql.query("SELECT count(*) FROM mewa_tool_result_bodies")).rows[0].count),0);
});

test("command evidence write sets commit with metadata, rollback together and never reinsert unchanged bodies", { skip: !url }, async t => {
  const f = await fixture(t); await f.store.importDatabase(f.db);
  const commands = await f.commands(), service = createAgentResultStore({ db: commands.db, commands, resultBodies: f.reader, commit: () => commands.markDirty() });
  const ref = (await commands.mutate(() => service.remember(scope,"run","web_fetch","one",{ text:"完整证据🙂".repeat(1000) })))!;
  assert.equal(commands.snapshot().agentResultArtifacts![ref.id].text,undefined);
  assert.equal((await service.executeAsync({resultId:ref.id,offset:9,limit:27},scope)).content, Array.from(JSON.stringify({text:"完整证据🙂".repeat(1000)})).slice(9,36).join(""));
  assert.equal(service.list({},scope).total,1);
  await f.sql.query(`CREATE FUNCTION reject_body_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'body write rejected'; END $$;
    CREATE TRIGGER reject_body_insert BEFORE INSERT ON mewa_tool_result_bodies FOR EACH ROW EXECUTE FUNCTION reject_body_insert()`);
  await commands.mutate(db => { db.messages[0].text="unrelated successful write"; commands.markDirty(); });
  await assert.rejects(commands.mutate(() => service.remember(scope,"run","web_fetch","two",{text:"must not survive"})),/body write rejected/);
  assert.equal(service.list({},scope).total,1);
  assert.equal(Number((await f.sql.query("SELECT count(*) FROM mewa_tool_result_bodies")).rows[0].count),1);
  assert.equal(Number((await f.sql.query("SELECT count(*) FROM mewa_state_entries WHERE collection='agentResultArtifacts'")).rows[0].count),1);
});

test("an external evidence read rechecks source withdrawal after I/O before returning content", { skip: !url }, async t => {
  const f = await fixture(t);
  f.db.messages.push({ id:"evidence-source", conversationId:scope.conversationId,senderId:"me",text:"current source",createdAt:"2026-10-28",reactions:{} });
  await f.store.importDatabase(f.db);
  const commands = await f.commands();
  let entered!:()=>void, resume!:()=>void;
  const started = new Promise<void>(resolve => { entered=resolve; }), waiting = new Promise<void>(resolve => { resume=resolve; });
  const service = createAgentResultStore({ db:commands.db,commands,commit:()=>commands.markDirty(),resultBodies:{async read(...args) { const body=await f.reader.read(...args); entered(); await waiting; return body; }} });
  const ref = (await commands.mutate(() => service.remember(scope,"source-run","read_chat_message","one",{messageId:"evidence-source",content:"PRIVATE_REVOKED_TEXT"})))!;
  const pending = service.executeAsync({resultId:ref.id},scope);
  await started;
  await commands.mutate(db => { db.messages.find(item=>item.id==="evidence-source")!.deletedAt=new Date().toISOString(); commands.markDirty(); });
  resume();
  const result=await pending;
  assert.equal(result.code,"RESULT_SOURCE_STALE"); assert.equal(result.content,undefined);
});

test("retention removes metadata and its body atomically and cannot delete evidence on a rejected commit", { skip: !url }, async t => {
  const f = await fixture(t); await f.store.importDatabase(f.db);
  const commands = await f.commands(), service = createAgentResultStore({ db:commands.db,commands,resultBodies:f.reader,commit:()=>commands.markDirty() });
  const ref=(await commands.mutate(()=>service.remember(scope,"retention","web_fetch","one",{text:"keep until successful prune"})))!;
  await f.sql.query(`CREATE FUNCTION reject_prune() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'prune rejected'; END $$;
    CREATE TRIGGER reject_prune BEFORE DELETE ON mewa_tool_result_bodies FOR EACH ROW EXECUTE FUNCTION reject_prune()`);
  const prune=()=>commands.mutate(db=>{delete db.agentResultArtifacts![ref.id];commands.markDirty();});
  await assert.rejects(prune(),/prune rejected/);
  assert.ok(commands.snapshot().agentResultArtifacts![ref.id]);
  assert.ok(await f.reader.read(scope,ref.id,ref.contentVersion,0,100));
  await f.sql.query("DROP TRIGGER reject_prune ON mewa_tool_result_bodies");
  await prune();
  assert.equal(await f.reader.read(scope,ref.id,ref.contentVersion,0,100),undefined);
});
