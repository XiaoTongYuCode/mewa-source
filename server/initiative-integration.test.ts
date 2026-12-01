import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMewaServer } from './app.js';
import { createSeed } from './seed.js';
import { parseQuestion } from './reply-options.js';

const call = (name: string, args: unknown, id = name) => ({ choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
const answer = (content: string) => ({ choices: [{ finish_reason: 'stop', message: { content } }] });
async function fixture(t: TestContext, respond: (body: any) => unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'mewa-initiative-')), dataFile = join(dir, 'db.json');
  let now = Date.parse('2026-10-21T04:00:00Z');
  const state = createSeed();
  // These cases exercise the executing discovery lane. Quiet Ideas maintenance
  // has dedicated integration coverage and must not consume this stub's replies.
  state.agentWakes = { events: [], policies: { corn: { enabled: true, timezone: 'Asia/Shanghai', quietStart: 23, quietEnd: 8, nextReviewAt: 0,
    ideaDay: '2026-10-21', ideaCount: 2 } } };
  state.messages.find(m => m.id === 'c2')!.createdAt = new Date(now - 600_000).toISOString();
  const failures: string[] = [];
  writeFileSync(dataFile, JSON.stringify(state));
  const gateway = createServer(async (req, res) => {
    try { let raw = ''; for await (const chunk of req) raw += chunk; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(respond(JSON.parse(raw)))); }
    catch (error) { failures.push(String(error)); res.statusCode = 500; res.end('controlled provider failed'); }
  });
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const address = gateway.address(); assert(address && typeof address !== 'string');
  const server = createMewaServer({ auth: false, dataFile, wakeNow: () => now, provider: { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'test-only', model: 'fixture' } });
  await new Promise<void>(resolve => server.httpServer.listen(0, '127.0.0.1', resolve));
  const appAddress = server.httpServer.address(); assert(appAddress && typeof appAddress !== 'string');
  t.after(async () => { await server.close(); gateway.closeAllConnections(); await new Promise<void>(resolve => gateway.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); assert.deepEqual(failures, []); });
  const api = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`http://127.0.0.1:${appAddress.port}/api${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() as any };
  };
  return { server, api, dataFile, stored: () => JSON.parse(readFileSync(dataFile, 'utf8')), advance: (ms: number) => { now += ms; }, until: async (predicate: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!predicate()) { assert.deepEqual(failures, []); assert(Date.now() < deadline, 'expected persisted result'); await new Promise(resolve => setTimeout(resolve, 25)); }
  } };
}

test('tool audit completes calculation, file readback and reviewed delivery with the same receipts', async t => {
 let step=0, reviewCount=0, sourceId='';
 const f=await fixture(t,body=>{
  if(body.tools.some((tool:any)=>tool.function.name==='submit_idea_review')) {
   reviewCount++;
   const input=JSON.parse(body.messages.find((m:any)=>m.role==='user').content);
   const receipt=(tool:string)=>input.evidence.find((e:any)=>e.tool===tool)?.result;
   assert.equal(receipt('calculate').result,5050);
   assert(receipt('get_current_time'));
   assert(receipt('list_files'));
   assert.equal(receipt('read_file').revision,1);
   assert.match(JSON.stringify(receipt('read_file')),/5050/);
   assert.match(input.artifact.content,/未测试/);
   return call('submit_idea_review',{verdict:'notify',reason:'实际回执与保存正文一致',message:'已完成计算和文件测试，其余能力未测试。',sourceUrls:[]});
  }
  const last=body.messages.filter((m:any)=>m.role==='tool').at(-1);
  const result=last?JSON.parse(last.content):undefined;
  switch(++step){
   case 1:return call('calculate',{expression:'100*101/2'},'calc');
   case 2:return call('get_current_time',{timezone:'Asia/Shanghai'},'time');
   case 3:return call('list_files',{},'list');
   case 4:return call('create_file',{name:'audit.md',format:'text',revision:0,content:'# 工具实测\n\n计算 1 到 100 的和为 5050。已读取当前时间和文件目录。其余能力未测试。'},'create');
   case 5:return call('read_file',{id:result.fileId ?? result.id ?? result.file?.id,offset:0},'read');
   case 6:{
    const saved=JSON.parse(body.messages.find((m:any)=>m.role==='tool'&&m.tool_call_id==='create').content);
    return call('publish_artifact',{fileId:saved.fileId ?? saved.id ?? saved.file?.id,revision:1,title:'工具实测报告',summary:'计算和文件测试结果',sourceMessageIds:[sourceId],validation:'已按真实回执和文件复读核对；其他能力未测试。'},'publish');
   }
   default:assert.equal(result.published,true);return answer('已完成计算和文件测试，报告已交付。');
  }
 });
 const sent=await f.api('/messages',{actorId:'me',conversationId:'direct-corn',text:'测试计算和文件工具，给我一份实测报告'});sourceId=sent.data.id;
 await f.until(()=>f.stored().messages.some((m:any)=>m.id===`reply-${sourceId}-corn`));
 const reply=f.stored().messages.find((m:any)=>m.id===`reply-${sourceId}-corn`);
 assert.equal(reviewCount,1);assert.equal(reply.artifacts.length,1);
 const workspace=await f.api('/agents/corn/workspace?actorId=me');
 assert.equal(workspace.status,200);
 const events=workspace.data.activities.filter((x:any)=>x.runId===reply.id);
 assert.equal(events.length,1);assert.equal(events[0].title,'工具实测报告');
 assert.match(events[0].summary,/已交付/);
});

test('unchanged rejected delivery reuses its review; corrected file and receipts get a fresh review', async t => {
 let step=0, reviews=0, sourceId='', fileId='';
 const publish=(revision:number)=>call('publish_artifact',{fileId,revision,title:'文件测试',summary:'保存与读取测试',sourceMessageIds:[sourceId],validation:'已保存并复读。'},`publish-${step}`);
 const f=await fixture(t,body=>{
  if(body.tools.some((tool:any)=>tool.function.name==='submit_idea_review')) {
   reviews++;
   const input=JSON.parse(body.messages.find((m:any)=>m.role==='user').content);
   assert.equal(input.evidence.some((e:any)=>e.tool==='publish_artifact'),false,'review feedback is not execution evidence');
   return call('submit_idea_review',reviews===1?{verdict:'reject',reason:'文件没有说明未测试的范围',message:'',sourceUrls:[]}:{verdict:'notify',reason:'已修正边界',message:'文件测试结果已保存，其他工具未测试。',sourceUrls:[]});
  }
  const last=body.messages.filter((m:any)=>m.role==='tool').at(-1);
  const result=last?JSON.parse(last.content):undefined;
  switch(++step){
   case 1:return call('write_file',{name:'retry.md',revision:0,content:'全部通过。'},'write-1');
   case 2:fileId=result.id;return call('read_file',{id:fileId},'read-1');
   case 3:return publish(1);
   case 4:assert.equal(result.published,false);return publish(1);
   case 5:assert.equal(result.reusedReview,true);return call('write_file',{name:'retry.md',revision:1,content:'仅测试文件保存和读取。其他工具未测试。'},'write-2');
   case 6:return call('read_file',{id:fileId},'read-2');
   case 7:return publish(2);
   default:assert.equal(result.published,true);return answer('已交付文件测试结果，其他工具未测试。');
  }
 });
 const sent=await f.api('/messages',{actorId:'me',conversationId:'direct-corn',text:'测试文件保存与读取并交付报告'});sourceId=sent.data.id;
 await f.until(()=>f.stored().messages.some((m:any)=>m.id===`reply-${sourceId}-corn`));
 assert.equal(reviews,2);assert.equal(f.stored().agentWorkspaces.corn.artifacts.length,1);
});

test('incomplete reviewer output is retryable unavailability, not a demand to rewrite correct facts', async t => {
 let step=0,reviews=0,sourceId='',fileId='';
 const publish=()=>call('publish_artifact',{fileId,revision:1,title:'文件报告',summary:'文件已保存',sourceMessageIds:[sourceId],validation:'实际保存的完整文件。'},`publish-${step}`);
 const f=await fixture(t,body=>{
  if(body.tools.some((tool:any)=>tool.function.name==='submit_idea_review')) {
   if(++reviews<=2)return answer('incomplete reviewer protocol');
   return call('submit_idea_review',{verdict:'notify',reason:'本次回执有效',message:'文件测试结果已保存。',sourceUrls:[]});
  }
  const last=body.messages.filter((m:any)=>m.role==='tool').at(-1);
  const result=last?JSON.parse(last.content):undefined;
  switch(++step){
   case 1:return call('write_file',{name:'unavailable.md',revision:0,content:'本轮仅测试文件保存。其他工具未测试。'},'save');
   case 2:fileId=result.id;return publish();
   case 3:assert.equal(result.code,'ARTIFACT_REVIEW_UNAVAILABLE');assert.equal(result.retryable,true);return publish();
   default:assert.equal(result.published,true);return answer('已交付文件。');
  }
 });
 const sent=await f.api('/messages',{actorId:'me',conversationId:'direct-corn',text:'创建一份文件测试报告'});sourceId=sent.data.id;
 await f.until(()=>f.stored().messages.some((m:any)=>m.id===`reply-${sourceId}-corn`));
 assert.equal(reviews,3);assert.equal(f.stored().agentWorkspaces.corn.files[0].revision,1);
});

test('the goal overview includes future schedules once, isolates owners and completion stops the real timer', async t => {
  const f = await fixture(t, () => call('finish_without_reply', { reason: '没有需要提醒的新变化' }));
  const created = await f.api('/agents/corn/schedules', { actorId: 'me', title: '测试库存追踪', prompt: '只在库存改变时提醒', schedule: { kind: 'interval', minutes: 60, timezone: 'Asia/Shanghai' } });
  assert.equal(created.status, 201);
  const schedule = created.data.schedules[0];
  assert.equal(f.stored().agentWork?.items.length ?? 0, 0, 'reading a timer must not manufacture an executable work item');
  const ordinary = await f.api('/agents/corn/work', { actorId: 'me', title: '手搓 GPT', instruction: '先写 attention', requestId: 'learning' });
  assert.equal(ordinary.status, 201);
  const linked = await f.api('/agents/corn/work', { actorId: 'me', title: '第一次库存检查', instruction: '本次检查的记录', scheduleId: schedule.id, requestId: 'stock-step' });
  assert.equal(linked.status, 201);
  const overview = await f.api('/agents/corn/work?actorId=me&overview=true');
  assert.equal(overview.data.items.length, 2, 'a schedule and its execution work share one tracking row');
  const tracking = overview.data.items.find((item: any) => item.schedule);
  assert.equal(tracking.title, schedule.title); assert.equal(tracking.scheduleId, schedule.id);
  assert.equal(tracking.status, 'waiting'); assert.equal(tracking.schedule.nextRunAt, schedule.nextRunAt);
  assert.equal(overview.data.items.find((item: any) => item.id === ordinary.data.work.id).scheduleId, undefined);
  assert.equal((await f.api('/agents/corn/work?actorId=xia&overview=true')).status, 403);
  assert.equal((await f.api(`/agents/corn/schedules/${schedule.id}`, { actorId: 'xia', revision: schedule.revision, action: 'complete' }, 'PATCH')).status, 403);
  const path = `/agents/corn/schedules/${schedule.id}`;
  assert.equal((await f.api(path, { actorId: 'me', revision: schedule.revision + 1, action: 'complete' }, 'PATCH')).status, 409);
  assert.equal((await f.api(path, { actorId: 'me', revision: schedule.revision, action: 'complete', status: 'active' }, 'PATCH')).status, 400);
  const completed = await f.api(path, { actorId: 'me', revision: schedule.revision, action: 'complete' }, 'PATCH');
  assert.equal(completed.status, 200);
  const ended = completed.data.schedules[0];
  assert.equal(ended.status, 'completed'); assert.equal(ended.nextRunAt, null); assert.equal(ended.running, false);
  assert.equal((await f.api('/agents/corn/work?actorId=me&overview=true')).data.items.find((item: any) => item.schedule).status, 'completed');
  assert.equal(f.stored().agentWorkspaces.corn.schedules[0].status, 'completed', 'the checkbox must persist the actual timer stop');
  const reopened = await f.api(path, { actorId: 'me', revision: ended.revision, action: 'reopen' }, 'PATCH');
  assert.equal(reopened.status, 200); assert.equal(reopened.data.schedules[0].status, 'active'); assert(reopened.data.schedules[0].nextRunAt);
  const paused = await f.api(path, { actorId: 'me', revision: reopened.data.schedules[0].revision, status: 'paused' }, 'PATCH');
  assert.equal(paused.status, 200);
  assert.equal((await f.api('/agents/corn/work?actorId=me&overview=true')).data.items.find((item: any) => item.schedule).status, 'paused');
});

test('scheduled tracking retains its source side chat and never falls back to main chat after that request is deleted', async t => {
  const runAt = new Date(Date.now() + 86_400_000).toISOString();
  const f = await fixture(t, body => body.messages.some((message: any) => message.role === 'tool' && message.tool_call_id === 'schedule')
    ? answer('已安排明天的提醒。')
    : call('create_schedule', { title: '旁聊提醒', prompt: '提醒我检查第一课练习', schedule: { kind: 'once', runAt, timezone: 'Asia/Shanghai' } }, 'schedule'));
  const thread = await f.api('/conversations', { actorId: 'me', kind: 'direct', memberIds: ['corn'], name: '第一课', thread: { parentId: 'direct-corn', purpose: 'task', requestId: 'lesson-reminder' } });
  assert.equal(thread.status, 201);
  const sent = await f.api('/messages', { actorId: 'me', conversationId: thread.data.id, text: '明天提醒我检查第一课练习' });
  await f.until(() => !!f.stored().agentWorkspaces?.corn?.schedules.length && !Object.keys(f.stored().pendingAgentReplies).length);
  const overview = await f.api('/agents/corn/work?actorId=me&overview=true');
  assert.equal(overview.data.items.length, 1); assert.equal(overview.data.items[0].conversationId, thread.data.id);
  assert.equal((await f.api('/agents/corn/work?actorId=me&overview=true&conversationId=direct-corn')).data.items.length, 0);
  assert.equal((await f.api(`/agents/corn/work?actorId=me&overview=true&conversationId=${thread.data.id}`)).data.items.length, 1);
  assert.equal((await f.api(`/messages/${sent.data.id}`, { actorId: 'me' }, 'DELETE')).status, 200);
  assert.equal((await f.api('/agents/corn/work?actorId=me&overview=true')).data.items.length, 0);
});

test('question choices persist in the reply and concurrent/retried clicks send exactly once', async t => {
  let requests = 0;
  const f = await fixture(t, body => {
    requests++;
    if (requests === 1) {
      assert(body.tools.some((tool: any) => tool.function.name === 'ask_user_question'));
      return call('ask_user_question', { question: '你想先看哪个方向？', options: ['先看价格', '先看功能'] });
    }
    return answer('收到，我会按这个方向继续。');
  });
  const source = await f.api('/messages', { actorId: 'me', conversationId: 'direct-corn', text: '给我两个可选方向' });
  assert.equal(source.status, 201);
  await f.until(() => f.stored().messages.some((m: any) => m.replyToId === source.data.id && m.replyOptions));
  const question = f.stored().messages.find((m: any) => m.replyToId === source.data.id && m.replyOptions);
  assert.deepEqual(question.replyOptions, { recipientId: 'me', options: ['先看价格', '先看功能'] });
  assert.equal((await f.api('/messages', { actorId: 'me', conversationId: 'direct-corn', text: '篡改内容', replyToId: question.id, choiceIndex: 0 })).status, 400);
  const payload = { actorId: 'me', conversationId: 'direct-corn', text: '先看价格', replyToId: question.id, choiceIndex: 0 };
  const clicks = await Promise.all([f.api('/messages', payload), f.api('/messages', payload)]);
  assert.deepEqual(clicks.map(c => c.status).sort(), [200, 201]);
  assert.equal(clicks[0].data.id, clicks[1].data.id);
  assert.equal((await f.api('/messages', { ...payload, text: '先看功能', choiceIndex: 1 })).status, 409);
  assert.equal(f.stored().messages.filter((m: any) => m.replyToId === question.id && m.senderId === 'me').length, 1);
});

test('group quick replies address only the asking agent and reject another member answering on behalf of the recipient', async t => {
  let requests = 0;
  const f = await fixture(t, () => ++requests === 1 ? call('ask_user_question', { question: '先看哪部分？', options: ['先看目录', '先看索引'] }) : answer('先处理目录。'));
  const source = await f.api('/messages', { actorId: 'me', conversationId: 'weekend', text: '@Corn 请问我一个选择题', agentMentionIds: ['corn'] });
  await f.until(() => f.stored().messages.some((m: any) => m.replyToId === source.data.id && m.replyOptions));
  const question = f.stored().messages.find((m: any) => m.replyToId === source.data.id && m.replyOptions);
  const payload = { actorId: 'me', conversationId: 'weekend', text: '先看目录', replyToId: question.id, choiceIndex: 0 };
  assert.equal((await f.api('/messages', { ...payload, actorId: 'xia' })).status, 400);
  const sent = await f.api('/messages', payload);
  assert.equal(sent.status, 201); assert.deepEqual(sent.data.agentMentionIds, ['corn']);
  await f.until(() => f.stored().messages.some((m: any) => m.id === `reply-${sent.data.id}-corn`));
  assert(!f.stored().messages.some((m: any) => m.id === `reply-${sent.data.id}-milo`));
});

test('discovery saves a grounded private idea without executing it, and acceptance creates one persistent goal', async t => {
  const envKeys = ['MEWA_AGENT_SEARCH_PROVIDER', 'MEWA_BRAVE_SEARCH_API_KEY', 'MEWA_AGENT_WEB_ENABLED'] as const;
  const previous = envKeys.map(key => process.env[key]);
  process.env.MEWA_AGENT_SEARCH_PROVIDER = 'brave'; process.env.MEWA_BRAVE_SEARCH_API_KEY = 'fixture-not-used'; process.env.MEWA_AGENT_WEB_ENABLED = 'true';
  t.after(() => { envKeys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; }); });
  let reviewCalls = 0;
  const f = await fixture(t, body => {
    if (body.tools.some((tool: any) => tool.function.name === 'submit_idea_review')) return call('submit_idea_review', { verdict: 'idea', reason: '建议有依据，但无需打扰', message: '', sourceUrls: [] });
    const event = body.messages.find((m: any) => typeof m.content === 'string' && m.content.startsWith('唤醒事件数据'));
    if (!event) return answer('好的');
    assert.equal(JSON.parse(event.content.slice(event.content.indexOf('{'))).discovery, true);
    const names = body.tools.map((tool: any) => tool.function.name);
    assert(names.includes('web_search')); assert(names.includes('web_fetch'));
    assert(names.includes('write_file')); assert(names.includes('begin_private_work')); assert(names.includes('publish_artifact'));
    for (const name of ['create_work', 'send_email', 'ask_user_question']) assert(!names.includes(name), name);
    reviewCalls++;
    if (reviewCalls === 1) return call('save_idea', { topicKey: 'weekend-plan', title: '把周末安排留一点空白', summary: '你提到想让周末更快乐，可以先选一个最期待的活动。', reason: '对应你上次提到的周末计划。', nextStep: '比较两种周末安排，并给出时间清单。', components: [{ id: 'compare', title: '比较安排', description: '选择两种做法', instruction: '比较两种周末安排' }, { id: 'schedule', title: '整理时间表', description: '留出空白时间', instruction: '整理时间清单' }], evidence: '私聊 c2 的周末计划请求。', category: 'life', sourceMessageIds: ['c2'], assessment: { relevance: 3, value: 2, novelty: 2, confidence: 3, timing: 1 }, notify: true });
    return call('finish_without_reply', { reason: '普通建议留在点子页' });
  });
  await f.server.agentWakes!.tick(true);
  await f.until(() => f.stored().agentWakes.events.some((e: any) => e.discovery && e.status === 'quiet'));
  assert.equal(f.stored().agentWork.items.length, 0);
  const list = await f.api('/agents/corn/ideas?actorId=me');
  assert.equal(list.status, 200); assert.equal(list.data.items.length, 1);
  const idea = list.data.items[0];
  assert.equal(idea.delivery, 'ideas');
  assert.equal((await f.api('/agents/corn/ideas?actorId=xia')).status, 403);
  assert.equal((await f.api(`/agents/corn/ideas/${idea.id}/more-like`, { actorId: 'xia', revision: idea.revision })).status, 403);
  const liked = await f.api(`/agents/corn/ideas/${idea.id}/more-like`, { actorId: 'me', revision: idea.revision });
  assert.equal(liked.status, 200); assert(liked.data.idea.moreLikeAt);
  assert.equal(f.stored().agentWork.items.length, 0);
  assert.equal((await f.api(`/agents/corn/ideas/${idea.id}/accept`, { actorId: 'me', revision: liked.data.idea.revision, componentIds: [] })).status, 400);
  const accepted = await f.api(`/agents/corn/ideas/${idea.id}/accept`, { actorId: 'me', revision: liked.data.idea.revision, componentIds: ['compare'] });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  const retried = await f.api(`/agents/corn/ideas/${idea.id}/accept`, { actorId: 'me', revision: liked.data.idea.revision, componentIds: ['compare'] });
  assert.equal(retried.data.idea.workId, accepted.data.idea.workId);
  assert.equal(f.stored().agentWork.items.length, 1);
  const goal = f.stored().agentWork.items[0];
  assert.equal(goal.instruction, '比较安排\n比较两种周末安排');
  assert.deepEqual(accepted.data.idea.acceptedComponentIds, ['compare']);
  const paused = await f.api(`/agents/corn/work/${goal.id}`, { actorId: 'me', revision: goal.revision, action: 'pause' }, 'PATCH');
  assert.equal(paused.status, 200); assert.equal(paused.data.work.status, 'paused');
  assert.equal((await f.api('/agents/corn/ideas?actorId=me')).data.items.length, 0);
});

test('question protocol rejects duplicate, multiline or unbounded choices', () => {
  assert.equal(parseQuestion({ question: '请选择', options: ['a', 'a'] }), undefined);
  assert.equal(parseQuestion({ question: '请选择', options: ['a', 'b\nc'] }), undefined);
  assert.equal(parseQuestion({ question: '请选择', options: ['a', 'b'], command: 'execute' }), undefined);
  assert.deepEqual(parseQuestion({ question: ' 请选择 ', options: [' a ', ' b '] }), { question: '请选择', options: ['a', 'b'] });
});

test('discovery independently reviews proposals and delivers only reviewed copy, not internal rationale', async t => {
  let calls = 0, reviewCalls = 0;
  const f = await fixture(t, body => {
    if (body.tools.some((tool: any) => tool.function.name === 'submit_idea_review')) {
      reviewCalls++;
      assert.deepEqual(body.tools.map((tool: any) => tool.function.name), ['submit_idea_review']);
      assert.equal(body.tool_choice, 'auto');
      assert(body.messages[0].content.includes('旧新闻'));
      return call('submit_idea_review', { verdict: 'notify', reason: 'Fixture evidence checked', message: '你上次考虑的周末安排，现在有一个值得及时确认的方向。', sourceUrls: [] });
    }
    if (++calls === 1) return call('save_idea', { topicKey: 'review-notify', title: '周末安排', summary: '一个新方向', reason: '内部评估不应发给用户', nextStep: '给主人两个路线', evidence: '主人消息 c2', category: 'life', sourceMessageIds: ['c2'], assessment: { relevance: 3, value: 3, novelty: 3, confidence: 3, timing: 3 }, notify: true, notificationReason: '现在有帮助' });
    return call('finish_without_reply', { reason: '已经保存并复核' });
  });
  await f.server.agentWakes!.tick(true);
  await f.until(() => f.stored().agentWakes.events.some((e: any) => e.discovery && e.status === 'completed'));
  assert.equal(reviewCalls, 1);
  const event=f.stored().agentWakes.events.find((e: any) => e.discovery);
  const delivered=f.stored().messages.find((m: any) => m.id === event.id);
  assert.equal(delivered.text,'你上次考虑的周末安排，现在有一个值得及时确认的方向。');
  assert(!delivered.text.includes('给主人'));
});

test('independent review rejects unsupported high-scoring ideas without sending or displaying them', async t => {
  let calls = 0;
  const f = await fixture(t, body => {
    if (body.tools.some((tool: any) => tool.function.name === 'submit_idea_review')) return call('submit_idea_review', { verdict: 'reject', reason: '旧报道不能证明当前发货日期', message: '', sourceUrls: [] });
    if (++calls === 1) return call('save_idea', { topicKey: 'unverified-delivery', title: '发货时间', summary: '旧报道被写成当前承诺', reason: '生成者自评很高', nextStep: '现在购买', evidence: 'https://example.com/news', category: 'life', sourceMessageIds: ['c2'], assessment: { relevance: 3, value: 3, novelty: 3, confidence: 3, timing: 3 }, notify: true, notificationReason: '购买决策' });
    return call('finish_without_reply', { reason: '当前交付时间证据不足，本轮不通知' });
  });
  await f.server.agentWakes!.tick(true);
  await f.until(() => f.stored().agentWakes.events.some((e: any) => e.discovery && e.status === 'quiet'));
  assert.equal((await f.api('/agents/corn/ideas?actorId=me')).data.items.length, 0);
  assert.equal(f.stored().agentWakes.events.find((e: any) => e.discovery).result.reason, '当前交付时间证据不足，本轮不通知');
});

test('side chats persist independently, retries reuse the same thread, and main direct lookup stays stable', async t => {
  const f = await fixture(t, () => answer('收到，继续这件事。'));
  const input = { actorId: 'me', kind: 'direct', memberIds: ['corn'], name: '转岗研究', thread: { parentId: 'direct-corn', purpose: 'task', requestId: 'thread-1' } };
  const [one, retry] = await Promise.all([f.api('/conversations', input), f.api('/conversations', input)]);
  assert.deepEqual([one.status, retry.status].sort(), [200, 201]);
  assert.equal(one.data.id, retry.data.id);
  assert.notEqual(one.data.id, 'direct-corn');
  assert.equal((await f.api('/conversations', { ...input, name: '不同任务' })).status, 409);
  const second = await f.api('/conversations', { ...input, thread: { ...input.thread, requestId: 'thread-2' } });
  assert.notEqual(second.data.id, one.data.id);
  assert.equal((await f.api('/conversations', { actorId: 'me', kind: 'direct', memberIds: ['corn'] })).data.id, 'direct-corn');
  assert.equal((await f.api(`/conversations/${one.data.id}`, { actorId: 'me', name: '我的旁聊' }, 'PATCH')).status, 200);
  assert.equal((await f.api(`/conversations/${one.data.id}`, { actorId: 'xia', name: '别人的' }, 'PATCH')).status, 403);
  const childInput = { ...input, thread: { ...input.thread, parentId: one.data.id, requestId: 'nested' } };
  assert.equal((await f.api('/conversations', childInput)).status, 403);
  assert.equal((await f.api('/conversations', { ...input, memberIds: ['xia'] })).status, 403);
  const foreign = await f.api('/conversations', { actorId: 'me', kind: 'direct', memberIds: ['milo'] });
  assert.equal((await f.api('/conversations', { actorId: 'me', kind: 'direct', memberIds: ['milo'], thread: { parentId: foreign.data.id, purpose: 'task', requestId: 'foreign' } })).status, 403);
  assert(!(await f.api('/bootstrap?actorId=xia')).data.conversations.some((c: any) => c.id === one.data.id));
  await f.server.close();
  const restored = createMewaServer({ auth: false, dataFile: f.dataFile, managedBackground: true });
  t.after(() => restored.close());
  const saved = restored.snapshot('me').conversations.find(c => c.id === one.data.id)!;
  assert.equal(saved.name, '我的旁聊');
  assert.equal(saved.thread!.parentId, 'direct-corn');
  assert(!restored.snapshot('xia').conversations.some(c => c.id === one.data.id));
});

test('a goal category opens a side chat, and its first concrete answer persists a goal before the model replies', async t => {
  let questions = 0, sawSavedGoal = false;
  const f = await fixture(t, body => {
    const system = body.messages[0].content as string;
    const hasGoal = system.includes('服务器已经根据真实主人消息保存了本旁聊的目标');
    if (!hasGoal) { questions++; return call('ask_user_question', { question: '你想达成什么具体结果？', options: ['大模型算法工程师', '提升团队协作能力'] }); }
    sawSavedGoal = true;
    assert.match(system, /已经问过目标澄清/);
    assert.equal(f.stored().agentWork.items.length, 1);
    if (!body.messages.some((m: any) => m.role === 'tool' && m.content.includes('reused'))) return call('create_work', { title: '重复的目标', instruction: '不应重复创建' });
    return answer('目标已保存。先按可调整的学习投入安排，今天先写出一个最小训练循环，跑通前向、loss、反向和参数更新。');
  });
  const originalCount = f.stored().messages.filter((m: any) => m.conversationId === 'direct-corn').length;
  const input = { actorId: 'me', conversationId: 'direct-corn', text: '我想设定一个职业目标', requestId: 'career-goal' };
  const start = await f.api('/messages', input);
  assert.equal(start.status, 201);
  const threadId = start.data.conversationId;
  assert.notEqual(threadId, 'direct-corn');
  assert.equal((await f.api('/messages', input)).data.id, start.data.id);
  assert.equal(f.stored().agentWork?.items.length ?? 0, 0, 'a category is not a meaningful goal');
  await f.until(() => f.stored().messages.some((m: any) => m.conversationId === threadId && m.replyOptions));
  const question = f.stored().messages.find((m: any) => m.conversationId === threadId && m.replyOptions);
  const concrete = await f.api('/messages', { actorId: 'me', conversationId: threadId, text: '大模型算法工程师', replyToId: question.id, choiceIndex: 0 });
  assert.equal(concrete.status, 201);
  const work = f.stored().agentWork.items[0];
  assert.equal(work.title, '大模型算法工程师');
  assert.equal(work.sourceMessageId, concrete.data.id);
  assert.equal(work.conversationId, threadId);
  assert.equal(work.status, 'active');
  assert.equal(f.stored().conversations.find((c: any) => c.id === threadId).thread.workId, work.id);
  await f.until(() => f.stored().messages.some((m: any) => m.id === `reply-${concrete.data.id}-corn`));
  assert.equal(questions, 1); assert(sawSavedGoal);
  assert.equal(f.stored().agentWork.items.length, 1, 'model retries cannot create another primary goal');
  assert.equal(f.stored().messages.filter((m: any) => m.conversationId === 'direct-corn').length, originalCount);
  const overview = await f.api('/agents/corn/work?actorId=me&overview=true');
  assert(overview.data.items.some((w: any) => w.id === work.id));
});

test('task routing keeps groups and casual chats in place, and parent reference context is narrowly scoped', async t => {
  let sawReference = false;
  const f = await fixture(t, body => {
    const reference = body.messages.find((m: any) => typeof m.content === 'string' && m.content.startsWith('旁聊引用的主要聊天资料'));
    if (reference) { sawReference = true; assert(reference.content.includes('c2')); assert(!reference.content.includes('c1')); }
    return answer('已给出第一步。');
  });
  const casual = await f.api('/messages', { actorId: 'me', conversationId: 'direct-corn', text: '今天好累' });
  assert.equal(casual.data.conversationId, 'direct-corn');
  const group = await f.api('/messages', { actorId: 'me', conversationId: 'weekend', text: '我想设定一个职业目标' });
  assert.equal(group.data.conversationId, 'weekend');
  const task = await f.api('/messages', { actorId: 'me', conversationId: 'direct-corn', text: '帮我研究 Reachy Mini 的软件生态', requestId: 'study' });
  assert.notEqual(task.data.conversationId, 'direct-corn');
  assert.equal(f.stored().conversations.find((c: any) => c.id === task.data.conversationId).thread.purpose, 'task');
  const ref = await f.api('/conversations', { actorId: 'me', kind: 'direct', memberIds: ['corn'], thread: { parentId: 'direct-corn', purpose: 'task', sourceMessageId: 'c2', requestId: 'quoted-source' } });
  assert.equal(ref.status, 201);
  assert.equal((await f.api('/conversations', { actorId: 'me', kind: 'direct', memberIds: ['corn'], thread: { parentId: 'direct-corn', purpose: 'task', sourceMessageId: 'w1', requestId: 'wrong-chat' } })).status, 400);
  const source = await f.api('/messages', { actorId: 'me', conversationId: ref.data.id, text: '接着完成这件事' });
  await f.until(() => f.stored().messages.some((m: any) => m.id === `reply-${source.data.id}-corn`));
  assert(sawReference);
  assert.equal((await f.api('/messages', { actorId: 'xia', conversationId: ref.data.id, text: '不该看见' })).status, 403);
});

test('a side chat can retrieve prior owner background only from its own main chat', async t => {
  let phase = 0, backgroundId = '';
  const f = await fixture(t, body => {
    if (!body.tools.some((tool: any) => tool.function.name === 'search_main_chat')) return answer('记下了。');
    if (phase++ === 0) return call('search_main_chat', { query: '全栈研发' });
    if (phase === 2) {
      assert(body.messages.some((m: any) => m.role === 'tool' && m.content.includes(backgroundId)));
      return call('read_main_chat_message', { messageId: backgroundId }, 'read-known-background');
    }
    if (phase === 3) {
      assert(body.messages.some((m: any) => m.role === 'tool' && m.content.includes('我是全栈研发，还没碰过 PyTorch')));
      return call('read_main_chat_message', { messageId: 'w1' }, 'read-unrelated-chat');
    }
    assert(body.messages.some((m: any) => m.role === 'tool' && m.content.includes('CONTEXT_MESSAGE_NOT_FOUND')));
    return answer('沿用你在主聊天中说过的全栈研发背景，先从最小训练循环开始。');
  });
  const background = await f.api('/messages', { actorId: 'me', conversationId: 'direct-corn', text: '我是全栈研发，还没碰过 PyTorch' });
  backgroundId = background.data.id;
  await f.until(() => f.stored().messages.some((m: any) => m.id === `reply-${backgroundId}-corn`));
  const child = await f.api('/conversations', { actorId: 'me', kind: 'direct', memberIds: ['corn'], name: '学模型', thread: { parentId: 'direct-corn', purpose: 'goal', requestId: 'background-goal' } });
  const source = await f.api('/messages', { actorId: 'me', conversationId: child.data.id, text: '想从零写一个小 GPT' });
  await f.until(() => f.stored().messages.some((m: any) => m.id === `reply-${source.data.id}-corn`));
  assert.equal(phase, 4);
  assert.equal(f.stored().agentWork.items.length, 1);
});

test('blank side chats are reused across different requests, but named and used conversations are independent', async t => {
  const f = await fixture(t, () => call('finish_without_reply', { reason: 'fixture' }));
  const create = (requestId: string, name?: string) => f.api('/conversations', { actorId: 'me', kind: 'direct', memberIds: ['corn'], name,
    thread: { parentId: 'direct-corn', purpose: 'task', requestId } });
  const created = await Promise.all([create('blank-one'), create('blank-two'), create('blank-three')]);
  assert.equal(new Set(created.map(result => result.data.id)).size, 1);
  assert.deepEqual(created.map(result => result.status).sort(), [200, 200, 201]);
  const blank = created[0].data;
  assert.notEqual((await create('named', '研究计划')).data.id, blank.id);
  const sent = await f.api('/messages', { actorId: 'me', conversationId: blank.id, text: '第一条消息', requestId: 'blank-message' });
  assert.equal(sent.status, 201);
  const next = await create('next');
  assert.equal(next.status, 201); assert.notEqual(next.data.id, blank.id);
  assert.equal((await create('again')).data.id, next.data.id);
  await f.api(`/messages/${sent.data.id}`, { actorId: 'me' }, 'DELETE');
  assert.equal((await create('after-message-delete')).data.id, next.data.id);
});

test('a side goal has no autonomous wakes and an owner stop is durably acknowledged without a model', async t => {
  const f = await fixture(t, () => answer('收到'));
  const opened = await f.api('/messages', { actorId: 'me', conversationId: 'direct-corn', text: '我想设定一个金融目标' });
  const chat = opened.data.conversationId;
  assert.notEqual(chat, 'direct-corn');
  const sent = await f.api('/messages', { actorId: 'me', conversationId: chat, text: '模拟验证双边策略' });
  await f.until(() => f.stored().messages.some((m: any) => m.replyToId === sent.data.id));
  await f.server.agentWakes!.tick();
  assert.equal(f.stored().agentWakes.events.some((e: any) => e.conversationId === chat), false);
  const review = await f.api('/agents/corn/proactivity/review', {actorId: 'me', conversationId: chat, requestId: 'side-review'});
  assert.equal(review.status, 409);
  const request = { actorId: 'me', conversationId: chat, text: '别再跟进了', requestId: 'stop-side' };
  const stop = await f.api('/messages', request);
  assert.equal(stop.status, 201);
  await f.api('/messages', request);
  const state = f.stored();
  const work = state.agentWork.items.find((item: any) => item.conversationId === chat);
  assert.equal(work.status, 'paused');
  assert.equal(work.nextReviewAt, undefined);
  assert.equal(state.messages.filter((m: any) => m.replyToId === stop.data.id).length, 1);
  assert.equal(state.conversations.find((c: any) => c.id === 'direct-corn').followupsPaused, undefined);
});
