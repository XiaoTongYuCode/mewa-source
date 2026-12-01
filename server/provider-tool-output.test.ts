import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createReplyProvider, type ReplyContext } from './provider.js';
import { createSeed } from './seed.js';

for (const recover of [true, false]) test(`DSML text is never executed or published; bounded repair ${recover ? 'recovers' : 'fails closed'}`, async t => {
  const seed = createSeed(), agent = seed.principals.find(p => p.id === 'corn')!, conversation = seed.conversations.find(c => c.id === 'direct-corn')!;
  const source = { id: 'request', senderId: 'me', conversationId: conversation.id, text: '读取当前工作', createdAt: new Date().toISOString(), reactions: {} };
  let calls = 0, executions = 0;
  const gateway = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw); calls++;
    if (calls === 2) assert.match(request.messages.at(-1).content, /未执行、未交付/);
    let message: unknown = { content: '<｜｜DSML｜｜ calls> <｜｜DSML｜｜ invoke name="get_work"> </｜｜DSML｜｜ invoke> </｜｜DSML｜｜ calls>' }, finish_reason = 'stop';
    if (recover && calls === 2) { message = { content: null, tool_calls: [{ id: 'work', type: 'function', function: { name: 'get_work', arguments: '{}' } }] }; finish_reason = 'tool_calls'; }
    if (recover && calls === 3) { assert.equal(JSON.parse(request.messages.at(-1).content).status, 'completed'); message = { content: '工作已完成。' }; }
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ finish_reason, message }] }));
  });
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const address = gateway.address(); assert(address && typeof address !== 'string');
  const provider = createReplyProvider({ baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'fixture', model: 'fixture' });
  const ctx: ReplyContext = { agent, conversation, source, messages: [source], principals: seed.principals, workspace: {
    identity: { mainPrompt: '', soul: '', memory: '', revision: 1, updatedAt: source.createdAt, memoryUpdatedAt: null },
    definitions: [{ type: 'function', function: { name: 'get_work', description: 'Read current work', parameters: { type: 'object', properties: {} } } }], onTool() {},
    execute: async () => { executions++; return { status: 'completed' }; },
  } };
  if (recover) { assert.equal(await provider.generate(ctx), '工作已完成。'); assert.equal(calls, 3); assert.equal(executions, 1); }
  else { await assert.rejects(provider.generate(ctx), /这次回复没能完成/); assert.equal(calls, 2); assert.equal(executions, 0); }
});
