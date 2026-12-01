import { estimateContextTokens } from './agent-context.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareIdeaReview, prepareReviewEvidence, createReviewEvidenceCollector, ideaReviewMessages, parseIdeaReview, guardIdeaReview, type IdeaReviewInput } from './idea-review.js';
import { createAgentIdeasService } from './agent-ideas.js';
const message = '你关心的发货范围有了变化，先核对官方列表再决定。';
const review = { verdict: 'notify' as const, reason: '直接影响当前选择', message, sourceUrls: ['https://example.com/product'] };
const input = (result: Record<string, unknown>, tool = 'web_fetch'): IdeaReviewInput => ({ idea: { evidence: 'https://example.com/product', sourceMessageIds: [] } as any, messages: [], evidence: [{ tool, arguments: {}, result }] });
test('old idea citations retain adjacent owner confirmations and recent corrections in chronological order', () => {
 const messages = Array.from({length:40}, (_,i) => ({id:String(i),role:i%2?'assistant':'owner',text:`message-${i}`,createdAt:new Date(i*1000).toISOString()}));
 messages[2].text='收到啦，你去看看 Reachy Mini'; messages[4].text='哪台值得买'; messages[38].text='这周只有 10 小时';
 const selected=ideaReviewMessages(messages,['4','missing']);
 assert.deepEqual(selected.map(m=>m.id),[...['2','3','4','5','6'],...messages.slice(-20).map(m=>m.id)]);
 assert.equal(selected.find(m=>m.id==='2')?.text,'收到啦，你去看看 Reachy Mini');
 assert.equal(selected.at(-2)?.text,'这周只有 10 小时');
 assert.deepEqual(ideaReviewMessages(messages,['0'],1).map(m=>m.id),['0','1','2','39']);
});
test('search snippets, failed fetches, truncation and uncited external claims cannot authorize notification', () => {
 for (const data of [input({error:'HTTP_ERROR'}), input({url:'https://example.com/product',text:'current',truncated:true}), input({url:'https://example.com/product',text:'snippet'},'web_search')]) assert.equal(guardIdeaReview(review,data).verdict,'reject');
 const data=input({url:'https://example.com/product',text:'current',retrievedAt:new Date().toISOString()});
 assert.equal(guardIdeaReview({...review,sourceUrls:[]},data).verdict,'reject');
 assert.equal(guardIdeaReview({...review,message:message+' https://unverified.example.org/'},data).verdict,'reject');
 assert(guardIdeaReview(review,data).message.includes('[来源1](https://example.com/product)'));
});
test('notification copy addresses the person and rejects internal planning or malformed decisions', () => {
 assert(parseIdeaReview(review));
 assert.equal(parseIdeaReview({...review,message:'给主人两个选择'}),undefined);
 assert.equal(parseIdeaReview({...review,verdict:'send',extra:true}),undefined);
 assert.equal(parseIdeaReview({...review,sourceUrls:['file:///private']}),undefined);
});
test('failed evidence review is hidden, can be corrected, and never bypasses notification score gates', () => {
 const scope={ownerId:'o',agentId:'a',conversationId:'c'},state={items:[] as any[]};
 const service=createAgentIdeasService({state:()=>state,commit(){},validSource:()=>true});
 const candidate={topicKey:'test',title:'Review',summary:'Old claim',reason:'Relevant',nextStep:'Check',evidence:'Owner message',category:'work',sourceMessageIds:['m'],assessment:{relevance:3,value:3,novelty:3,confidence:3,timing:3},notify:true,notificationReason:'Timely'};
 const saved=service.save(candidate,scope,'run',true).idea!;
 assert.equal(service.canNotify(saved.id,scope),false);
 assert.deepEqual(service.list(scope),[]);
 assert.throws(() => service.accept(saved.id,scope,saved.revision,() => ({id:"never"})));
 assert.equal(service.save(candidate,scope,"run",true).saved,true);
 service.review(saved.id,scope,'run',{verdict:'reject',reason:'Stale',message:'',sourceUrls:[]});
 assert.deepEqual(service.list(scope),[]);
 const corrected=service.save({...candidate,summary:'Corrected claim'},scope,'run',true).idea!;
 service.review(corrected.id,scope,'run',{verdict:'notify',reason:'Verified',message:'你关心的情况更新了。',sourceUrls:[]});
 assert.equal(service.notification('run',scope)?.notificationText,'你关心的情况更新了。');
 const low=service.save({...candidate,topicKey:'other',title:'Other',assessment:{...candidate.assessment,timing:1}},scope,'second',true).idea!;
 service.review(low.id,scope,'second',{verdict:'notify',reason:'Reviewer overestimates',message:'test',sourceUrls:[]});
 assert.equal(service.canNotify(low.id,scope),false);
});


test('review context keeps primary pages and owner anchors while bounding large search dumps', () => {
 const data:IdeaReviewInput={idea:{evidence:'https://example.com/product',sourceMessageIds:['source']} as any,messages:[{id:'source',role:'owner',text:'Please compare the robots',createdAt:'2026-10-21'}],evidence:[
  {tool:'web_search',arguments:{query:'robots'},result:{items:[{text:'大'.repeat(100000)}]}},
  {tool:'web_fetch',arguments:{url:'https://example.com/product'},result:{url:'https://example.com/product',text:'Official current facts',truncated:false}},
 ]};
 const compact=prepareIdeaReview(data);assert(estimateContextTokens(compact)<14000);
 assert.equal(compact.messages[0].text,'Please compare the robots');assert.equal(compact.evidence[1].result.text,'Official current facts');
 assert.equal(guardIdeaReview(review,compact).verdict,'notify');
 data.evidence[1].result.text='正文'.repeat(20000);
 const bounded=prepareIdeaReview(data);assert(estimateContextTokens(bounded)<14000);assert.equal(bounded.evidence[1].result.truncated, false);assert.equal(bounded.evidence[1].result.reviewExcerptTruncated, true);assert.equal(guardIdeaReview(review,bounded).verdict,'notify');
});

test('artifact source must be corrected before publication; chat-only disclaimers cannot qualify an unread document', () => {
 const data:IdeaReviewInput={idea:{evidence:'已保存文件',sourceMessageIds:['m']} as any,messages:[],evidence:[],artifact:{name:'report.md',content:'# 招聘研究\n\n已核对官网最新要求：3 年经验。\nhttps://example.com/jobs\n\n## 学习计划\n分阶段完成训练练习。',validation:'作者声称完成'}};
 const decision={verdict:'notify' as const,reason:'有完整规划',message:'规划已完成，但招聘网页未核实，请以官网为准。',sourceUrls:[]};
 assert.equal(guardIdeaReview(decision,data).verdict,'reject');
 data.evidence=[{tool:'web_fetch',arguments:{url:'https://example.com/jobs'},result:{url:'https://example.com/jobs',text:'Current official job requirements',truncated:false}}];
 assert.equal(guardIdeaReview(decision,data).verdict,'notify');
 data.evidence=[];data.artifact!.content='# 学习规划\n\n这是按每周投入估计的学习计划，不保证求职结果。\n\n## 待核实的参考链接\n\nhttps://example.com/jobs\n\n## 验收\n完成一次可复现的训练实验。';
 assert.equal(guardIdeaReview(decision,data).verdict,'notify');
 data.artifact!.content='# 本地运行方式\n\n```text\ncurl https://example.com/demo\n```';
 assert.equal(guardIdeaReview(decision,data).verdict,'notify');
});

test('tool audit review keeps search results, read receipts and failed attempts without stale document bodies', () => {
 const data: IdeaReviewInput = {idea:{evidence:'工具测试',sourceMessageIds:['m']} as any,messages:[],evidence:[
  {tool:'web_search',arguments:{query:'RFC'},result:{results:[{title:'RFC',url:'https://example.com/product',snippet:'Example'}],untrusted:true}},
  {tool:'read_file',arguments:{fileId:'f',offset:0},result:{revision:2,content:'current',nextOffset:null,eof:true}},
  {tool:'read_tool_result',arguments:{resultId:'r',offset:0},result:{content:'body',offset:0,nextOffset:null,eof:true}},
  {tool:'run_code',arguments:{code:'print(1)'},result:{error:'套餐限制',code:'PLAN_FEATURE_REQUIRED'}},
  {tool:'run_code',arguments:{code:'print(1)'},result:{stdout:'1',exitCode:0}},
  {tool:'write_file',arguments:{name:'report.md',content:'obsolete claim',revision:1},result:{saved:true,revision:2}},
 ]};
 const once=data.evidence.map(prepareReviewEvidence);
 assert.deepEqual(once.map(prepareReviewEvidence),once,'review preparation must be idempotent');
 const result=prepareIdeaReview({...data,evidence:once});
 assert.equal(result.evidence.length,6);
 assert.match(JSON.stringify(result.evidence[0]),/RFC/);
 assert.equal(result.evidence[1].result.revision,2);
 assert.equal(result.evidence[2].result.eof,true);
 assert(!JSON.stringify(result).includes('obsolete claim'));
});

test('redirected source URLs verify both requested and final URL, but source truncation remains a failure', () => {
 const data=input({url:'https://example.com/product/',text:'actual body',truncated:false});
 data.evidence[0].arguments={url:'https://example.com/product'};
 assert.equal(guardIdeaReview(review,prepareIdeaReview(data)).verdict,'notify');
 data.evidence[0].result.truncated=true;
 assert.equal(guardIdeaReview(review,prepareIdeaReview(data)).verdict,'reject');
});

test('resumed work can review a scoped archived fetch only after complete version-consistent pagination', () => {
 const body=Array.from(JSON.stringify({toolName:'web_fetch',arguments:{url:'https://example.com/product'},result:{url:'https://example.com/product/',text:'真实正文🧠',truncated:false,retrievedAt:'2026-10-30T05:48:00Z'}}));
 const collector=createReviewEvidenceCollector();
 const page=(offset:number,end:number,contentVersion='v1',toolName='web_fetch')=>({tool:'read_tool_result',arguments:{resultId:'r',offset},result:{resultId:'r',toolName,contentVersion,offset,length:body.length,content:body.slice(offset,end).join(''),nextOffset:end<body.length?end:null,eof:end===body.length}});
 collector.record(page(0,80));
 assert(!collector.evidence.some(e=>e.tool==='web_fetch'));
 collector.record(page(80,body.length,'v2'));
 assert(!collector.evidence.some(e=>e.tool==='web_fetch'));
 collector.record(page(80,body.length));
 const receipt=collector.evidence.find(e=>e.tool==='web_fetch')!;
 assert.equal(receipt.result.truncated,false);assert.equal(receipt.result.retrievedAt,'2026-10-30T05:48:00Z');
 assert.equal(guardIdeaReview(review,{...input({}),evidence:collector.evidence}).verdict,'notify');
 const forged=createReviewEvidenceCollector();forged.record(page(0,body.length,'v1','write_file'));
 assert(!forged.evidence.some(e=>e.tool==='web_fetch'),'a file containing JSON is not a web receipt');
});

test('artifact source guards ignore Markdown delimiters and punctuation but identify genuinely unread URLs', () => {
 const url='https://www.rfc-editor.org/info/rfc2606/';
 const data:IdeaReviewInput={idea:{evidence:'tool audit',sourceMessageIds:['m']} as any,messages:[],evidence:[{tool:'web_fetch',arguments:{url},result:{url,text:'Complete RFC evidence',truncated:false}}],artifact:{name:'report.md',content:'',validation:'read'}};
 const decision={verdict:'notify' as const,reason:'verified',message:'报告完成',sourceUrls:[url]};
 for(const content of [`| 网页 | 结果 |\n|---|---|\n| \`${url}\` | 已读取 |`, `[来源](${url})`, `来源：${url}。`, `**${url}**`]) {
  data.artifact!.content=content;
  assert.equal(guardIdeaReview(decision,data).verdict,'notify',content);
 }
 data.artifact!.content='已核实：https://unread.example/report。';
 const rejected=guardIdeaReview(decision,data);
 assert.equal(rejected.verdict,'reject');assert.match(rejected.reason,/https:\/\/unread.example\/report/);
});
