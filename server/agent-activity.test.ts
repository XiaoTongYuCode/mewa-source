import test from 'node:test';
import assert from 'node:assert/strict';
import { meaningfulActivities } from './agent-activity.js';
import { createSeed } from './seed.js';
import type { AgentActivityRecord, AgentWorkspace } from '../src/agent-details-types.js';

function fixture() {
 const db=createSeed(), agent=db.principals.find(p=>p.id==='corn')!;
 const source=db.messages.find(m=>m.id==='c2')!;
 const runId=`reply-${source.id}-${agent.id}`;
 const at='2026-10-30T05:48:00Z';
 const record=(id:string,toolName?:string,status:AgentActivityRecord['status']='completed'):AgentActivityRecord=>({id,agentId:agent.id,kind:toolName?'tool':'run',title:'内部步骤',summary:'内部状态',status,runId,conversationId:source.conversationId,toolName,createdAt:at,updatedAt:at});
 const workspace={agentId:agent.id,activities:[record(runId)],artifacts:[]} as unknown as AgentWorkspace;
 db.messages.push({...source,id:runId,senderId:agent.id,text:'已整理实测结果，文件交付暂未完成。',replyToId:source.id});
 return {db,agent,source,runId,workspace,record};
}
test('many internal calls and retries become one meaningful task outcome, not hundreds of rows',()=>{
 const f=fixture();
 for(let i=0;i<100;i++)f.workspace.activities.push(f.record(`read-${i}`,'read_file'));
 f.workspace.activities.push(f.record('write','write_file'),f.record('reject','publish_artifact','failed'));
 const events=meaningfulActivities(f.db,f.agent,f.workspace);
 assert.equal(events.length,1);assert.equal(events[0].status,'failed');assert.equal(events[0].title,f.source.text);
 assert.match(events[0].summary,/文件交付暂未完成/);assert.equal(f.workspace.activities.length,103);
 f.workspace.activities.push(f.record('publish','publish_artifact'));
 f.workspace.artifacts!.push({id:'artifact',title:'工具报告',summary:'实测与未测项目',runId:f.runId,conversationId:f.source.conversationId} as any);
 assert.equal(meaningfulActivities(f.db,f.agent,f.workspace)[0].status,'queued','passing review is not yet delivery');
 f.db.messages.find(m=>m.id===f.runId)!.artifacts=[{id:'artifact'} as any];
 const recovered=meaningfulActivities(f.db,f.agent,f.workspace);
 assert.equal(recovered.length,1);assert.equal(recovered[0].status,'completed');assert.match(recovered[0].summary,/已交付/);
});
test('housekeeping and ordinary conversation stay quiet; real failures and owner changes stay visible',()=>{
 const f=fixture();f.workspace.activities.push(f.record('catalog','discover_tools'),f.record('read','read_file'));
 assert.deepEqual(meaningfulActivities(f.db,f.agent,f.workspace),[]);
 f.workspace.activities[0].status='failed';
 assert.equal(meaningfulActivities(f.db,f.agent,f.workspace)[0].status,'failed');
 f.source.deletedAt='2026-10-30T06:00:00Z';
 assert.deepEqual(meaningfulActivities(f.db,f.agent,f.workspace),[]);
 f.workspace.activities.push({...f.record('memory'),runId:undefined,kind:'memory',title:'修改记忆',summary:'已保存你的偏好。'});
 assert.equal(meaningfulActivities(f.db,f.agent,f.workspace)[0].title,'修改记忆');
});
test('silent background reads do not masquerade as completed work',()=>{
 const f=fixture();f.workspace.activities=[f.record('search','web_search')];
 f.workspace.activities[0].runId='heartbeat-without-result';
 assert.deepEqual(meaningfulActivities(f.db,f.agent,f.workspace),[]);
});
