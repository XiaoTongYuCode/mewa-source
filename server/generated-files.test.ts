import assert from 'node:assert/strict';
import test from 'node:test';
import AdmZip from 'adm-zip';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createServer } from 'node:http';
import { prepareGeneratedFile } from './generated-files.js';
import { createAttachmentStore } from './attachments.js';
import { saveGeneratedFile, generatedFileReferences } from './generated-file-storage.js';
import { createAgentWorkspaceService } from './agent-workspace.js';
import { createSeed } from './seed.js';
import type { StoredWorkspace } from './agent-workspace.js';
import { executeWorkspaceTool } from './agent-workspace-tools.js';
import { artifactId, artifactReference } from './agent-deliverables.js';

const workbook = { sheets: [
  { name: '计划 & 数据', header: true, widths: [28,16], rows: [['阶段','小时'],['基础',12],['训练',18],['合计',{ formula: 'SUM(B2:B3)' }],['=literal',true],[null,'<script>原样文本</script>']] },
  { name: '第二张', rows: [[0,-3.25,false]] },
] };
const input = { name: '学习计划.xlsx', format: 'xlsx', revision: 0, workbook };
function state(): StoredWorkspace { return { agentId: 'corn', identity: {} as any, activities: [], approvals: [], schedules: [], claims: {}, toolResults: {} }; }
function temporary(t: test.TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'mewa-generated-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  return createAttachmentStore({ directory });
}

test('Excel contains a real workbook, typed cells, local formulas and separate sheets; code/ZIP bytes are exact', () => {
  const prepared = prepareGeneratedFile(input,[]), zip = new AdmZip(prepared.data);
  assert.equal(prepared.file.kind,'spreadsheet'); assert.equal(prepared.data.readUInt32LE(0),0x04034b50);
  assert(zip.getEntry('[Content_Types].xml')); assert(zip.getEntry('xl/_rels/workbook.xml.rels'));
  assert.match(zip.readAsText('xl/workbook.xml'),/计划 &amp; 数据/);
  const sheet = zip.readAsText('xl/worksheets/sheet1.xml');
  assert.match(sheet,/<f>SUM\(B2:B3\)<\/f>/); assert.match(sheet,/t="inlineStr"><is><t xml:space="preserve">=literal/);
  assert.match(sheet, /&lt;script&gt;原样文本/); assert.match(sheet,/<pane ySplit="1"/); assert(zip.getEntry('xl/worksheets/sheet2.xml'));
  const content='print("你好")\n# preserve trailing spaces  \n';
  const code=prepareGeneratedFile({name:'lesson.py',format:'text',revision:0,content},[]);
  assert.equal(code.data.toString(),content); assert.equal(code.file.kind,'code');
  const bundle=prepareGeneratedFile({name:'lesson.zip',format:'zip',revision:0,files:[{name:'src/lesson.py',content},{name:'README.md',content:'# 用法\npython src/lesson.py'}]},[]);
  assert.equal(new AdmZip(bundle.data).readAsText('src/lesson.py'),content);
  assert.equal(bundle.file.sha256,createHash('sha256').update(bundle.data).digest('hex'));
});

test('reject fake binary formats, path traversal, duplicate names and external/unsafe formulas', () => {
  for(const bad of [
    {...input,format:'text',workbook:undefined,content:'x'},
    {...input,name:'fake.csv'},
    {...input,workbook:{sheets:[{name:'x',rows:[[{formula:'HYPERLINK(A1)'}]]}]}},
    {...input,workbook:{sheets:[{name:'x',rows:[[{formula:'Sheet2!A1'}]]}]}},
    {...input,workbook:{sheets:[{name:'x',rows:[[{formula:"cmd|' /C calc'!A0"}]]}]}},
    {...input,workbook:{sheets:[{name:'x',rows:[[Infinity]]}]}},
    {...input,workbook:{sheets:[{name:'x',rows:[]},{name:'X',rows:[]}]}},
    {name:'x.zip',format:'zip',revision:0,files:[{name:'../secret',content:'x'}]},
    {name:'x.zip',format:'zip',revision:0,files:[{name:'A.py',content:'x'},{name:'a.py',content:'y'}]},
    {name:'x.zip',format:'zip',revision:0,files:[{name:'fake.pdf',content:'x'}]},
  ]) assert.throws(()=>prepareGeneratedFile(bad,[]));
});

test('binary save is idempotent after restart, cancellation/commit failure removes new bytes, and published snapshots survive deletion', async t => {
  const store=temporary(t); let workspace=state(), writes=0;
  const context={state:()=>workspace, store,ownerId:'me',runId:'run',canWrite:()=>true,commit:()=>{writes++;}};
  const receipt=await saveGeneratedFile(input,context);
  assert.equal(receipt.saved,true); const first=structuredClone(workspace.files![0]);
  workspace=structuredClone(workspace);
  assert.deepEqual(await saveGeneratedFile(input,context),receipt); assert.equal(writes,1); assert.equal(store.usage('me').files,2);
  const artifact={...first,id:artifactId('corn','direct-corn',first),agentId:'corn',fileId:first.id,title:'计划',summary:'数据',preview:'',conversationId:'direct-corn',sourceMessageIds:['c2'],runId:'run',notification:'完成'};
  workspace.artifacts=[artifact]; workspace.files=[];
  store.prune(generatedFileReferences({corn:workspace}));
  assert(new AdmZip(store.read(first.blobId!).data).getEntry('xl/workbook.xml'));
  assert.equal(artifactReference(artifact).kind,'spreadsheet'); assert(!('blobId' in artifactReference(artifact)));
  const fail={...context,runId:'fail',commit:()=>{throw Error('disk');}};
  await assert.rejects(()=>saveGeneratedFile({...input,name:'failure.xlsx'},fail));
  assert.equal(store.usage('me').files,2); assert.deepEqual(workspace.files,[]);
  const controller=new AbortController();
  const slowStore={...store,save:async (...args: Parameters<typeof store.save>)=>{const result=store.save(...args);controller.abort();return result;}};
  await assert.rejects(()=>saveGeneratedFile({...input,name:'cancel.xlsx'},{...context,store:slowStore,runId:'cancel',signal:controller.signal}));
  assert.equal(store.usage('me').files,2); assert.deepEqual(workspace.files,[]);
  await assert.rejects(()=>saveGeneratedFile(input,{...context,runId:'revoked',canWrite:()=>false}));
  assert.equal(store.usage('me').files,2);
});

test('read_file pages retain original text/version, and write_file cannot impersonate an Excel workbook', async t => {
  const workspace=state(), db=createSeed(), chat=db.conversations.find(c=>c.id==='direct-corn')!, source=db.messages.find(m=>m.id==='c2')!;
  const ctx={state:()=>workspace,db,chat,source,now:()=>Date.now()};
  const content='可验证的完整代码\n'.repeat(800);
  const saved=await executeWorkspaceTool('write_file',{name:'long.py',content,revision:0},ctx);
  const chunks:string[]=[];let offset:number|null=0, version:unknown;
  while(offset!==null){const page=await executeWorkspaceTool('read_file',{id:saved.id,offset,...(version?{contentVersion:version}:{})},ctx);assert.equal(typeof page.content,'string'); assert((page.content as string).length<=3000);chunks.push(page.content as string);offset=page.nextOffset as number|null;version=page.contentVersion;}
  assert.equal(chunks.join(''),content);
  await assert.rejects(()=>executeWorkspaceTool('read_file',{id:saved.id,contentVersion:'changed'},ctx));
  await assert.rejects(()=>executeWorkspaceTool('write_file',{name:'fake.xlsx',content:'a,b',revision:0},ctx));
});

test('owner-only download returns immutable binary bytes after working-file deletion; private background creation remains scoped', async t => {
  const store=temporary(t), db=createSeed(), agent=db.principals.find(p=>p.id==='corn')!, chat=db.conversations.find(c=>c.id==='direct-corn')!, source=db.messages.find(m=>m.id==='c2')!;
  const app=express();
  const service=createAgentWorkspaceService({db,commit:()=>{},actor:req=>db.principals.find(p=>p.id===(req.query.actorId??'me'))!,execute:async()=>({text:'',failed:false}),deliver:()=>{},capacity:()=>true,fileStore:store});
  service.register(app);app.use((e:any,_q:any,r:any,_n:any)=>r.status(e.status??500).json({code:e.code}));
  const server=createServer(app);await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const address=server.address();assert(address&&typeof address!=='string');
  t.after(async()=>{service.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  const quiet=service.tools(agent,chat,source,'quiet',()=>true,true,false)!;
  assert(!quiet.definitions.some(t=>t.function.name==='create_file'));
  assert((await quiet.execute('create_file',input,'denied')).error);
  const hooks=service.tools(agent,chat,source,'private',()=>true,true,true)!;
  assert(hooks.definitions.some(t=>t.function.name==='create_file'));
  const saved=await hooks.execute('create_file',input,'file');assert.equal(saved.saved,true);
  const workspace=service.workspace(agent), file=workspace.files![0];
  const artifact={...file,id:'published',agentId:agent.id,fileId:file.id,title:'计划',summary:'实际文件',preview:file.content.slice(0,1200),conversationId:chat.id,sourceMessageIds:[source.id],runId:'private',createdAt:file.createdAt,notification:'已完成'};
  workspace.artifacts=[artifact];workspace.files=[];
  const url=`http://127.0.0.1:${address.port}/api/agents/corn/artifacts/published/download`;
  assert.equal((await fetch(`${url}?actorId=xia`)).status,403);
  const response=await fetch(`${url}?actorId=me`);assert.equal(response.status,200);assert.match(response.headers.get('content-type')!,/spreadsheetml/);assert.match(response.headers.get('content-disposition')!,/attachment/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),store.read(file.blobId!).data);
  workspace.artifacts![0].conversationId='missing';assert.equal((await fetch(`${url}?actorId=me`)).status,404);
});

test('clearing old chat attachments never deletes working or published deliverable bytes in the shared store', async t => {
  const {createAttachmentCleanup}=await import('./attachment-cleanup.js');
  const store=temporary(t), db=createSeed(), workspace=state();
  db.agentWorkspaces={corn:workspace};
  await saveGeneratedFile(input,{state:()=>workspace,store,ownerId:'me',runId:'protect',canWrite:()=>true,commit:()=>{}});
  const file=workspace.files![0];
  workspace.artifacts=[{...file,id:'protected-artifact',agentId:'corn',fileId:file.id,title:'计划',summary:'已完成',preview:'',conversationId:'direct-corn',sourceMessageIds:['c2'],runId:'protect',notification:'已完成'}];
  workspace.files=[];
  const sent=store.save({type:'file',name:'old-chat.txt',url:`data:text/plain;base64,${Buffer.from('old chat text '.repeat(2000)).toString('base64')}`},'me');
  db.messages.push({id:'old-upload',senderId:'me',conversationId:'direct-corn',text:'',attachment:sent.attachment,createdAt:new Date(0).toISOString(),reactions:{}});
  const cleanup=createAttachmentCleanup({db,store,commit:()=>{},authorize:()=>{},cancelledReplies:()=>{}});
  assert.equal((await cleanup('me','one')).removedFiles,1);
  assert(store.read(file.blobId!).data.length>0);assert.throws(()=>store.read(sent.id));
  await assert.rejects(()=>cleanup('me','two'),{code:'ATTACHMENT_CLEANUP_UNAVAILABLE'});
  assert(store.read(file.blobId!).data.length>0);
});

test('startup repairs missing companion cards without another notification or changing delivered text', async()=>{
 const {reconcileDeliveredArtifactCards}=await import('./agent-deliverables.js');
 const db=createSeed(),workspace=state(),at='2026-10-21T01:00:00Z';
 db.agentWorkspaces={corn:workspace};
 const first={id:'main',agentId:'corn',fileId:'doc',title:'报告',name:'report.md',summary:'完成',revision:1,preview:'# 结果',content:'# 结果',conversationId:'direct-corn',sourceMessageIds:['c2'],runId:'same-run',createdAt:at,notification:'完成'};
 const second={...first,id:'companion',fileId:'code',name:'code.py',content:'print(3)',notification:''};
 workspace.artifacts=[first,second];
 db.messages.push({id:'one-notification',senderId:'corn',conversationId:'direct-corn',text:'已完成报告。',createdAt:'2026-10-21T01:05:00Z',reactions:{},artifacts:[artifactReference(first)]});
 assert.equal(reconcileDeliveredArtifactCards(db),true);assert.equal(reconcileDeliveredArtifactCards(db),false);
 const message=db.messages.at(-1)!;assert.equal(message.text,'已完成报告。');assert.deepEqual(message.artifacts?.map(a=>a.id),['main','companion']);
 assert.equal(db.messages.filter(m=>m.id==='one-notification').length,1);
 // New files written after delivery and foreign chat files are not appended to history.
 workspace.artifacts.push({...second,id:'later',createdAt:'2026-10-21T02:00:00Z'},{...second,id:'other-chat',conversationId:'weekend'});
 assert.equal(reconcileDeliveredArtifactCards(db),false);
});
