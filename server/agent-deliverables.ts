import { cloneStateValue } from "./clone-state-value.js";
import { createHash } from 'node:crypto';
import type { AgentArtifact, ArtifactReference } from '../src/artifact-types.js';
import type { AgentWorkspaceFile } from '../src/agent-details-types.js';
import type { AgentToolDefinition } from './agent-tool-types.js';
import { HttpError } from './http-error.js';
const str = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength });
export const DELIVERABLE_TOOLS: AgentToolDefinition[] = [
  { type: 'function', function: { name: 'begin_private_work', description: '从真实主人聊天里选择尚未解决且值得直接完成的研究、整理、分析或代码制作，登记可续做的私有工作。先 list_work/list_ideas 排除已完成、取消、忽略及重复事项。保存检查点后直接执行，不能只说可以帮忙。仅允许读取授权资料、隔离计算及私有文件制作，不授权外部写入。', parameters: { type: 'object', additionalProperties: false, properties: { sourceMessageId: str(200), topicKey: str(120), title: str(160), instruction: str(6000) }, required: ['sourceMessageId', 'topicKey', 'title', 'instruction'] } } },
  { type: 'function', function: { name: 'publish_artifact', description: '将 create_file 或 write_file 实际保存且检查过的文件交付到当前私聊。传文件最新 revision；服务端会独立核对原文、聊天和研究回执，拒绝能力介绍、空承诺和不完整草稿。通过后保存不可变版本，并在消息里显示按类型预览的文件卡片。只有返回 published:true 才算可交付。REVIEW_REJECTED 按具体证据修订；REVIEW_UNAVAILABLE 是检查暂不可用，可重试原文件，不应改写事实。', parameters: { type: 'object', additionalProperties: false, properties: { fileId: str(200), revision: { type: 'integer', minimum: 1 }, title: str(160), summary: str(1000), sourceMessageIds: { type: 'array', minItems: 1, maxItems: 5, items: str(200) }, validation: str(2000) }, required: ['fileId', 'revision', 'title', 'summary', 'sourceMessageIds', 'validation'] } } },
];
export function artifactInput(input: unknown, files: AgentWorkspaceFile[], validSource: (id: string) => boolean) {
  const a = input as Record<string, unknown>;
  if (!a || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).some(k => !['fileId','revision','title','summary','sourceMessageIds','validation'].includes(k))) throw new HttpError(400, '交付参数无效', 'ARTIFACT_INVALID');
  for (const [key, max] of [['title',160],['summary',1000],['validation',2000]] as const) if (typeof a[key] !== 'string' || !a[key].trim() || a[key].length > max) throw new HttpError(400, '请提供完整的交付说明', 'ARTIFACT_INVALID');
  if (!Array.isArray(a.sourceMessageIds) || !a.sourceMessageIds.length || a.sourceMessageIds.length > 5 || a.sourceMessageIds.some(id => typeof id !== 'string' || !validSource(id))) throw new HttpError(403, '交付必须关联当前私聊中的真实主人消息', 'ARTIFACT_SOURCE');
  const file = files.find(f => f.id === a.fileId);
  if (!file || file.revision !== a.revision || !file.content.trim()) throw new HttpError(409, '文件未保存、为空或版本已变化，请重新读取', 'ARTIFACT_FILE_CHANGED');
  return { file: cloneStateValue(file), title: String(a.title).trim(), summary: String(a.summary).trim(), validation: String(a.validation), sourceMessageIds: [...new Set(a.sourceMessageIds as string[])] };
}
export function artifactReference(a: AgentArtifact): ArtifactReference {
  return { id: a.id, agentId: a.agentId, title: a.title, name: a.name, summary: a.summary, revision: a.revision, preview: a.preview, kind: a.kind, mediaType: a.mediaType, bytes: a.bytes, filePreview: a.filePreview };
}
export function artifactId(agentId: string, conversationId: string, file: AgentWorkspaceFile) {
  return createHash('sha256').update(JSON.stringify([agentId, conversationId, file.id, file.revision, file.content, ...(file.sha256 ? [file.sha256] : [])])).digest('hex');
}
// Private deliverables are opened through server-issued artifact cards. A model
// response can cite a public source, but cannot mint a workspace download URL.
export function historicalFileText(text: string) {
  // Keep the author's surrounding analysis visible when an old message included
  // a fabricated Mewa host. Actual file downloads use the same-origin API.
  const unsupported = /(?:\[[^\]\n]*\]\(\s*(?:https?:\/\/files\.mewa\.[a-z]+\/|sandbox:\/)[^\s)]*\)|(?:https?:\/\/files\.mewa\.[a-z]+\/|sandbox:\/)[^\s)<>]*)/gi;
  return text.replace(unsupported, '（未核验的文件链接已停用）');
}

export function fileDeliveryText(text: string, hasCard: boolean) {
  const privateLink = /(?:\b(?:https?:\/\/)?files\.mewa\.[a-z]+\/|sandbox:\/|\/api\/agents\/[^\s)]+\/(?:files|artifacts)\/[^\s)]+\/download)/i;
  const labeledDownload = /\[(?:下载|download\b|[^\]\n]+\.(?:md|xlsx?|docx?|zip|csv|pptx?|txt|pdf))\]\([^)]+\)/i;
  const deliveryClaim = /(?:已(?:经)?(?:生成|保存|上传|交付|附上)(?:了)?(?:这份|这张|以下|该)?(?:方案文件|文件|附件|工作簿)|(?:文件|附件|工作簿)(?:已(?:经)?(?:生成|保存|上传|交付|附上))|(?:下载(?:链接|地址)|download (?:your|the) (?:file|workbook)))/i;
  if (!privateLink.test(text) && !(deliveryClaim.test(text) && (labeledDownload.test(text) || !hasCard))) return text;
  return hasCard ? '已交付的文件见随消息附上的文件卡片。' : '本条消息没有已核验的交付文件。';
}

export function isEmptyOffer(text: string) { return /(?:我可以|我能帮你|要不要我|需要我|如果你愿意|I can help|would you like me)/i.test(text) && !/(?:已完成|已整理|已核对|已生成|已保存|已经|做完|查到|发现|结果|completed|finished|created)/i.test(text); }

/** A reviewed companion file belongs with its announcing document, even when it
 * does not warrant a separate notification. Repair only files ready at delivery. */
export function reconcileDeliveredArtifactCards(db: import('./seed.js').Database) {
  let changed = false;
  for (const message of db.messages) {
    if (message.deletedAt || !message.artifacts?.length) continue;
    const agent = db.principals.find(p => p.id === message.senderId && p.kind === 'agent' && p.ownerId);
    const chat = db.conversations.find(c => c.id === message.conversationId);
    if (!agent || !chat || chat.kind !== 'direct' || !chat.memberIds.includes(agent.id) || !chat.memberIds.includes(agent.ownerId!)) continue;
    const files = db.agentWorkspaces?.[agent.id]?.artifacts ?? [];
    const announcing = files.filter(a => a.notification && message.artifacts!.some(ref => ref.id === a.id));
    const missing = files.filter(a => a.conversationId === chat.id && a.agentId === agent.id && !message.artifacts!.some(ref => ref.id === a.id)
      && Date.parse(a.createdAt) <= Date.parse(message.createdAt)
      && announcing.some(primary => primary.runId === a.runId && primary.workId === a.workId)
      && a.sourceMessageIds.every(id => db.messages.some(source => source.id === id && source.senderId === agent.ownerId && source.conversationId === chat.id && !source.deletedAt))
      && (!a.workId || !['paused','cancelled'].includes(db.agentWork?.items.find(w => w.id === a.workId)?.status ?? 'cancelled')));
    if (missing.length) { message.artifacts = [...message.artifacts, ...missing.map(artifactReference)]; changed = true; }
  }
  return changed;
}
