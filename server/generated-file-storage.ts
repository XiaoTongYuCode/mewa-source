import type { FileWriter } from './workspace-file-policy.js';
import { cloneStateValue } from "./clone-state-value.js";
import { createHash } from 'node:crypto';
import type { StoredWorkspace } from './agent-workspace.js';
import type { FileStore } from './file-store.js';
import { prepareGeneratedFile } from './generated-files.js';
import { HttpError } from './http-error.js';

/** Bytes are committed before their immutable reference, never encoded into chat state. */
export async function saveGeneratedFile(args: unknown, context: {
  state(): StoredWorkspace; writer?: FileWriter; store?: FileStore | null; ownerId: string; runId: string;
  canWrite(): boolean; commit(): void; now?: number; signal?: AbortSignal;
}) {
  const allowed = () => {
    context.signal?.throwIfAborted();
    if (!context.canWrite()) throw new HttpError(403, '任务授权已失效', 'TASK_REVOKED');
  };
  allowed();
  const key = `${context.runId}:create_file:${createHash('sha256').update(JSON.stringify(args) ?? '').digest('hex')}`;
  const state = context.state();
  if (state.toolResults[key]) return cloneStateValue(state.toolResults[key]);
  const before = state.files;
  const baseline = JSON.stringify(before);
  const { file, data, binary } = prepareGeneratedFile(args, before ?? [], new Date(context.now ?? Date.now()).toISOString(), context.writer);
  let blobId: string | undefined;
  try {
    if (binary || context.store) {
      if (!context.store) throw new HttpError(503, '文件存储暂时不可用', 'FILE_STORAGE_UNAVAILABLE');
      const stored = await context.store.save({ type: 'file', name: file.name, url: `data:application/octet-stream;base64,${data.toString('base64')}` }, context.ownerId);
      blobId = stored.id; file.blobId = blobId;
    }
    allowed();
    await persistWorkspaceFileContent(file, context.store, context.ownerId);
    allowed();
    const current = context.state();
    if (current !== state || JSON.stringify(current.files) !== baseline) throw new HttpError(409, '文件已变化，请重新读取', 'REVISION_CONFLICT');
    const receipt = { saved: true, id: file.id, fileId: file.id, name: file.name, revision: file.revision, kind: file.kind, bytes: file.bytes,
      downloadUrl: `/api/agents/${encodeURIComponent(state.agentId)}/files/${file.id}/download`,
      inspectWith: { tool: 'read_file', arguments: { id: file.id }, format: binary ? 'JSON manifest of actual generated file contents' : 'UTF-8 text' },
      ...(file.kind === 'spreadsheet' ? { formulas: 'Excel 打开时重新计算；当前预览显示公式，不代表已验证公式结果。' } : {}) };
    current.files = [...(before ?? []).filter(f => f.id !== file.id), file];
    current.toolResults[key] = receipt;
    try { context.commit(); }
    catch (error) { current.files = before; delete current.toolResults[key]; throw error; }
    return receipt;
  } catch (error) {
    for (const id of new Set([blobId, file.contentRef?.blobId].filter((id): id is string => !!id)))
      try { await context.store?.discard(id); } catch { /* Durable garbage collection retries any unreferenced upload. */ }
    throw error;
  }
}

export function generatedFileReferences(workspaces: Record<string, Pick<StoredWorkspace, 'files' | 'artifacts'>> = {}) {
  return Object.values(workspaces).flatMap(w => [...(w.files ?? []), ...(w.artifacts ?? [])].flatMap(f => [...new Set([f.blobId, f.contentRef?.blobId].filter(Boolean))].map(id => `/api/attachments/${id}`)));
}

/** Preserve a text/Markdown/code file in the same immutable store as binaries.
 * content remains a bounded tool-read/search cache, not the download source. */
export async function persistTextWorkingFile(file: import('../src/agent-details-types.js').AgentWorkspaceFile, store: FileStore | null | undefined, ownerId: string) {
  if (!store) return; // Legacy in-memory test server only; canonical runtime always injects a store.
  if (file.blobId) return;
  const bytes = Buffer.from(file.content);
  if (!bytes.length && !store.saveText) return;
  const saved = store.saveText ? await store.saveText(file.name, file.content, ownerId)
    : await store.save({ name: file.name, type: 'file', url: `data:application/octet-stream;base64,${bytes.toString('base64')}` }, ownerId);
  file.blobId = saved.id;
  file.bytes = bytes.length;
  file.sha256 = createHash('sha256').update(bytes).digest('hex');
}

export async function persistWorkspaceFileContent(file: import('../src/agent-details-types.js').AgentWorkspaceFile, store: FileStore | null | undefined, ownerId: string) {
  if (!store || file.contentRef) return;
  const bytes = Buffer.from(file.content), sha256 = createHash('sha256').update(bytes).digest('hex');
  if (!file.blobId) await persistTextWorkingFile(file, store, ownerId);
  if (!file.blobId) return;
  if (file.sha256 === sha256 && file.bytes === bytes.length) {
    file.contentRef = { blobId: file.blobId, sha256, bytes: bytes.length };
  } else {
    const saved = store.saveText ? await store.saveText(`${file.name}.manifest.json`, file.content, ownerId)
      : await store.save({ name: `${file.name}.manifest.json`, type: 'file', url: `data:application/octet-stream;base64,${bytes.toString('base64')}` }, ownerId);
    file.contentRef = { blobId: saved.id, sha256, bytes: bytes.length };
  }
}
