import type { AgentWorkspaceFile } from '../src/agent-details-types.js';
import { HttpError } from './http-error.js';

export const WORKSPACE_FILE_LIMIT = 30;
const CHARACTER_LIMIT = 240_000;

export interface FileWriter {
  scope: string;
  ownerRequest?: string;
}

export function fileWriteScope(existing: AgentWorkspaceFile | undefined, writer?: FileWriter) {
  if (!writer) return existing?.writerScope;
  const request = writer.ownerRequest ?? '';
  const namedEdit = existing && request.toLowerCase().includes(existing.name.toLowerCase())
    && /更新|修改|编辑|重写|修订|覆盖|改写|追加|补充|替换|修正|删除|移除|清理|重新生成|\b(?:update|edit|rewrite|append|replace|delete|remove|revise)\b/i.test(request)
    && !/不要|别动|不许|保留原|勿改|do not|don't|leave unchanged/i.test(request);
  if (existing && existing.writerScope !== writer.scope && !namedEdit)
    throw new HttpError(403, '此文件属于其他工作或旧版本。只有主人明确指定此文件才能修改。', 'FILE_OUTSIDE_WORK');
  return existing?.writerScope ?? writer.scope;
}

export function checkWorkspaceCapacity(files: AgentWorkspaceFile[], existing: AgentWorkspaceFile | undefined, content: string) {
  if (!existing && files.length >= WORKSPACE_FILE_LIMIT)
    throw new HttpError(409, '工作区文件数已达上限（30/30）。缩短旧文件无法增加名额，请在对话中提供内容。', 'WORKSPACE_FILE_COUNT_LIMIT');
  if (files.reduce((n, f) => n + f.content.length, 0) - (existing?.content.length ?? 0) + content.length > CHARACTER_LIMIT)
    throw new HttpError(409, '工作区文本容量不足，请在对话中提供内容。', 'WORKSPACE_CHARACTER_LIMIT');
}
