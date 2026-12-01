import test from 'node:test';import assert from 'node:assert/strict';
import { isUnexecutedTaskAcknowledgement as pending } from './task-acknowledgement.js';
test('empty task openers are repaired without forcing tools on answers, questions or real blockers',()=>{
 assert(pending('请读取记忆并保存偏好','好，我按顺序来，先读取记忆，再保存偏好'));
 assert(pending('Please check the page','I’ll open the page and check it'));
 for(const reply of ['已保存偏好，之后报告会先给结论','需要你先连接邮箱才能读取','我无法读取这个附件','你希望保存在哪里？','结果是 5050']) assert(!pending('请检查',reply),reply);
 assert(!pending('你好','我会读一点书'));
});

test('completion reporting follows explicit owner wording and respects quiet requests', async()=>{
 const {requestsCompletionReply}=await import('./task-acknowledgement.js');
 assert(requestsCompletionReply('真实完成后把结果送回'));
 assert(requestsCompletionReply('不要联网。完成后告诉我结果'));
 assert(!requestsCompletionReply('安静执行，不要报告结果'));
 assert(!requestsCompletionReply('只需要保存文件，不用回复'));
});
