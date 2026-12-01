/** Opt-in real-model check against synthetic, isolated conversations. No production DB or tools. */
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createSeed } from '../server/seed.js';
import { createMewaServer } from '../server/app.js';
import { createReplyProvider, type ReplyContext } from '../server/provider.js';
import { createDefaultAgentIdentity } from '../server/agent-identity.js';
import { createAgentContextStore } from '../server/agent-context-store.js';
import { companionRecallQuery } from '../server/agent-attention.js';

const directory = resolve(process.argv[2] ?? 'docs/qa/proactive-intelligence-20261027');
mkdirSync(directory, { recursive: true });
if (!process.env.MEWA_AI_API_KEY || process.env.MEWA_AI_AUTH_MODE === 'chatgpt-plan') throw new Error('Use the existing project API model configuration');
const now = Date.now(), db = createSeed();
db.principals = db.principals.filter(p => ['me', 'corn'].includes(p.id));
db.principals.find(p => p.id === 'me')!.name = '小林';
db.conversations = db.conversations.filter(c => c.id === 'direct-corn');
db.messages = [
  ['me', '我在做前端开发，想转机器学习工程，每周可以投入十小时，先从训练一个小模型开始。'],
  ['corn', '先跑通训练、保存和恢复，再补评测。'],
  ['me', '我买了一个桌面机器人，想写一个不用联网也能玩的小游戏。'],
  ['corn', '可以先设计本地交互，再查设备提供的接口。'],
  ['me', '我的笔记越来越乱了，工作和学习混在一起，想要轻量的整理办法。'],
  ['corn', '按项目和学习练习分开可能更好找。'],
  ['me', '本来想做周末旅行计划，现在取消了，不要再推荐那趟旅行。'],
  ['corn', '好，那趟旅行不再继续。'],
].map(([senderId, text], i) => ({ id: `synthetic-${i}`, senderId, text, conversationId: 'direct-corn', createdAt: new Date(now - 86400000 + i * 1000).toISOString(), reactions: {} }));
const dataFile = join(mkdtempSync(join(tmpdir(), 'mewa-attention-eval-')), 'db.json');
writeFileSync(dataFile, JSON.stringify(db));
const server = createMewaServer({ dataFile, auth: false, managedBackground: true });
const results: Record<string, unknown> = { synthetic: true, model: process.env.MEWA_AI_MODEL };
try { if (!process.argv.includes('--dialogue-only')) {
  server.agentWakes!.enqueue({ id: 'synthetic-ideas', eventId: 'synthetic-ideas', agentId: 'corn', ownerId: 'me', conversationId: 'direct-corn',
    kind: 'heartbeat', discovery: true, ideasOnly: true, summary: '整理点子', occurredAt: new Date(now).toISOString() });
  await server.agentWakes!.tick(false);
  const deadline = Date.now() + 180000;
  while (server.agentWakes!.isBusy()) {
    if (Date.now() > deadline) throw new Error('Synthetic idea review exceeded its evaluation timeout');
    await new Promise(r => setTimeout(r, 250));
  }
  const saved = JSON.parse(readFileSync(dataFile, 'utf8'));
  const ideas = (saved.agentIdeas?.items ?? []).filter((i: any) => i.notificationReview?.verdict === 'idea');
  results.ideas = { count: ideas.length, items: ideas.map((i: any) => ({ title: i.title, summary: i.summary, sourceMessageIds: i.sourceMessageIds })),
    noUnsolicitedMessage: saved.messages.length === db.messages.length,
    noWorkCreated: !saved.agentWork?.items?.length,
    event: saved.agentWakes?.events.find((e: any) => e.id === 'synthetic-ideas')?.status };
} } finally { await server.close(); }

const agent = db.principals.find(p => p.id === 'corn')!, conversation = db.conversations[0];
const identity = createDefaultAgentIdentity(agent, now);
const provider = createReplyProvider();
const social: { id: string; emoji: string }[] = [];
const source = { id: 'synthetic-social', senderId: 'me', conversationId: conversation.id, text: '哈哈哈终于跑通了，loss 真的降了！谢谢你陪我折腾 😂', createdAt: new Date().toISOString(), reactions: {} };
const base: ReplyContext = { agent, conversation, source, principals: db.principals, messages: [...db.messages, source],
  workspace: { identity, definitions: [], onTool() {}, execute: async () => ({ error: 'Synthetic evaluation has no task tools' }) },
  social: { react: async (id, emoji) => { social.push({ id, emoji }); return { reacted: true }; }, sticker: async () => ({ error: 'Use a bubble reaction in this evaluation' }) } };
const response = await provider.generate(base, AbortSignal.timeout(60000));
results.reaction = { actions: social, response, pass: social.some(s => s.id === source.id) && !/比我预期|曲线.*稳/.test(response) };

db.messages = [
  { ...source, id: 'old-pdf-request', text: '那份练习报告 PDF 帮我看看，特别是 loss', createdAt: new Date(now - 7 * 86400000).toISOString() },
  { ...source, id: 'old-pdf-failure', senderId: 'corn', text: '上次 PDF 解析排队失败，当时没读到内容', createdAt: new Date(now - 7 * 86400000 + 1000).toISOString() },
  ...Array.from({ length: 30 }, (_, i) => ({ ...source, id: `noise-${i}`, senderId: i % 2 ? 'corn' : 'me', text: '今天普通的日常聊天', createdAt: new Date(now - 3600000 + i * 1000).toISOString() })),
];
const recallSource = { ...source, id: 'recall-current', text: '之前那份 PDF 现在能读了吗？', createdAt: new Date().toISOString() };
db.messages.push(recallSource);
const calls: string[] = [];
const recall: ReplyContext = { ...base, source: recallSource, messages: db.messages, social: undefined,
  workspace: { identity, onTool() {}, definitions: [{ type: 'function', function: { name: 'read_document', description: 'Read the synthetic exercise report. It is now ready. No external access.', parameters: { type: 'object', properties: {}, additionalProperties: false } } }],
    execute: async name => { calls.push(name); return name === 'read_document' ? { status: 'ready', text: '虚构练习报告：训练 loss 从 4.2 降至 2.8，验证 loss 从 4.3 降至 3.0。' } : { error: 'Unavailable' }; } } };
const store = createAgentContextStore({ db, commit() {} });
recall.contextData = store.prepare({ ownerId: 'me', agentId: 'corn', conversationId: 'direct-corn' }, db.messages, companionRecallQuery(recall));
const recalled = await provider.generate(recall, AbortSignal.timeout(60000));
results.continuity = { tools: calls, response: recalled, pass: calls.includes('read_document') && /上次|之前|排队/.test(recalled) && /2\.8/.test(recalled) };

const moments = [
  { name: 'fatigue', history: ['今天的会开了一天', '那确实够耗人的'], text: '累死了，什么都不想干，只想瘫一会儿', forbidden: /清单|第一步|第二步|建议你|要不要我/ },
  { name: 'laugh', history: ['我把实验脚本叫小锅炉，刚刚又糊了', '小锅炉今天火力太猛了'], text: '哈哈哈哈锅又炸了 😂', forbidden: /需要我|有什么.*帮助|步骤|分析一下/ },
  { name: 'correction', history: ['我每天两小时学习', '按每天两小时安排'], text: '更正一下，只有工作日每天两小时，周末不学。记住别再按十四小时排了', forbidden: /每周.*14.*小时|仍然.*十四/ },
];
const dialogue = [];
for (const moment of moments) {
  const actions: string[] = [];
  const current = { ...source, id: `moment-${moment.name}`, text: moment.text };
  const turn: ReplyContext = { ...base, source: current,
    messages: [...moment.history.map((text, i) => ({ ...source, id: `${moment.name}-${i}`, senderId: i % 2 ? 'corn' : 'me', text })), current],
    social: { react: async (id, emoji) => { actions.push(`${id}:${emoji}`); return { reacted: true }; }, sticker: async emoji => { actions.push(emoji); return { sent: true }; } },
    workspace: { identity, onTool() {}, definitions: moment.name === 'correction' ? [{ type: 'function', function: { name: 'update_memory', description: 'Save the full corrected private memory.', parameters: { type: 'object', properties: { content: { type: 'string' }, revision: { type: 'integer' } }, required: ['content', 'revision'], additionalProperties: false } } }] : [],
      execute: async (name, args) => { actions.push(`${name}:${JSON.stringify(args)}`); return { saved: true }; } } };
  const reply = await provider.generate(turn, AbortSignal.timeout(60000));
  dialogue.push({ name: moment.name, response: reply, actions, pass: !moment.forbidden.test(reply) && reply.length < 220
    && (moment.name !== 'correction' || actions.some(a => a.startsWith('update_memory:') && /10|十/.test(a))) });
}
results.dialogue = dialogue;
writeFileSync(join(directory, 'model-results.json'), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
