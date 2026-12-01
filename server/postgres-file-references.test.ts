import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createPostgresDatabaseStore } from "./database-store.js";
import { createPostgresFileStoreFactory } from "./postgres-files.js";
import { createSeed } from "./seed.js";

const url=process.env.MEWA_TEST_DATABASE_URL;
const upload={name:"receipt.txt",type:"file" as const,url:`data:text/plain;base64,${Buffer.from("durable file").toString("base64")}`};
async function fixture(t:TestContext) {
  const admin=new Pool({connectionString:url}),schema=`file_refs_${randomUUID().replaceAll("-","")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection=new URL(url!);connection.searchParams.set("options",`-c search_path=${schema}`);
  const sql=new Pool({connectionString:connection.href});
  const store=await createPostgresDatabaseStore({connectionString:connection.href,validateFileReferences:true});
  const files=await createPostgresFileStoreFactory({connectionString:connection.href});
  const attachments=files("attachments",{directory:"unused"});
  const db=createSeed();db.revision=1;await store.importDatabase(db);
  t.after(async()=>{await store.close();await files.close();await sql.end();await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.end();});
  return {sql,store,files,attachments,db};
}

test("expired abandoned uploads are collected and an expired in-flight upload cannot commit a broken link",{skip:!url},async t=>{
  const f=await fixture(t),saved=await f.attachments.save(upload,"me");
  assert.equal((await f.files.collectGarbage()).removed,0,"active upload reservation protects uncommitted bytes");
  await f.sql.query("UPDATE mewa_files SET reservation_until=now()-interval '1 second' WHERE id=$1",[saved.id]);
  f.db.messages[0].attachment=saved.attachment;f.db.revision=2;
  await assert.rejects(f.store.save(f.db,1),/reservation expired/);
  assert.equal((await f.store.load())!.revision,1);
  assert.equal((await f.files.collectGarbage()).removed,1,"process death needs no local cleanup receipt");
  await assert.rejects(async()=>await f.attachments.read(saved.id),{code:"ATTACHMENT_NOT_FOUND"});
  await assert.rejects(f.store.save(f.db,1),/missing/);
});

test("durable workspace and avatar references protect blobs across ACK loss, cleanup failure and restart",{skip:!url},async t=>{
  const f=await fixture(t),saved=await f.attachments.save(upload,"me"),avatar=await f.files("avatars",{directory:"unused"}).save(upload,"me");
  f.db.agentWorkspaces={corn:{ files:[{id:"workspace-file",blobId:saved.id}],artifacts:[{id:"artifact",blobId:saved.id}] } as unknown as NonNullable<typeof f.db.agentWorkspaces>[string]};
  f.db.principals[0].avatar=`/api/auth/avatars/${avatar.id}`;f.db.revision=2;await f.store.save(f.db,1);
  assert.equal(Number((await f.sql.query("SELECT count(*) FROM mewa_file_references")).rows[0].count),3);
  await f.sql.query("UPDATE mewa_files SET reservation_until=now()-interval '1 day'");
  await f.attachments.discard(saved.id);
  assert.equal((await f.files.collectGarbage()).removed,0);
  assert.equal((await f.attachments.read(saved.id)).data.toString(),"durable file");
  delete f.db.agentWorkspaces;f.db.principals[0].avatar="/avatars/onboard-1.svg";f.db.revision=3;await f.store.save(f.db,2);
  await f.sql.query(`CREATE FUNCTION reject_gc() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'retry deletion'; END $$;
    CREATE TRIGGER reject_gc BEFORE DELETE ON mewa_files FOR EACH ROW EXECUTE FUNCTION reject_gc()`);
  await assert.rejects(f.files.collectGarbage(),{code:"FILE_STORAGE_UNAVAILABLE"});
  assert.equal(Number((await f.sql.query("SELECT count(*) FROM mewa_files")).rows[0].count),2);
  await f.sql.query("DROP TRIGGER reject_gc ON mewa_files");
  assert.equal((await f.files.collectGarbage()).removed,2);
});

test("foreign-key row locks fence concurrent blob deletion until a durable reference commits",{skip:!url},async t=>{
  const f=await fixture(t),saved=await f.attachments.save(upload,"me");
  const writer=await f.sql.connect(),deleter=await f.sql.connect();
  try {
    await writer.query("BEGIN");
    await writer.query("SELECT id FROM mewa_files WHERE scope='attachments' AND id=$1 FOR KEY SHARE",[saved.id]);
    await writer.query("INSERT INTO mewa_file_references(reference_key,scope,id) VALUES('concurrent-reference','attachments',$1)",[saved.id]);
    let deletionSettled=false;
    const deleting=deleter.query("DELETE FROM mewa_files WHERE scope='attachments' AND id=$1",[saved.id]).finally(()=>{deletionSettled=true;});
    const rejected=assert.rejects(deleting,error=>["23001","23503"].includes((error as {code:string}).code));
    await new Promise(resolve=>setTimeout(resolve,20));assert.equal(deletionSettled,false);
    await writer.query("COMMIT");await rejected;
    assert.equal((await f.attachments.read(saved.id)).data.toString(),"durable file");
  } finally {await writer.query("ROLLBACK");writer.release();deleter.release();}
});

test("startup backfill only adopts already committed legacy references and refuses missing bytes",{skip:!url},async t=>{
  const f=await fixture(t),saved=await f.attachments.save(upload,"me");
  await f.sql.query("UPDATE mewa_messages SET payload=jsonb_set(payload,'{attachment}',$1::jsonb) WHERE id=$2",[JSON.stringify(saved.attachment),f.db.messages[0].id]);
  await f.sql.query("UPDATE mewa_files SET reservation_until=now()-interval '1 day'");
  await f.store.initializeFileReferences();
  assert.equal((await f.files.collectGarbage()).removed,0);
  assert.equal(Number((await f.sql.query("SELECT count(*) FROM mewa_file_references")).rows[0].count),1);
  const missing={...saved.attachment,url:"/api/attachments/00000000000000000000000000000000"};
  await f.sql.query("UPDATE mewa_messages SET payload=jsonb_set(payload,'{attachment}',$1::jsonb) WHERE id=$2",[JSON.stringify(missing),f.db.messages[1].id]);
  await assert.rejects(f.store.initializeFileReferences(),/missing/);
  assert.equal(Number((await f.sql.query("SELECT count(*) FROM mewa_file_references")).rows[0].count),1);
});
