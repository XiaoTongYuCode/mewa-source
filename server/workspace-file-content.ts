import type { StoredWorkspace } from './agent-workspace.js';
import type { PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { configuredManagedObjectStorage, verifyObjectBytes, type ManagedObjectStorage } from './oss-object-storage.js';
import type { WorkspaceContentReference } from '../src/deliverable-file-types.js';

/** SQL rows and state manifests never contain externalized file bodies. */
export function workspaceMetadata(workspace: StoredWorkspace): StoredWorkspace {
  const strip = <T extends { content: string; contentRef?: WorkspaceContentReference }>(file: T): T => {
    if (!file.contentRef) return file; // Legacy rows are migrated explicitly, not silently dropped.
    const ref = file.contentRef;
    if (!/^[a-f0-9]{32}$/.test(ref.blobId) || !/^[a-f0-9]{64}$/.test(ref.sha256) || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || ref.bytes > 3 * 1024 * 1024) throw new Error('Invalid workspace content reference');
    // Empty content denotes an unloaded persisted row, including an empty file.
    if (file.content && (Buffer.byteLength(file.content) !== ref.bytes || createHash('sha256').update(file.content).digest('hex') !== ref.sha256)) throw new Error('Workspace content differs from immutable reference');
    return { ...file, content: '' };
  };
  return { ...workspace, ...(workspace.files ? { files: workspace.files.map(strip) } : {}), ...(workspace.artifacts ? { artifacts: workspace.artifacts.map(strip) } : {}) };
}

/** Per-reader bounded memory cache. It is never serialized back into PostgreSQL. */
export function createWorkspaceContentReader(storageOption?: ManagedObjectStorage) {
  let storage: Promise<ManagedObjectStorage | undefined> | undefined;
  const cache = new Map<string, string>(); let cacheBytes = 0;
  async function hydrate(client: PoolClient, workspace: StoredWorkspace) {
    for (const file of [...(workspace.files ?? []), ...(workspace.artifacts ?? [])]) {
      const ref = file.contentRef;
      if (!ref) continue;
      const cacheKey = `${ref.blobId}:${ref.sha256}:${ref.bytes}`;
      let content = cache.get(cacheKey);
      if (content === undefined) {
        const row = (await client.query(`SELECT f.bytes,f.data,f.object_key,o.sha256,o.store_id FROM mewa_files f
          LEFT JOIN mewa_file_objects o USING(object_key) WHERE f.scope='attachments' AND f.id=$1`, [ref.blobId])).rows[0];
        if (!row || row.bytes !== ref.bytes) throw new Error('Workspace content is unavailable');
        let data = row.data;
        if (row.object_key) {
          const objects = await (storage ??= storageOption ? Promise.resolve(storageOption) : configuredManagedObjectStorage());
          if (objects) {
            if (row.store_id !== objects.storeId || !row.object_key.startsWith(`${objects.prefix}/`)) throw new Error('Workspace content belongs to another object store');
            try { data = (await objects.client.get(row.object_key)).content; }
            catch { throw new Error('Workspace object storage is temporarily unavailable'); }
          }
        }
        content = verifyObjectBytes(data, ref.bytes, ref.sha256).toString('utf8');
        if (!Buffer.from(content).equals(data)) throw new Error('Workspace content is not valid UTF-8');
        cache.set(cacheKey, content); cacheBytes += ref.bytes;
        while (cache.size > 500 || cacheBytes > 20 * 1024 * 1024) {
          const oldest = cache.keys().next().value!;
          cacheBytes -= Buffer.byteLength(cache.get(oldest)!); cache.delete(oldest);
        }
      }
      file.content = content;
    }
    return workspace;
  }
  return { hydrate };
}
