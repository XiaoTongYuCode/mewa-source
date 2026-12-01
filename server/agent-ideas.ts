import { cloneStateValue } from "./clone-state-value.js";
import type { IdeaReview } from './idea-review.js';
import { randomUUID } from 'node:crypto';
import type { AgentIdea, IdeaCategory } from '../src/initiative-types.js';
import { ideaComponents } from '../src/initiative-types.js';
import type { AgentToolDefinition } from './agent-tool-types.js';
import { HttpError } from './http-error.js';

export interface AgentIdeasState { items: AgentIdea[] }
export interface IdeaScope { ownerId: string; agentId: string; conversationId: string }
const DAY = 86_400_000;
const fields = ['relevance', 'value', 'novelty', 'confidence', 'timing'] as const;
const categories: IdeaCategory[] = ['work', 'life', 'learning', 'relationships', 'other'];
const str = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength });
export const IDEA_TOOLS: AgentToolDefinition[] = [
  { type: 'function', function: { name: 'list_ideas', description: '读取当前私聊已有点子，包括已忽略和已采纳的主题。避免重复推荐或把点子当成已获授权的目标。', parameters: { type: 'object', properties: {}, additionalProperties: false } } },
  { type: 'function', function: { name: 'save_idea', description: '保存有依据、与主人相关且可行动的建议。仅保存供选择，不执行建议、不创建目标。先检查已有点子；topicKey 应稳定表达同一问题。打分 0 无、1 弱、2 明确、3 强。仅直接相关、重大价值、可信且现在值得知道的新发现可请求聊天通知；普通建议留在点子页。', parameters: { type: 'object', additionalProperties: false,
    properties: { topicKey: str(120), title: str(160), summary: str(1200), reason: str(800), nextStep: str(2000), evidence: str(1500), category: { type: 'string', enum: categories },
      sourceMessageIds: { type: 'array', items: str(200), minItems: 1, maxItems: 5 },
      assessment: { type: 'object', additionalProperties: false, properties: Object.fromEntries(fields.map(key => [key, { type: 'integer', minimum: 0, maximum: 3 }])), required: [...fields] },
      components: { type: 'array', minItems: 1, maxItems: 6, description: '可由用户分别勾选的工作内容。每项 instruction 必须独立完整；不能暗中依赖未勾选项目。不要为了凑数拆分。', items: { type: 'object', additionalProperties: false, properties: { id: str(80), title: str(120), description: str(400), instruction: str(2000) }, required: ['id', 'title', 'description', 'instruction'] } },
      howItWorks: str(2000), notify: { type: 'boolean' }, notificationReason: str(500), expiresAt: { type: 'string', description: '建议失效时间，ISO 8601。默认 7 天，最多 30 天；有真实截止日期时不能晚于截止日期。' } },
    required: ['topicKey', 'title', 'summary', 'reason', 'nextStep', 'evidence', 'category', 'sourceMessageIds', 'assessment'] } } },
];
const fail = (message: string, code = 'IDEA_INVALID_INPUT', status = 400): never => { throw new HttpError(status, message, code); };
const text = (value: unknown, limit: number): string => typeof value === 'string' && value.trim() && value.length <= limit ? value.trim() : fail('点子内容不完整或过长');
const same = (idea: AgentIdea, scope: IdeaScope) => idea.ownerId === scope.ownerId && idea.agentId === scope.agentId && idea.conversationId === scope.conversationId;
export function createAgentIdeasService(options: { state(): AgentIdeasState; commit(): void; validSource(id: string, scope: IdeaScope): boolean; now?: () => number }) {
  const now = options.now ?? Date.now;
  const stamp = () => new Date(now()).toISOString();
  function persist(change: () => void) {
    const old = cloneStateValue(options.state());
    try { change(); options.commit(); } catch (error) { options.state().items = old.items; throw error; }
  }
  function get(id: string, scope: IdeaScope) {
    return options.state().items.find(i => i.id === id && same(i, scope)) ?? fail('点子不存在', 'IDEA_NOT_FOUND', 404);
  }
  function eligible(idea: AgentIdea) {
    return !['reject', 'pending'].includes(idea.notificationReview?.verdict ?? '') && idea.status === 'suggested' && Date.parse(idea.expiresAt) > now() && idea.sourceMessageIds.every(id => options.validSource(id, idea));
  }
  return {
    list(scope: IdeaScope, history = false, limit = 100) { return cloneStateValue(options.state().items.filter(i => same(i, scope) && (history || eligible(i))).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit)); },
    detail(id: string, scope: IdeaScope) { return cloneStateValue(get(id, scope)); },
    get(id: string, scope: IdeaScope) { return cloneStateValue(get(id, scope)); },
    save(input: unknown, scope: IdeaScope, runId: string, allowNotification: boolean) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('点子参数无效');
      const a = input as Record<string, unknown>;
      const allowed = ['topicKey', 'title', 'summary', 'reason', 'nextStep', 'evidence', 'category', 'sourceMessageIds', 'assessment', 'notify', 'notificationReason', 'expiresAt', 'components', 'howItWorks'];
      if (Object.keys(a).some(k => !allowed.includes(k))) return fail('点子参数无效');
      const topicKey = text(a.topicKey, 120).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
      if (!categories.includes(a.category as IdeaCategory) || !Array.isArray(a.sourceMessageIds) || !a.sourceMessageIds.length || a.sourceMessageIds.length > 5 || a.sourceMessageIds.some(id => typeof id !== 'string' || !options.validSource(id, scope))) return fail('点子必须关联当前私聊中真实存在的主人消息');
      const scores = a.assessment as AgentIdea['assessment'];
      if (!scores || Object.keys(scores).length !== fields.length || fields.some(k => !Number.isInteger(scores[k]) || scores[k] < 0 || scores[k] > 3)) return fail('点子评估不完整');
      if (a.notify !== undefined && typeof a.notify !== 'boolean') return fail('通知参数无效');
      // Evidence and usefulness are required even when a suggestion stays quiet.
      if (scores.relevance < 2 || scores.value < 2 || scores.confidence < 2 || scores.novelty < 1) return { saved: false, reason: '依据或帮助不足，不展示这条建议' };
      const expires = a.expiresAt === undefined ? now() + 7 * DAY : typeof a.expiresAt === 'string' ? Date.parse(a.expiresAt) : NaN;
      if (!Number.isFinite(expires) || expires <= now() || expires > now() + 30 * DAY) return fail('点子失效时间应在未来 30 天内');
      const notificationReason = a.notificationReason === undefined ? undefined : text(a.notificationReason, 500);
      const notify = allowNotification && a.notify === true && !!notificationReason && scores.relevance === 3 && scores.value === 3 && scores.confidence === 3 && scores.novelty >= 2 && scores.timing >= 2;
      const title = text(a.title, 160), summary = text(a.summary, 1200), reason = text(a.reason, 800), nextStep = text(a.nextStep, 2000), evidence = text(a.evidence, 1500);
      let components: AgentIdea['components'];
      if (a.components !== undefined) {
        if (!Array.isArray(a.components) || !a.components.length || a.components.length > 6) return fail('请选择有效的点子内容');
        components = a.components.map(c => {
          if (!c || typeof c !== 'object' || Array.isArray(c) || Object.keys(c).some(k => !['id', 'title', 'description', 'instruction'].includes(k))) return fail('点子内容无效');
          return { id: text(c.id, 80), title: text(c.title, 120), description: text(c.description, 400), instruction: text(c.instruction, 2000) };
        });
        if (components.reduce((size, c) => size + c.title.length + c.instruction.length + 4, 0) > 6000) return fail('点子工作内容过长');
        if (new Set(components.map(c => c.id)).size !== components.length) return fail('点子内容不能重复');
      }
      const howItWorks = a.howItWorks === undefined ? undefined : text(a.howItWorks, 2000);
      const existing = options.state().items.find(i => same(i, scope) && (i.topicKey === topicKey || i.title === title));
      // A dismissal or acceptance is not overturned by an autonomous model run.
      if (existing && (existing.status !== 'suggested' || Date.parse(existing.expiresAt) > now() && !['reject', 'pending'].includes(existing.notificationReview?.verdict ?? '') && (existing.runId === runId || existing.summary === summary))) return { saved: false, reason: '同一建议已保存或已处理', idea: cloneStateValue(existing) };
      if (!existing && options.state().items.filter(i => i.ownerId === scope.ownerId).length >= 500) return fail('点子数量已达上限', 'IDEA_LIMIT', 429);
      const idea: AgentIdea = { ...scope, id: existing?.id ?? randomUUID(), topicKey, title, summary, reason, nextStep, evidence,
        category: a.category as IdeaCategory, sourceMessageIds: [...new Set(a.sourceMessageIds as string[])], assessment: { ...scores },
        components, howItWorks, moreLikeAt: existing?.moreLikeAt,
        status: 'suggested', revision: (existing?.revision ?? 0) + 1, createdAt: existing?.createdAt ?? stamp(), updatedAt: stamp(), expiresAt: new Date(expires).toISOString(),
        delivery: notify && !existing?.notifiedAt ? 'chat' : 'ideas', notificationReview: allowNotification ? { verdict: 'pending', reason: '正在核对建议依据', reviewedAt: stamp() } : undefined, notificationText: undefined, notificationReason, notifiedAt: existing?.notifiedAt, runId };
      persist(() => { if (existing) Object.assign(existing, idea); else options.state().items.push(idea); });
      return { saved: true, idea: cloneStateValue(idea), message: '建议已保存，尚未开始执行' };
    },
    review(id: string, scope: IdeaScope, runId: string, review: IdeaReview) {
      const idea = get(id, scope);
      if (idea.runId !== runId || idea.status !== 'suggested') return fail('点子已变化，请重新检查', 'IDEA_CONFLICT', 409);
      persist(() => {
        const notify = idea.delivery === 'chat' && review.verdict === 'notify';
        idea.notificationReview = { verdict: review.verdict, reason: review.reason, reviewedAt: stamp() };
        idea.delivery = notify ? 'chat' : 'ideas'; idea.notificationText = notify ? review.message : undefined;
        idea.revision++; idea.updatedAt = stamp();
      });
      return cloneStateValue(idea);
    },
    notification(runId: string, scope: IdeaScope) {
      return cloneStateValue(options.state().items.find(i => same(i, scope) && i.runId === runId && i.delivery === 'chat' && i.notificationReview?.verdict === 'notify' && !!i.notificationText && !i.notifiedAt && eligible(i)));
    },
    canNotify(id: string, scope: IdeaScope) { const idea = get(id, scope); return eligible(idea) && idea.delivery === 'chat' && idea.notificationReview?.verdict === 'notify' && !!idea.notificationText && !idea.notifiedAt; },
    markNotified(id: string, scope: IdeaScope) { get(id, scope).notifiedAt = stamp(); },
    moreLike(id: string, scope: IdeaScope, revision: number) {
      const idea = get(id, scope);
      if (idea.moreLikeAt) return cloneStateValue(idea);
      if (idea.revision !== revision || !eligible(idea)) return fail('点子已变化或失效，请重新查看', 'IDEA_CONFLICT', 409);
      persist(() => { idea.moreLikeAt = stamp(); idea.revision++; idea.updatedAt = stamp(); });
      return cloneStateValue(idea);
    },
    dismiss(id: string, scope: IdeaScope, revision: number) {
      const idea = get(id, scope);
      if (idea.status === 'dismissed') return cloneStateValue(idea);
      if (idea.revision !== revision) return fail('点子已有更新，请重新读取', 'IDEA_CONFLICT', 409);
      if (idea.status !== 'suggested') return fail('这个点子已经处理过', 'IDEA_CONFLICT', 409);
      persist(() => { idea.status = 'dismissed'; idea.revision++; idea.updatedAt = stamp(); });
      return cloneStateValue(idea);
    },
    accept(id: string, scope: IdeaScope, revision: number, create: (idea: AgentIdea) => { id: string }, componentIds?: unknown) {
      const idea = get(id, scope);
      const components = ideaComponents(idea);
      const selected = componentIds === undefined ? components.map(c => c.id) : componentIds;
      if (!Array.isArray(selected) || !selected.length || selected.length > components.length || new Set(selected).size !== selected.length || selected.some(id => typeof id !== 'string' || !components.some(c => c.id === id))) return fail('请至少选择一项有效的点子内容');
      const ids = components.filter(c => selected.includes(c.id)).map(c => c.id);
      if (idea.status === 'accepted') {
        if (JSON.stringify(ids) !== JSON.stringify(idea.acceptedComponentIds ?? components.map(c => c.id))) return fail('这个点子已按其他选择开始', 'IDEA_CONFLICT', 409);
        return cloneStateValue(idea);
      }
      if (idea.revision !== revision || !eligible(idea)) return fail('点子已变化或失效，请重新查看', 'IDEA_CONFLICT', 409);
      // The stable source key used by create makes retries safe if the second save fails.
      const work = create({ ...cloneStateValue(idea), acceptedComponentIds: ids,
        nextStep: idea.components?.length ? components.filter(c => ids.includes(c.id)).map(c => `${c.title}\n${c.instruction}`).join('\n\n') : idea.nextStep });
      persist(() => { idea.status = 'accepted'; idea.workId = work.id; idea.acceptedComponentIds = ids; idea.revision++; idea.updatedAt = stamp(); });
      return cloneStateValue(idea);
    },
  };
}
