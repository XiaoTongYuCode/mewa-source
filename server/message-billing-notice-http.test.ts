import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Router } from 'express';
import { WebSocket } from 'ws';
import { createMewaServer } from './app.js';
import { createSeed } from './seed.js';
import { HttpError } from './http-error.js';
import type { BillingService } from './billing.js';
import type { Bootstrap, Message } from '../src/types.js';

const resetAt = '2026-11-01T04:15:00.000Z';
async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 7_000;
  while (!await check()) { if (Date.now() > deadline) throw new Error('billing reply did not settle'); await new Promise(done => setTimeout(done,20)); }
}

for (const failAt of [1,2]) test(`HTTP model credit failure at reservation ${failAt} saves one trusted account-scoped notice`, { timeout:15_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(),'mewa-credit-message-')), dataFile = join(directory,'db.json');
  const seed = createSeed(); seed.principals.find(person=>person.id==='corn')!.ownerId='me';
  seed.conversations.push({id:'credit-group',name:'Credit test',kind:'group',ownerId:'me',memberIds:['me','xia','corn'],createdAt:new Date().toISOString()});
  writeFileSync(dataFile,JSON.stringify(seed));
  let reservations=0, calls=0;
  const scopes:string[]=[];
  const billing = {
    adminMessagesRouter:Router(), adminRouter:Router(), commerce:{enabled:false},
    async begin(scope:{ownerId:string}) {
      scopes.push(scope.ownerId);
      if (++reservations===failAt) throw new HttpError(402,'PRIVATE_PAYER_DETAILS', 'CREDIT_INSUFFICIENT',{resetAt,requiredCredits:123456,ownerId:'PRIVATE_OTHER_PAYER'});
      return {async finish(){}};
    },
  } as unknown as BillingService;
  const gateway = createServer(async(req,res)=>{
    calls++; for await(const _chunk of req) { /* drain the actual model request */ }
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({usage:{prompt_tokens:10,completion_tokens:10},choices:[{finish_reason:'tool_calls',message:{content:'',tool_calls:[{id:'look',type:'function',function:{name:'display_expression',arguments:'{"state":"wink"}'}}]}}]}));
  });
  await new Promise<void>(done=>gateway.listen(0,'127.0.0.1',done));
  const app=createMewaServer({dataFile,auth:false,billing,provider:{baseUrl:`http://127.0.0.1:${(gateway.address() as {port:number}).port}/v1`,apiKey:'fixture-only',model:'fixture'}});
  await new Promise<void>(done=>app.httpServer.listen(0,'127.0.0.1',done));
  const base=`http://127.0.0.1:${(app.httpServer.address() as {port:number}).port}`;
  const snapshots:Bootstrap[]=[];
  const ws=new WebSocket(base.replace('http:','ws:')+'/ws?actorId=me');
  ws.on('message',raw=>{const frame=JSON.parse(raw.toString());if(frame.type==='snapshot')snapshots.push(frame.data)});
  t.after(async()=>{ws.terminate();await app.close();gateway.closeAllConnections();await new Promise<void>(done=>gateway.close(()=>done()));rmSync(directory,{recursive:true,force:true})});
  const response=await fetch(base+'/api/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({actorId:'me',conversationId:'credit-group',text:'@Corn 请继续查看资料',agentMentionIds:['corn']})});
  assert.equal(response.status,201);const source=await response.json() as Message, replyId=`reply-${source.id}-corn`;
  let reply:Message|undefined;
  await until(async()=>{const snapshot=await(await fetch(base+'/api/bootstrap?actorId=me')).json() as Bootstrap;reply=snapshot.messages.find(message=>message.id===replyId);return !!reply});
  assert.equal(reply!.text,'本次回复暂未完成。');
  assert.deepEqual(reply!.billingNotice,{type:'credit_insufficient',resetAt});assert(!('billingNoticeOwnerId' in reply!));
  assert.equal(calls,failAt-1,'the rejected reservation cannot reach the model');assert.deepEqual(scopes,Array(failAt).fill('me'));
  await until(()=>snapshots.some(snapshot=>snapshot.messages.some(message=>message.id===replyId&&message.billingNotice?.resetAt===resetAt)));
  for(const actor of ['me','xia']) {
    const snapshot=await(await fetch(base+`/api/bootstrap?actorId=${actor}&history=window-v1&conversationId=credit-group`)).json() as Bootstrap;
    const page=await(await fetch(base+`/api/conversations/credit-group/messages?actorId=${actor}`)).json() as {items:Message[]};
    for(const message of [snapshot.messages.find(message=>message.id===replyId),page.items.find(message=>message.id===replyId)]) {
      assert(message);assert(!('billingNoticeOwnerId' in message));
      assert.equal(!!message.billingNotice,actor==='me');
      assert(!/PRIVATE_|requiredCredits|123456/.test(JSON.stringify(message)));
    }
  }
  const stored=JSON.parse(readFileSync(dataFile,'utf8'));
  const saved=stored.messages.filter((message:Message)=>message.id===replyId);
  assert.equal(saved.length,1);assert.equal(saved[0].billingNoticeOwnerId,'me');
  assert(!stored.pendingAgentReplies[replyId]);
});
