import assert from 'node:assert/strict';
import test from 'node:test';
import { listPage, ideaCard, goalListPage } from './list-contracts.js';
import type { AgentIdea, GoalItem } from '../src/initiative-types.js';
const items=Array.from({length:55},(_,i)=>({id:`id-${String(i).padStart(3,'0')}`,revision:1,updatedAt:'2026-10-28T00:00:00Z'}));
test('bounded list cursors have stable tie order, are scope-bound, and reject a changed list',()=>{
 const first=listPage(items,'alice:chat',1,{},item=>item);assert.equal(first.items.length,20);assert.equal(first.items[0].id,'id-054');
 const second=listPage(items,'alice:chat',2,{cursor:first.nextCursor},item=>item);assert.equal(second.items[0].id,'id-034');assert.equal(second.contentVersion,first.contentVersion);
 assert.throws(()=>listPage(items,'bob:chat',2,{cursor:first.nextCursor},item=>item),{code:'PAGE_CURSOR_INVALID'});
 assert.throws(()=>listPage([{...items[0],revision:2},...items.slice(1)],'alice:chat',2,{cursor:first.nextCursor},item=>item),{code:'PAGE_STALE'});
 assert.throws(()=>listPage(items,'alice:chat',1,{limit:100},item=>item),{code:'PAGE_CURSOR_INVALID'});
});
test('cards omit heavy details and goals use separate active/history cursor scopes',()=>{
 const card=ideaCard({...items[0],title:'t'.repeat(1000),summary:'s'.repeat(10000),nextStep:'heavy',evidence:'private',sourceMessageIds:['old']} as AgentIdea);
 assert.equal(card.title.length,160);assert.equal(card.summary.length,600);assert(!('nextStep'in card));assert(!('sourceMessageIds'in card));
 const goals=items.map((item,i)=>({...item,agentId:'agent',conversationId:'chat',title:'Goal',instruction:'instruction'.repeat(1000),status:i<40?'active':'completed',taskHistory:[{taskId:'task',step:1,status:'completed',result:'large'.repeat(1000)}]}) as GoalItem);
 const active=goalListPage(goals,'scope',1);assert.equal(active.items.length,20);assert.equal(active.items[0].summary.length,600);assert(!('taskHistory'in active.items[0]));
 assert.throws(()=>goalListPage(goals,'scope',1,{cursor:active.nextCursor,history:true}),{code:'PAGE_CURSOR_INVALID'});
 const done=goalListPage(goals,'scope',1,{history:true});assert.equal(done.items.length,15);assert.equal(done.nextCursor,null);
});
