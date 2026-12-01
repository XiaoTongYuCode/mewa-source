import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createPostgresDatabaseStore } from './database-store.js';
import { createPostgresFileStoreFactory } from './postgres-files.js';
import { captureDatabaseProjection, diffDatabaseProjection } from './database-projection.js';
import { createSeed, type Database } from './seed.js';
import { externalResultMetadata, toolResultBody } from './tool-result-bodies.js';
import type { AgentResultArtifact } from './agent-result-store.js';
const url=process.env.MEWA_TEST_DATABASE_URL;
interface LoggedQuery { text:string; values:unknown[]; rows?:number|null }
async function fixture(t:TestContext) {
  const admin=new Pool({connectionString:url}),schema=`delta_refs_${randomUUID().replaceAll('-','')}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection=new URL(url!);connection.searchParams.set('options',`-c search_path=${schema}`);
  const sql=new Pool({connectionString:connection.href,max:2}),queries:LoggedQuery[]=[];
  let record=false;
  sql.on('connect',client=>{
    const query=client.query.bind(client);
    client.query=((...args:any[])=>{
      const entry:LoggedQuery={text:typeof args[0]==='string'?args[0]:args[0].text,values:Array.isArray(args[1])?args[1]:args[0].values??[]};
      if(record)queries.push(entry);
      const result=(query as any)(...args);
      return result?.then?result.then((value:any)=>{entry.rows=value.rowCount;return value}):result;
    }) as typeof client.query;
  });
  const [store,files]=await Promise.all([createPostgresDatabaseStore({pool:sql,externalResultBodies:true,validateFileReferences:true}),createPostgresFileStoreFactory({connectionString:connection.href})]);
  const attachments=files('attachments',{directory:'unused'});
  const upload=async(name='file.txt')=>attachments.save({name,type:'file',url:`data:text/plain;base64,${Buffer.from(name).toString('base64')}`},'me');
  t.after(async()=>{await store.close();await files.close();await sql.end();await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.end()});
  return {sql,store,files,attachments,upload,queries,record(value=true){queries.length=0;record=value}};
}
function delta(before:Database,after:Database) {return diffDatabaseProjection(captureDatabaseProjection(before),captureDatabaseProjection(after))}
function artifact(id:string,text:string):AgentResultArtifact{return {id,ownerId:'me',agentId:'corn',conversationId:'direct-corn',runId:'fixture',toolName:'web_fetch',toolId:id,contentVersion:text,createdAt:'2026-10-28T00:00:00Z',text,sources:[]}}
function nodes(plan:any):any[]{return [plan,...(plan.Plans??[]).flatMap(nodes)]}

test('a text message delta scopes file queries to its source and performs no tool-body reconciliation', {skip:!url,timeout:20000},async t=>{
  const f=await fixture(t),saved=await f.upload(),state=createSeed();state.revision=1;
  await f.sql.query(`INSERT INTO mewa_files(scope,id,owner_id,name,type,content_type,bytes,data) SELECT 'attachments',md5('history-'||i),'me','file.txt','file','text/plain',1,decode('61','hex') FROM generate_series(0,5999) i`);
  state.messages=Array.from({length:6000},(_,i)=>({id:`history-${i}`,conversationId:'direct-corn',senderId:'me',text:`message ${i}`,createdAt:'2026-10-28T00:00:00Z',reactions:{},attachment:{...saved.attachment,url:`/api/attachments/${createHash('md5').update(`history-${i}`).digest('hex')}`}}));
  state.agentWorkspaces=Object.fromEntries(Array.from({length:200},(_,i)=>[`agent-${i}`,{files:[{id:'file',blobId:saved.id}],artifacts:[]}])) as unknown as Database['agentWorkspaces'];
  state.agentResultArtifacts=Object.fromEntries(Array.from({length:1000},(_,i)=>[`result-${i}`,artifact(`result-${i}`,`legacy evidence ${i}`)]));
  await f.store.importDatabase(state);await f.sql.query('ANALYZE');
  const after=structuredClone(state);after.revision=2;after.messages[0].text='small edit';f.record();await f.store.saveDelta(delta(state,after));f.record(false);
  // Capture a second operation separately so EXPLAIN can use its real SQL and parameters.
  const next=structuredClone(after);next.revision=3;next.messages[0].text='another small edit';f.record();await f.store.saveDelta(delta(after,next));
  const captured=[...f.queries];f.record(false);
  assert(!captured.some(query=>query.text.includes('mewa_tool_result_bodies')||query.text.includes("collection='agentResultArtifacts'")));
  const refs=captured.filter(query=>query.text.includes('WITH desired AS'));
  assert.equal(refs.length,5);for(const query of refs)assert.deepEqual(query.values.slice(0,3),[['history-0'],[],[]]);
  assert.equal(refs.find(query=>query.text.includes('FOR KEY SHARE'))!.rows,1);
  assert.equal(Number((await f.sql.query('SELECT count(*) FROM mewa_file_references')).rows[0].count),6200);
  const removal=refs.find(query=>query.text.includes('DELETE FROM mewa_file_references'))!;
  const locking=refs.find(query=>query.text.includes('FOR KEY SHARE'))!;
  const client=await f.sql.connect();
  try {
    await client.query('BEGIN');
    const plan=(await client.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${removal.text}`,removal.values)).rows[0]['QUERY PLAN'][0].Plan;
    const scans=nodes(plan).filter(node=>['mewa_messages','mewa_agent_workspaces','mewa_principals','mewa_file_references'].includes(node['Relation Name']) && node['Actual Loops']>0);
    assert(nodes(plan).some(node=>node['Index Name']==='mewa_file_references_source'),JSON.stringify(plan));
    assert(scans.every(node=>node['Node Type']!=='Seq Scan'),JSON.stringify(plan));
    assert(scans.every(node=>(node['Actual Rows']??0)+(node['Rows Removed by Filter']??0)<=1),JSON.stringify(plan));
    const lockPlan=(await client.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${locking.text}`,locking.values)).rows[0]['QUERY PLAN'][0].Plan;
    const lockScans=nodes(lockPlan).filter(node=>['mewa_messages','mewa_agent_workspaces','mewa_principals','mewa_files'].includes(node['Relation Name'])&&node['Actual Loops']>0);
    assert(lockScans.every(node=>['mewa_messages','mewa_files'].includes(node['Relation Name'])&&node['Node Type']!=='Seq Scan'&&(node['Actual Rows']??0)<=1),JSON.stringify(lockPlan));
    t.diagnostic(JSON.stringify({historyRows:6000,referenceRows:6200,fileRows:6001,lockRows:1,lockScans:lockScans.map(node=>({table:node['Relation Name'],index:node['Index Name'],rows:node['Actual Rows']})),scans:scans.map(node=>({table:node['Relation Name'],index:node['Index Name'],rows:node['Actual Rows']}))}));
  } finally {await client.query('ROLLBACK');client.release()}
  const plain=structuredClone(next);plain.revision=4;plain.messages.push({...plain.messages[0],id:'plain-new-message',text:'new text only',attachment:undefined});
  f.record();await f.store.saveDelta(delta(next,plain));const plainQueries=[...f.queries];f.record(false);
  assert.equal(plainQueries.find(query=>query.text.includes('FOR KEY SHARE'))!.rows,0);assert(!plainQueries.some(query=>query.text.includes('mewa_tool_result_bodies')));
});

test('delta file replacement/deletion preserves other sources, reservations and committed bytes across cleanup', {skip:!url},async t=>{
  const f=await fixture(t),a=await f.upload('a.txt'),b=await f.upload('b.txt'),expired=await f.upload('expired.txt'),state=createSeed();state.revision=1;
  state.messages=state.messages.slice(0,2).map(message=>({...message,attachment:a.attachment}));
  state.principals[0].avatar=a.attachment.url;
  state.agentWorkspaces={corn:{files:[{id:'file',blobId:a.id}],artifacts:[{id:'artifact',blobId:a.id}]},other:{files:[{id:'other-file',blobId:a.id}],artifacts:[]}} as unknown as Database['agentWorkspaces'];
  await f.store.importDatabase(state);
  const after=structuredClone(state);after.revision=2;after.messages[0].attachment=b.attachment;after.principals[0].avatar=b.attachment.url;
  after.agentWorkspaces!.corn={files:[],artifacts:[{id:'new-artifact',blobId:b.id}]} as unknown as NonNullable<Database['agentWorkspaces']>[string];
  await f.store.saveDelta(delta(state,after));
  const references=(await f.sql.query('SELECT source_kind,source_id,id FROM mewa_file_references')).rows;
  assert.equal(references.length,5);assert.equal(references.filter(row=>row.id===a.id).length,2);assert.equal(references.filter(row=>row.id===b.id).length,3);
  await f.sql.query("UPDATE mewa_files SET reservation_until=now()-interval '1 day'");
  await f.attachments.discard(b.id);assert.equal((await f.attachments.read(b.id)).data.toString(),'b.txt','committed references protect against an ACK-loss cleanup');
  const invalid=structuredClone(after);invalid.revision=3;invalid.messages[0].attachment=expired.attachment;
  await assert.rejects(f.store.saveDelta(delta(after,invalid)),{code:'FILE_REFERENCE_UNAVAILABLE'});
  assert.equal((await f.store.load())!.revision,2);assert.deepEqual((await f.sql.query('SELECT source_kind,source_id,id FROM mewa_file_references')).rows,references);
  assert.equal((await f.files.collectGarbage()).removed,1,'only the expired unreferenced upload is collected');
  const removed=structuredClone(after);removed.revision=3;removed.messages.splice(0,1);removed.principals[0].avatar='/avatars/default.svg';delete removed.agentWorkspaces!.corn;
  await f.store.saveDelta(delta(after,removed));
  const surviving=(await f.sql.query('SELECT source_kind,source_id,id FROM mewa_file_references')).rows;
  assert.equal(surviving.length,2);assert(surviving.every(row=>row.id===a.id));assert(surviving.some(row=>row.source_id==='other'));
  assert.equal((await f.files.collectGarbage()).removed,1);assert.equal((await f.attachments.read(a.id)).data.toString(),'a.txt');
});

test('tool reference deltas handle key/ID changes, shared metadata, versions and rollback without pruning unrelated evidence', {skip:!url},async t=>{
  const f=await fixture(t),state=createSeed();state.revision=1;
  const old=artifact('old','old evidence'),other=artifact('other','unrelated evidence'),oldBody=toolResultBody(old,old.text!),otherBody=toolResultBody(other,other.text!);
  state.agentResultArtifacts={key:externalResultMetadata(old,oldBody),alias:externalResultMetadata(old,oldBody),other:externalResultMetadata(other,otherBody)};
  await f.store.save(state,null,[oldBody,otherBody]);
  const nextArtifact=artifact('new','new evidence'),nextBody=toolResultBody(nextArtifact,nextArtifact.text!);
  const after=structuredClone(state);after.revision=2;after.agentResultArtifacts!.key=externalResultMetadata(nextArtifact,nextBody);
  f.record();await f.store.saveDelta(delta(state,after),[nextBody]);const queries=[...f.queries];f.record(false);
  const check=queries.find(query=>query.text.includes('LEFT JOIN mewa_tool_result_bodies'))!;assert.deepEqual(check.values,[['key']]);
  const deletion=queries.find(query=>query.text.startsWith('DELETE FROM mewa_tool_result_bodies'))!;assert.deepEqual(new Set((deletion.values[0] as string[])),new Set(['old','new']));
  assert.deepEqual((await f.sql.query('SELECT id FROM mewa_tool_result_bodies ORDER BY id')).rows.map(row=>row.id),['new','old','other']);
  const removed=structuredClone(after);removed.revision=3;delete removed.agentResultArtifacts!.alias;await f.store.saveDelta(delta(after,removed));
  assert.deepEqual((await f.sql.query('SELECT id FROM mewa_tool_result_bodies ORDER BY id')).rows.map(row=>row.id),['new','other']);
  const invalid=structuredClone(removed);invalid.revision=4;invalid.agentResultArtifacts!.key.body!.sha256='unavailable';
  await assert.rejects(f.store.saveDelta(delta(removed,invalid)),/unavailable evidence/);assert.equal((await f.store.load())!.revision,3);
  const version=artifact('new','new version'),versionBody=toolResultBody(version,version.text!);const final=structuredClone(removed);final.revision=4;final.agentResultArtifacts!.key=externalResultMetadata(version,versionBody);await f.store.saveDelta(delta(removed,final),[versionBody]);
  assert.deepEqual((await f.sql.query('SELECT id,content_version FROM mewa_tool_result_bodies ORDER BY id')).rows,[{id:'new',content_version:'new version'},{id:'other',content_version:'unrelated evidence'}]);
  const orphan=artifact('orphan','never referenced'),orphanBody=toolResultBody(orphan,orphan.text!),later=structuredClone(final);later.revision=5;
  f.record();await f.store.saveDelta(delta(final,later),[orphanBody]);const orphanQueries=[...f.queries];f.record(false);
  assert(!orphanQueries.some(query=>query.text.includes('LEFT JOIN mewa_tool_result_bodies')),'write-only orphan cleanup validates no unchanged metadata');
  assert.deepEqual((await f.sql.query('SELECT id FROM mewa_tool_result_bodies ORDER BY id')).rows.map(row=>row.id),['new','other']);
});

test('pool metrics expose real idle and waiting connections without borrowing a connection', {skip:!url},async t=>{
  const f=await fixture(t),one=await f.sql.connect(),two=await f.sql.connect();
  const pending=f.store.load();await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(f.store.poolMetrics(),{total:2,idle:0,waiting:1});one.release();assert.equal(await pending,null);two.release();
  assert.deepEqual(f.store.poolMetrics(),{total:2,idle:2,waiting:0});
});

test('one changed tool result uses indexed body and metadata lookups among unrelated evidence', {skip:!url,timeout:20000},async t=>{
  const f=await fixture(t),state=createSeed();state.revision=1;
  state.agentResultArtifacts=Object.fromEntries(Array.from({length:1200},(_,i)=>[`result-${i}`,artifact(`result-${i}`,`body-${i}`)]));
  await f.store.importDatabase(state);await f.store.migrateResultBodies();await f.sql.query('ANALYZE');
  const before=(await f.store.load())!,after=structuredClone(before);after.revision=before.revision!+1;
  const changed=artifact('result-0','replacement evidence'),body=toolResultBody(changed,changed.text!);after.agentResultArtifacts!['result-0']=externalResultMetadata(changed,body);
  f.record();await f.store.saveDelta(delta(before,after),[body]);const captured=[...f.queries];f.record(false);
  const cleanup=captured.find(query=>query.text.startsWith('DELETE FROM mewa_tool_result_bodies'))!;
  const client=await f.sql.connect();
  try {
    await client.query('BEGIN');
    const plan=(await client.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${cleanup.text}`,cleanup.values)).rows[0]['QUERY PLAN'][0].Plan;
    const scans=nodes(plan).filter(node=>['mewa_state_entries','mewa_tool_result_bodies'].includes(node['Relation Name'])&&node['Actual Loops']>0&&node['Node Type'].includes('Scan'));
    assert(scans.every(node=>node['Node Type']!=='Seq Scan'),JSON.stringify(plan));
    assert(scans.every(node=>(node['Actual Rows']??0)+(node['Rows Removed by Filter']??0)<=1),JSON.stringify(plan));
    t.diagnostic(JSON.stringify({toolResults:1200,scans:scans.map(node=>({table:node['Relation Name'],index:node['Index Name'],rows:node['Actual Rows']}))}));
  } finally {await client.query('ROLLBACK');client.release()}
  assert.equal(Number((await f.sql.query('SELECT count(*) FROM mewa_tool_result_bodies')).rows[0].count),1200);
});
