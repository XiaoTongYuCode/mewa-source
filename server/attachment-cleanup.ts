import type { AttachmentCleanupResult, AttachmentStorageUsage } from "../src/attachment-storage-types.js";
import { attachmentId, type AttachmentMetadata } from "./attachments.js";
import type { FileStore } from "./file-store.js";
import { HttpError } from "./http-error.js";
import type { Database } from "./seed.js";
import type { StateCommands, SyncResult } from "./state-commands.js";

export interface AttachmentCleanupReceipt {
  batchKey: string;
  ownerId: string;
  createdAt: string;
  fileIds: string[];
  before: AttachmentStorageUsage;
  selectedBytes: number;
  selectedFiles: number;
  result?: AttachmentCleanupResult;
}

/** Whole files, oldest first. A full file-count quota also frees half the count. */
export function selectOldAttachments(files: AttachmentMetadata[], usage: AttachmentStorageUsage): AttachmentMetadata[] {
  const ordered = [...files].sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id));
  const byteTarget = Math.ceil(usage.bytes / 2);
  const countTarget = usage.files >= usage.maxFiles ? Math.ceil(usage.files / 2) : 0;
  let bytes = 0;
  const chosen: AttachmentMetadata[] = [];
  for (const file of ordered) {
    if (bytes >= byteTarget && chosen.length >= countTarget) break;
    chosen.push(file); bytes += file.bytes;
  }
  if (!chosen.length || bytes < byteTarget || chosen.length < countTarget)
    throw new HttpError(409, "当前没有足够的旧附件可清理，头像和成果文件会保留。", "ATTACHMENT_CLEANUP_UNAVAILABLE");
  return chosen;
}

/** Persist detached references before deleting bytes. A retry resumes the same batch. */
export function createAttachmentCleanup(options: { db: Database; store: Pick<FileStore, "usage" | "list" | "discard" | "discardMany">; commands?: StateCommands; commit(): void; authorize(): void; cancelledReplies(ids: Set<string>): void }) {
  const { db, store, commit, commands } = options;
  const mutate = async <T>(work: () => SyncResult<T>): Promise<T> => commands ? commands.mutate(work) : work();
  return async (ownerId: string, requestId: string): Promise<AttachmentCleanupResult> => {
    const key = `${ownerId}:${requestId}`;
    // Invoked only against a fresh command draft; callers may have completed or
    // reserved this owner's batch while file metadata was being fetched.
    const existing = () => {
      options.authorize();
      const receipt = db.attachmentCleanups?.[key];
      if (receipt?.ownerId !== undefined && receipt.ownerId !== ownerId) throw new HttpError(403, "你不能清理这些附件", "ATTACHMENT_OWNER_REQUIRED");
      if (receipt) return receipt;
      const pending = Object.values(db.attachmentCleanups ?? {}).find(value => value.ownerId === ownerId && !value.result);
      if (pending) {
        db.attachmentCleanups![key] = pending;
        commit();
      }
      return pending;
    };
    let receipt = await mutate(existing);
    if (receipt?.result) return receipt.result;
    if (!receipt) {
      const [before, files] = await Promise.all([store.usage(ownerId), store.list(ownerId)]);
      receipt = await mutate(() => {
        const reserved = existing();
        if (reserved) return reserved;
        const protectedIds = new Set([
          ...db.principals.map(person => attachmentId(person.avatar)),
          ...Object.values(db.agentWorkspaces ?? {}).flatMap(workspace => [...(workspace.files ?? []), ...(workspace.artifacts ?? [])].map(file => file.blobId)),
        ]);
        const firstSent = new Map<string, string>();
        for (const message of db.messages) {
          const id = !message.deletedAt && message.attachment && attachmentId(message.attachment.url);
          if (id && (!firstSent.has(id) || message.createdAt < firstSent.get(id)!)) firstSent.set(id, message.createdAt);
        }
        // Another instance may have uploaded bytes but not committed its message
        // or artifact yet. Only detach files with an existing chat reference.
        const chosen = selectOldAttachments(files.filter(file => file.ownerId === ownerId && firstSent.has(file.id) && !protectedIds.has(file.id))
          .map(file => ({ ...file, createdAt: firstSent.get(file.id) })), before);
        const createdAt = new Date().toISOString();
        const reservedReceipt: AttachmentCleanupReceipt = { batchKey: key, ownerId, createdAt, fileIds: chosen.map(file => file.id), before,
          selectedBytes: chosen.reduce((sum, file) => sum + file.bytes, 0), selectedFiles: chosen.length };
        (db.attachmentCleanups ??= {})[key] = reservedReceipt;
        const urls = new Set(chosen.map(file => `/api/attachments/${file.id}`)), affected = new Set<string>();
        for (const message of db.messages) if (!message.deletedAt && message.attachment && urls.has(message.attachment.url)) {
          message.attachmentRemoved = { name: message.attachment.name, removedAt: createdAt };
          delete message.attachment; affected.add(message.id);
        }
        const cancelled = new Set<string>();
        for (const [id, pending] of Object.entries(db.pendingAgentReplies ?? {})) if (affected.has(pending.messageId)) { delete db.pendingAgentReplies![id]; cancelled.add(id); }
        commit();
        if (commands) commands.afterCommit(() => options.cancelledReplies(cancelled));
        else options.cancelledReplies(cancelled);
        return reservedReceipt;
      });
    }
    if (receipt.result) return receipt.result;
    const batch = receipt;
    try {
      options.authorize();
      if (store.discardMany) await store.discardMany(batch.fileIds);
      else for (const id of batch.fileIds) await store.discard(id);
      const selected = new Set(batch.fileIds);
      if ((await store.list(ownerId)).some(file => selected.has(file.id))) throw new Error("File removal incomplete");
      const usage = await store.usage(ownerId);
      return await mutate(() => {
        options.authorize();
        const current = db.attachmentCleanups?.[key];
        if (!current || current.ownerId !== ownerId || current.batchKey !== batch.batchKey) throw new Error("Cleanup batch changed");
        // A concurrent retry may have already completed this durable batch.
        if (current.result) return current.result;
        const result = { removedBytes: batch.selectedBytes, removedFiles: batch.selectedFiles, usage };
        // Completed receipts need no file IDs, keeping durable retries small.
        for (const [requestKey, previous] of Object.entries(db.attachmentCleanups!)) if (previous.ownerId === ownerId && previous.batchKey === batch.batchKey)
          db.attachmentCleanups![requestKey] = { ...previous, fileIds: [], result };
        commit();
        return result;
      });
    } catch {
      throw new HttpError(503, "清理暂时没有完成，请再点“清理”继续；聊天文字已保留。", "ATTACHMENT_CLEANUP_INCOMPLETE");
    }
  };
}
