/** Real React/Chromium integration of bounded pages, stream changes, scroll and card/detail requests. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { WebSocketServer, type WebSocket } from 'ws';
import { createSeed } from '../server/seed';
import { messagePage, conversationSummaries, searchConversations } from '../server/chat-queries';
import { MessageHistoryPublisher } from '../server/message-history-publisher';
import { ideaListPage, goalListPage } from '../server/list-contracts';
import { SnapshotDeltaPublisher } from '../src/lib/snapshot-delta';
import type { Bootstrap } from '../src/types';
import type { AgentIdea, GoalItem } from '../src/initiative-types';
const bundle = await build({ stdin: { resolveDir: resolve(import.meta.dirname, '..'), loader: 'tsx', contents: `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useMewa } from './src/lib/client';
import { useMessageHistory } from './src/lib/use-message-history';
import { HistoryLoader } from './src/components/HistoryLoader';
import { InitiativePage } from './src/components/InitiativePage';
import { ChatSearch } from './src/components/ChatSearch';
import { CompanionSidebar } from './src/components/CompanionSidebar';
function Fixture() {
 const [actor,setActor] = useState('me'), [chat,setChat] = useState('direct-xia'), [view,setView] = useState('chat'), [search,setSearch] = useState(false);
 const state = useMewa(actor,chat), scrollRef = useRef(null), atBottomRef = useRef(false);
 const history = useMessageHistory({ messages: state.data?.messages ?? [], scopeKey: actor+':'+chat, scrollRef, atBottomRef, remote: state.history });
 window.fixture = { state, history, setActor, setChat, setView, setSearch };
 return <><p id="actor">{state.data?.principals.find(p=>p.id===actor)?.id}</p><p id="status">{state.status}</p><p id="count">{state.data?.messages.length}</p>
 {view==='chat' ? <><button id="earlier" onClick={history.loadEarlier}>Earlier</button><button id="later" onClick={history.loadLater}>Later</button>
 <div ref={scrollRef} id="scroll" style={{height:320,overflow:'auto',overflowAnchor:'none'}} onScroll={()=>{ const top=scrollRef.current.getBoundingClientRect().top; const row=[...scrollRef.current.querySelectorAll('.message-row')].find(el=>el.getBoundingClientRect().bottom>=top); if(row){const id=row.dataset.testid.slice(8);state.history?.rememberAnchor(id);scrollRef.current.dataset.readingAnchor=id;} }}>
 <HistoryLoader remainingCount={history.remainingCount} hasMore={state.history?.hasEarlier} loading={state.history?.loading} onLoad={history.loadEarlier}/>
 {history.visibleMessages.map(m=><div key={m.id} className="message-row" data-testid={'message-'+m.id} style={{height:40}}>{m.deletedAt?'DELETED':m.text}</div>)}</div></> : view==='sidebar' && state.data ? <CompanionSidebar remote={{actorId:actor,revision:state.data.revision}} overview={null} open={true} main={state.data.conversations.find(c=>c.id==='direct-xia')} threads={state.data.conversations.filter(c=>c.thread)} messages={new Map()} unread={new Map()} connected={true} creating={false} onBack={()=>{}} onSelect={id=>{setChat(id);setView('chat')}} onCreate={()=>{}} onDelete={async()=>false}/> : state.data && <InitiativePage view={view} actorId={actor} data={state.data} onOpenChat={async()=>{}} startChat={async()=>{throw Error('unused')}} renderChat={()=>null}/>}
 {search && state.data && <ChatSearch remote={{actorId:actor,conversationId:chat}} messages={state.data.messages} principals={new Map(state.data.principals.map(p=>[p.id,p]))} conversationName="Fixture" onClose={()=>setSearch(false)} onSelect={id=>{setSearch(false);history.revealMessage(id)}}/>}</>;
}
createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture/></React.StrictMode>);
` }, bundle:true,write:false,platform:'browser',format:'iife',jsx:'automatic',loader:{'.css':'empty'}, define:{'process.env.NODE_ENV':'"development"'} });
const db = createSeed(); db.revision=1;
db.principals.find(person=>person.id==='xia')!.kind='agent';
for(const person of db.principals)if(person.kind==='agent')person.ownerId=person.id==='xia'?'me':undefined;
db.messages=Array.from({length:220},(_,i)=>({id:`m-${String(i).padStart(3,'0')}`,conversationId:'direct-xia',senderId:i%2?'xia':'me',text:`message ${i}`,createdAt:new Date(Date.UTC(2026,9,28,0,0,i)).toISOString(),reactions:{}}));
db.messages[3].attachment={name:'old-attachment-needle.txt',type:'file',url:'/synthetic'};
db.conversations.push({id:'thread-search',name:'Archived project',kind:'direct',ownerId:'me',memberIds:['me','xia'],createdAt:new Date(0).toISOString(),thread:{parentId:'direct-xia',purpose:'task',requestId:'thread',requestSignature:'thread'}});
db.messages.push({...db.messages[0],id:'thread-old',conversationId:'thread-search',text:'needle-old-sidebar'},{...db.messages[1],id:'thread-new',conversationId:'thread-search',text:'unrelated last message'});
const ideas:AgentIdea[]=Array.from({length:45},(_,i)=>({id:`idea-${String(i).padStart(3,'0')}`,ownerId:'me',agentId:'xia',conversationId:'direct-xia',topicKey:String(i),title:`Idea ${i}`,summary:'Short summary',reason:'Reason',nextStep:'Detailed step',category:'work',sourceMessageIds:[],evidence:'Evidence',assessment:{relevance:1,value:1,novelty:1,confidence:1,timing:1},status:'suggested',revision:1,createdAt:new Date(i*1000).toISOString(),updatedAt:new Date(i*1000).toISOString(),expiresAt:'2099-01-01',delivery:'ideas',runId:'run',components:[{id:'component',title:'Component',description:'Description',instruction:'Instruction'}]}));
const goals:GoalItem[]=ideas.map(idea=>({id:idea.id.replace('idea','goal'),agentId:'xia',conversationId:'direct-xia',title:idea.title.replace('Idea','Goal'),instruction:'Detailed goal instructions',status:'active',revision:1,updatedAt:idea.updatedAt,taskHistory:[]}));
const history=new MessageHistoryPublisher(1), sockets=new WebSocketServer({noServer:true});
const connections=new Map<WebSocket,{actor:string;chat:string;revision?:number;publisher:SnapshotDeltaPublisher}>();
const counts={bootstrap:0,pages:0,around:0,ideaLists:0,ideaDetails:0,goalLists:0,goalDetails:0,chatSearch:0};
function snapshot(actor:string,chat:string,since?:number):Bootstrap {
 const chats=db.conversations.filter(c=>c.memberIds.includes(actor)), visible=chats.some(c=>c.id===chat);
 const page=visible?messagePage(db,actor,chat):undefined;
 return {version:1,revision:db.revision,provider:'demo',friendIds:[],principals:db.principals,conversations:chats,messages:page?.items??[],history:{protocol:'window-v1',conversationId:visible?chat:undefined,nextCursor:page?.nextCursor??null,nextAfterCursor:page?.nextAfterCursor??null,...history.since(since,chat),summaries:conversationSummaries(db,actor),relatedMessages:page?.relatedMessages??[]}};
}
function publish() { for(const [socket,c]of connections){const frame=c.publisher.next(snapshot(c.actor,c.chat,c.revision));if(frame){socket.send(JSON.stringify(frame));c.revision=db.revision}} }
function edit(update:()=>void){const before=[...db.messages];update();db.revision!++;history.record(before,db.messages,db.revision!);publish()}
let deleteDuringPage = false, pageGate: Promise<void> | undefined, releasePage: (() => void) | undefined;
const server=createServer(async(req,res)=>{
 const u=new URL(req.url!,'http://localhost');
 if(u.pathname==='/'){res.setHeader('Content-Type','text/html');res.end('<!doctype html><div id="root"></div><script src="/fixture.js"></script>');return}
 if(u.pathname==='/fixture.js'){res.setHeader('Content-Type','text/javascript');res.end(bundle.outputFiles[0].contents);return}
 res.setHeader('Content-Type','application/json');
 try {
 const actor=u.searchParams.get('actorId')??'me', query=Object.fromEntries(u.searchParams);
 if(u.pathname==='/api/conversations/search'){counts.chatSearch++;res.end(JSON.stringify(searchConversations(db,actor,query.q,query.parentId)));return}
 if(u.pathname==='/api/bootstrap'){counts.bootstrap++;res.end(JSON.stringify(snapshot(actor,u.searchParams.get('conversationId')??'direct-xia')));return}
 if(u.pathname.match(/^\/api\/conversations\/[^/]+\/messages$/)){counts.pages++;if(query.around)counts.around++;const result=messagePage(db,actor,u.pathname.split('/')[3],query);if(deleteDuringPage){deleteDuringPage=false;edit(()=>{db.messages[123]={...db.messages[123],deletedAt:new Date().toISOString(),text:''}});await pageGate;}res.end(JSON.stringify(result));return}
 if(u.pathname==='/api/agents/xia/ideas'){counts.ideaLists++;res.end(JSON.stringify({...ideaListPage(ideas,actor,db.revision!,query),attention:{status:'ready'}}));return}
 if(u.pathname==='/api/agents/xia/work'){counts.goalLists++;res.end(JSON.stringify(goalListPage(goals,actor,db.revision!,query)));return}
 if(u.pathname.startsWith('/api/agents/xia/ideas/')){counts.ideaDetails++;res.end(JSON.stringify({item:ideas.find(i=>i.id===u.pathname.split('/').at(-1))}));return}
 if(u.pathname.startsWith('/api/agents/xia/work/')){counts.goalDetails++;res.end(JSON.stringify({item:goals.find(i=>i.id===u.pathname.split('/').at(-1))}));return}
 res.statusCode=404;res.end('{}');
 }catch(error){res.statusCode=(error as any).status??500;res.end(JSON.stringify({error:(error as Error).message,code:(error as any).code}))}
});
server.on('upgrade',(req,socket,head)=>sockets.handleUpgrade(req,socket,head,client=>{const q=new URL(req.url!,'http://localhost').searchParams,c={actor:q.get('actorId')!,chat:q.get('conversationId')!,revision:db.revision,publisher:new SnapshotDeltaPublisher()};connections.set(client,c);client.on('close',()=>connections.delete(client));client.send(JSON.stringify(c.publisher.initial(snapshot(c.actor,c.chat))))}));
await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch();const errors:string[]=[];
try {
 const page=await browser.newPage({viewport:{width:1280,height:900},reducedMotion:'reduce'});page.on('pageerror',e=>errors.push(e.message));
 await page.goto(`http://127.0.0.1:${(server.address() as any).port}`);
 await page.waitForFunction(()=>document.querySelector('#count')?.textContent==='50'&&document.querySelector('#status')?.textContent==='connected');
 assert.equal(counts.bootstrap,1);assert.equal(await page.locator('.message-row').count(),50);
 await page.locator('#scroll').evaluate(async el=>{el.scrollTop=120;await new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done())))});
 const anchor=await page.locator('[data-testid="message-m-173"]').evaluate(el=>el.getBoundingClientRect().top);
 pageGate=new Promise<void>(done=>{releasePage=done});deleteDuringPage=true;await page.click('#earlier');
 await page.waitForFunction(()=>(window as any).fixture.state.data?.revision===2);
 releasePage!();releasePage=undefined;pageGate=undefined;
 await page.waitForFunction(()=>document.querySelector('#count')?.textContent==='100'&&!(window as any).fixture.state.history?.loading);
 await page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
 const after=await page.locator('[data-testid="message-m-173"]').evaluate(el=>el.getBoundingClientRect().top);assert(Math.abs(after-anchor)<2,`prepend moved anchor ${after-anchor}px`);
 await page.waitForFunction(()=>document.querySelector('[data-testid="message-m-123"]')?.textContent==='DELETED');
 edit(()=>{db.messages[124]={...db.messages[124],deletedAt:new Date().toISOString(),text:''}});
 await page.waitForFunction(()=>document.querySelector('[data-testid="message-m-124"]')?.textContent==='DELETED');
 await page.evaluate(()=>(window as any).fixture.history.revealMessage('m-040'));
 await page.waitForFunction(()=>!!document.querySelector('[data-testid="message-m-040"]'));assert.equal(await page.locator('#count').textContent(),'50');
 assert(!(await page.locator('[data-testid="message-m-219"]').count()),'around must not splice distant tail into history');
 // The scroll handler records the first visible row. Let the reveal finish,
 // then place the target at the top as a reader would before disconnecting.
 const restoredAnchor = page.locator('[data-testid="message-m-040"].message-highlight');
 await restoredAnchor.waitFor();
 await restoredAnchor.evaluate(target => {
   const viewport = document.querySelector<HTMLElement>('#scroll')!;
   viewport.scrollTop += target.getBoundingClientRect().top - viewport.getBoundingClientRect().top + 1;
 });
 await page.waitForFunction(() => document.querySelector<HTMLElement>('#scroll')?.dataset.readingAnchor === 'm-040');
 const aroundBefore=counts.around;const restoredPage=page.waitForResponse(response=>new URL(response.url()).searchParams.get('around')==='m-040');for(const socket of connections.keys())socket.close(4000,'fixture reconnect');
 await(await restoredPage).finished();
 await page.waitForFunction(()=>document.querySelector('#status')?.textContent==='connected'&&document.querySelector('[data-testid="message-m-040"]'),undefined,{timeout:8000});assert(counts.around>aroundBefore,'reconnect restores old reading anchor');
 await page.click('#later');await page.waitForFunction(()=>document.querySelector('#count')?.textContent==='100');
 await page.evaluate(()=>(window as any).fixture.setSearch(true));await page.getByRole('textbox').fill('old-attachment-needle');
 await page.waitForFunction(()=>document.querySelector('.chat-search-results')?.textContent?.includes('old-attachment-needle'));
 await page.locator('.chat-search-result').first().click();await page.waitForFunction(()=>!!document.querySelector('[data-testid="message-m-003"]'));
 await page.evaluate(()=>(window as any).fixture.setView('ideas'));await page.waitForFunction(()=>document.querySelectorAll('.initiative-idea-row').length===20,undefined,{timeout:5000}).catch(async e=>{console.log({counts,errors,body:await page.locator('body').innerText()});throw e});
 assert.equal(counts.ideaDetails,0);await page.getByRole('button',{name:/^(显示更多|Show more)$/,exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.initiative-idea-row').length===40);
 await page.locator('.initiative-idea-row').first().locator('.initiative-row-open').click();await page.waitForFunction(()=>document.querySelector('[role="dialog"]')?.textContent?.includes('Detailed step'));assert.equal(counts.ideaDetails,1);
 await page.keyboard.press('Escape');await page.evaluate(()=>(window as any).fixture.setView('goals'));await page.waitForFunction(()=>document.querySelectorAll('.initiative-goal-row').length===20);
 assert.equal(counts.goalDetails,0);await page.locator('.initiative-goal-row').first().locator('.initiative-row-open').click();await page.waitForFunction(()=>document.querySelector('[role="dialog"]')?.textContent?.includes('Detailed goal instructions'));assert.equal(counts.goalDetails,1);
 await page.keyboard.press('Escape');await page.evaluate(()=>(window as any).fixture.setView('sidebar'));await page.getByRole('searchbox').fill('needle-old-sidebar');
 await page.waitForFunction(()=>document.querySelector('.companion-thread-list')?.textContent?.includes('Archived project'));assert.equal(counts.chatSearch,1);await page.getByRole('button',{name:'Archived project',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#count')?.textContent==='2');
 edit(()=>{db.conversations=db.conversations.map(chat=>chat.id==='thread-search'?{...chat,memberIds:['xia']}:chat)});await page.waitForFunction(()=>document.querySelector('#count')?.textContent==='0');
 await page.evaluate(()=>{(window as any).fixture.setView('chat');(window as any).fixture.setActor('chen')});await page.waitForFunction(()=>document.querySelector('#actor')?.textContent==='chen'&&document.querySelector('#count')?.textContent==='0');
 assert.equal(await page.locator('.message-row').count(),0);assert.deepEqual(errors,[]);
 console.log(JSON.stringify({passed:true,counts,scrollAnchorDeltaPx:after-anchor,checks:['bounded initial page','scroll anchor stable on prepend','late page cannot revive deleted message','old loaded tombstone delta','around without gaps','reconnect anchor restore','forward pages','attachment history search','paged cards and on-demand details','sidebar old-history search','membership revocation clears history','identity isolation']},null,2));
}finally{releasePage?.();await browser.close();for(const socket of connections.keys())socket.terminate();await new Promise<void>(r=>sockets.close(()=>r()));server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()))}
