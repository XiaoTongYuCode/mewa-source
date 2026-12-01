import { Pool, type PoolClient } from "pg";
import type { ManagedObjectStorage } from './oss-object-storage.js';
import { postgresFileObjects } from './postgres-file-objects.js';
import { attachmentHeaders, attachmentId, prepareAttachment, type AttachmentMetadata } from "./attachments.js";
import type { FileStoreFactory, FileStore } from "./file-store.js";
import { HttpError } from "./http-error.js";
import { POSTGRES_FILE_SCHEMA, CURRENT_FILE_REFERENCES_SQL } from "./postgres-file-references.js";
import { postgresPoolSize } from "./postgres-pool-config.js";

export interface ImportedPostgresFile { scope: "attachments" | "avatars"; metadata: AttachmentMetadata; data: Buffer }
export type PostgresFileStoreFactory = FileStoreFactory & {
  /** Explicit legacy migration preserves public URLs and refuses conflicting bytes. */
  importFiles(files: ImportedPostgresFile[]): Promise<void>;
  collectGarbage(): Promise<{ removed: number }>;
  migrateToObjects(options?: { limit?: number; after?: { scope: string; id: string } }): Promise<{ copied: number; bytes: number; cursor?: { scope: string; id: string } }>;
  restoreDatabaseBytes(options?: { limit?: number }): Promise<{ restored: number }>;
  poolMetrics(): { total: number; idle: number; waiting: number };
  close(): Promise<void>;
};
const unavailable = () => new HttpError(503, "文件存储暂时不可用，请稍后重试", "FILE_STORAGE_UNAVAILABLE");
const notFound = () => new HttpError(404, "没有找到这个文件", "ATTACHMENT_NOT_FOUND");
const validId = (id: string) => /^[a-f0-9]{32}$/.test(id);
const reportFailure = (stage: string, error: unknown) => {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  const timeout = error instanceof Error && /timeout|timed out/i.test(error.message);
  console.error("Mewa file database operation failed", stage, /^[A-Z0-9_]{3,32}$/.test(code) ? code : timeout ? "TIMEOUT" : "UNKNOWN");
};

/** Shared by explicit standalone file import and the atomic primary-state import. */
export async function importPostgresFileRows(client: PoolClient, files: ImportedPostgresFile[]) {
  const seen = new Set<string>();
  for (const { scope, metadata: file, data } of files) {
    const key = `${scope}:${file.id}`;
    if (!["attachments", "avatars"].includes(scope) || !validId(file.id) || seen.has(key) || typeof file.ownerId !== "string" || !file.ownerId || typeof file.name !== "string" || !file.name || file.name.length > 250 || !["image", "file"].includes(file.type) || !["image/png", "image/jpeg", "image/webp", "image/gif", "application/octet-stream"].includes(file.contentType) || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > 3 * 1024 * 1024 || !Buffer.isBuffer(data) || data.length !== file.bytes)
      throw new Error("Invalid legacy file metadata or bytes");
    seen.add(key);
  }
  // Import preserves historical data even when usage exceeds today's quota.
  const owners = [...new Set(files.map(file => `mewa-file:${file.scope}:${file.metadata.ownerId}`))].sort();
  for (const owner of owners) await client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext($1))", [owner]);
  for (const { scope, metadata: file, data } of files) {
    const existing = await client.query("SELECT owner_id,name,type,content_type,bytes,data FROM mewa_files WHERE scope=$1 AND id=$2", [scope, file.id]);
    if (existing.rowCount) {
      const row = existing.rows[0];
      if (row.owner_id !== file.ownerId || row.name !== file.name || row.type !== file.type || row.content_type !== file.contentType || row.bytes !== file.bytes || !data.equals(row.data)) throw new Error("A PostgreSQL file already uses this legacy identifier with different metadata or bytes");
    } else await client.query("INSERT INTO mewa_files(scope,id,owner_id,name,type,content_type,bytes,data) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [scope, file.id, file.ownerId, file.name, file.type, file.contentType, file.bytes, data]);
  }
}

/** All instances share metadata, quotas and bytes; no process-local file index. */
export async function createPostgresFileStoreFactory(options: { pool?: Pool; connectionString?: string; orphanGraceMs?: number; reservationMs?: number; objectStorage?: ManagedObjectStorage } = {}): Promise<PostgresFileStoreFactory> {
  if (!options.pool && !options.connectionString?.trim()) throw new Error("MEWA_DATABASE_URL is required for PostgreSQL file storage");
  const reservationMs = options.reservationMs ?? options.orphanGraceMs ?? 60 * 60 * 1000;
  if (!Number.isSafeInteger(reservationMs) || reservationMs < 0) throw new Error("File upload reservation must be a non-negative integer");
  const ownPool = !options.pool;
  const pool = options.pool ?? new Pool({ connectionString: options.connectionString, max: postgresPoolSize(process.env, "MEWA_FILE_POOL_MAX", 2), connectionTimeoutMillis: 15000, statement_timeout: 15000, application_name: "mewa-files" });
  if (ownPool) pool.on("error", () => console.error("Mewa file database connection error"));
  let setup: PoolClient;
  try { setup = await pool.connect(); }
  catch (error) { if (ownPool) await pool.end(); throw error; }
  try {
    await setup.query("BEGIN");
    await setup.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('mewa-files-schema'))");
    await setup.query(POSTGRES_FILE_SCHEMA);
    await setup.query("COMMIT");
  } catch (error) {
    await setup.query("ROLLBACK").catch(() => {});
    setup.release();
    if (ownPool) await pool.end();
    throw error;
  }
  setup.release();
  const objects = options.objectStorage ? postgresFileObjects(pool, options.objectStorage) : undefined;
  let closed = false;
  const connected = async <T>(work: (client: PoolClient) => Promise<T>): Promise<T> => {
    if (closed) throw unavailable();
    let client: PoolClient;
    try { client = await pool.connect(); }
    catch (error) { reportFailure("connect", error); throw unavailable(); }
    try { return await work(client); }
    catch (error) { if (error instanceof HttpError) throw error; reportFailure("query", error); throw unavailable(); }
    finally { client.release(); }
  };
  const transaction = <T>(work: (client: PoolClient) => Promise<T>) => connected(async client => {
    await client.query("BEGIN");
    try { const result = await work(client); await client.query("COMMIT"); return result; }
    catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
  });
  const collectGarbage = (scope?: string, keep: string[] = []) => transaction(async client => {
    const exists = await client.query("SELECT to_regclass('mewa_messages') AS messages,to_regclass('mewa_principals') AS principals,to_regclass('mewa_agent_workspaces') AS workspaces");
    if (!exists.rows[0].messages || !exists.rows[0].principals || !exists.rows[0].workspaces) return { removed: 0 };
    // A reservation protects an uncommitted upload. Once referenced, only the
    // durable FK/authoritative state determines its lifetime; age is not proof.
    const result = await client.query(`WITH desired AS MATERIALIZED (${CURRENT_FILE_REFERENCES_SQL}), candidates AS (
      SELECT f.scope,f.id FROM mewa_files f WHERE ($1::text IS NULL OR f.scope=$1) AND NOT(f.id=ANY($2::text[]))
        AND (f.claimed_at IS NOT NULL OR f.reservation_until<=clock_timestamp())
        AND NOT EXISTS(SELECT 1 FROM mewa_file_references r WHERE r.scope=f.scope AND r.id=f.id)
        AND NOT EXISTS(SELECT 1 FROM desired d WHERE d.scope=f.scope AND d.id=f.id)
      ORDER BY f.created_at,f.scope,f.id LIMIT 100 FOR UPDATE OF f SKIP LOCKED)
      DELETE FROM mewa_files f USING candidates c WHERE f.scope=c.scope AND f.id=c.id RETURNING f.object_key`, [scope ?? null,keep]);
    await client.query("UPDATE mewa_file_objects SET reservation_until=greatest(reservation_until,now()+interval '1 hour') WHERE object_key=ANY($1::text[])", [result.rows.flatMap(row => row.object_key ? [row.object_key] : [])]);
    return { removed: result.rowCount ?? 0 };
  });
  const factory: PostgresFileStoreFactory = Object.assign(((scope, limits) => {
    const quotaBytes = limits.quotaBytes ?? 100 * 1024 * 1024;
    const maxFiles = limits.maxFilesPerOwner ?? 1000;
    if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1 || !Number.isSafeInteger(maxFiles) || maxFiles < 1) throw new Error("File storage limits must be positive integers");
    const lockOwner = (client: PoolClient, ownerId: string) => client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext($1))", [`mewa-file:${scope}:${ownerId}`]);
    const usage = async (client: PoolClient, ownerId: string) => {
      const result = await client.query("SELECT coalesce(sum(bytes),0)::bigint AS bytes,count(*)::integer AS files FROM mewa_files WHERE scope=$1 AND owner_id=$2", [scope, ownerId]);
      return { bytes: Number(result.rows[0].bytes), files: result.rows[0].files as number, quotaBytes, maxFiles };
    };
    const discardFiles = (ids: string[]) => {
      if (ids.some(id => !validId(id))) return Promise.reject(notFound());
      return transaction(async client => {
        const files = await client.query("SELECT DISTINCT owner_id FROM mewa_files WHERE scope=$1 AND id=ANY($2::text[]) ORDER BY owner_id", [scope, ids]);
        for (const file of files.rows) await lockOwner(client, file.owner_id);
        // Durable references protect an upload whose COMMIT acknowledgement was lost.
        const exists = await client.query("SELECT to_regclass('mewa_messages') AS messages,to_regclass('mewa_principals') AS principals,to_regclass('mewa_agent_workspaces') AS workspaces");
        const guards = [
          "NOT EXISTS(SELECT 1 FROM mewa_file_references r WHERE r.scope=files.scope AND r.id=files.id)",
          ...(exists.rows[0].workspaces ? ["NOT EXISTS(SELECT 1 FROM mewa_agent_workspaces w CROSS JOIN LATERAL jsonb_array_elements(coalesce(w.payload->'files','[]'::jsonb)||coalesce(w.payload->'artifacts','[]'::jsonb)) item WHERE files.scope='attachments' AND (item->>'blobId'=files.id OR item->'contentRef'->>'blobId'=files.id))"] : []),
          ...(exists.rows[0].messages ? ["NOT EXISTS (SELECT 1 FROM mewa_messages WHERE coalesce(payload->>'deletedAt','')='' AND payload->'attachment'->>'url'='/api/attachments/'||files.id)"] : []),
          ...(exists.rows[0].principals ? ["NOT EXISTS (SELECT 1 FROM mewa_principals WHERE payload->>'avatar'='/api/auth/avatars/'||files.id OR payload->>'avatar'='/api/attachments/'||files.id)"] : []),
        ];
        const removed = await client.query(`DELETE FROM mewa_files AS files WHERE files.scope=$1 AND files.id=ANY($2::text[])${guards.map(guard => ` AND ${guard}`).join("")} RETURNING files.object_key`, [scope, ids]);
        await client.query("UPDATE mewa_file_objects SET reservation_until=greatest(reservation_until,now()+interval '1 hour') WHERE object_key=ANY($1::text[])", [removed.rows.flatMap(row => row.object_key ? [row.object_key] : [])]);
      });
    };
    const save = async (attachment: import("../src/types.js").MessageAttachment, ownerId: string, allowEmpty = false) => {
        const prepared = prepareAttachment(attachment, ownerId, allowEmpty);
        let objectKey: string | null = null;
        if (objects) {
          // Avoid uploads already known to exceed quota. The locked check below
          // remains authoritative across processes.
          const used = await connected(client => usage(client, ownerId));
          if (used.bytes + prepared.data.length > quotaBytes || used.files >= maxFiles) throw new HttpError(413, "附件空间已满，请删除一些自己发送的含附件消息后重试", "ATTACHMENT_QUOTA_EXCEEDED");
          try { objectKey = await objects.write(scope, prepared.metadata.id, prepared.data, prepared.metadata.contentType); }
          catch { throw unavailable(); }
        }
        return transaction(async client => {
          await lockOwner(client, ownerId);
          const used = await usage(client, ownerId);
          if (used.bytes + prepared.data.length > quotaBytes || used.files >= maxFiles) throw new HttpError(413, "附件空间已满，请删除一些自己发送的含附件消息后重试", "ATTACHMENT_QUOTA_EXCEEDED");
          const file = prepared.metadata;
          await client.query("INSERT INTO mewa_files(scope,id,owner_id,name,type,content_type,bytes,data,reservation_until,object_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+($9::double precision * interval '1 millisecond'),$10)", [scope, file.id, ownerId, file.name, file.type, file.contentType, file.bytes, objectKey ? null : prepared.data,reservationMs,objectKey]);
          return prepared.stored;
        });
      };
    return {
      usage: ownerId => connected(client => usage(client, ownerId)),
      list: ownerId => connected(async client => {
        const result = await client.query("SELECT id,owner_id,name,type,content_type,bytes,created_at FROM mewa_files WHERE scope=$1 AND owner_id=$2 ORDER BY created_at,id", [scope, ownerId]);
        return result.rows.map(row => ({ id: row.id, ownerId: row.owner_id, name: row.name, type: row.type, contentType: row.content_type, bytes: row.bytes, createdAt: row.created_at.toISOString() } satisfies AttachmentMetadata));
      }),
      save,
      saveText: (name, content, ownerId) => save({ name, type: 'file', url: `data:application/octet-stream;base64,${Buffer.from(content).toString('base64')}` }, ownerId, true),
      read: id => {
        if (!validId(id)) return Promise.reject(notFound());
        return connected(async client => {
          const result = await client.query("SELECT f.id,f.owner_id,f.name,f.type,f.content_type,f.bytes,f.data,f.object_key,o.store_id,o.sha256 FROM mewa_files f LEFT JOIN mewa_file_objects o USING(object_key) WHERE f.scope=$1 AND f.id=$2", [scope, id]);
          if (!result.rowCount) throw notFound();
          const row = result.rows[0];
          const metadata: AttachmentMetadata = { id: row.id, ownerId: row.owner_id, name: row.name, type: row.type, contentType: row.content_type, bytes: row.bytes };
          const data = objects && row.object_key ? await objects.read(row) : Buffer.isBuffer(row.data) ? row.data : undefined;
          if (!data) throw unavailable();
          return { data, bytes: row.bytes as number, headers: attachmentHeaders(metadata) };
        });
      },
      discard: id => discardFiles([id]),
      discardMany: discardFiles,
      prune: urls => collectGarbage(scope, [...new Set([...urls].map(attachmentId).filter((id): id is string => !!id))]),
    } satisfies FileStore;
  }) satisfies FileStoreFactory, {
    collectGarbage: async () => { const result = await collectGarbage(); await objects?.reap(); return result; },
    async migrateToObjects(input: { limit?: number; after?: { scope: string; id: string } } = {}) {
      if (!objects) throw new Error('OSS storage must be configured for migration');
      const limit = input.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid migration batch size');
      const rows = await pool.query(`SELECT scope,id,data,content_type FROM mewa_files WHERE object_key IS NULL AND data IS NOT NULL
        AND ($1::text IS NULL OR (scope,id)>($1,$2)) ORDER BY scope,id LIMIT $3`, [input.after?.scope ?? null,input.after?.id ?? null,limit]);
      let copied = 0, bytes = 0;
      for (const row of rows.rows) {
        const key = await objects.write(row.scope, row.id, row.data, row.content_type);
        // Keep old bytes for rollback; immutable metadata and public URLs survive.
        const updated = await pool.query('UPDATE mewa_files SET object_key=$3 WHERE scope=$1 AND id=$2 AND object_key IS NULL AND data=$4', [row.scope,row.id,key,row.data]);
        if (updated.rowCount) { copied++; bytes += row.data.length; }
      }
      const last = rows.rows.at(-1);
      return { copied, bytes, ...(last ? { cursor: { scope: last.scope, id: last.id } } : {}) };
    },
    async restoreDatabaseBytes(input: { limit?: number } = {}) {
      if (!objects) throw new Error('OSS storage must be configured for restore');
      const limit = input.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid restore batch size');
      const rows = await pool.query('SELECT f.scope,f.id,f.object_key,f.bytes,o.store_id,o.sha256 FROM mewa_files f JOIN mewa_file_objects o USING(object_key) WHERE f.data IS NULL ORDER BY f.scope,f.id LIMIT $1', [limit]);
      let restored = 0;
      for (const row of rows.rows) {
        const data = await objects.read(row);
        const result = await pool.query('UPDATE mewa_files SET data=$3 WHERE scope=$1 AND id=$2 AND data IS NULL AND object_key=$4', [row.scope,row.id,data,row.object_key]);
        restored += result.rowCount ?? 0;
      }
      return { restored };
    },
    poolMetrics: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
    async importFiles(files: ImportedPostgresFile[]) {
      await transaction(client => importPostgresFileRows(client, files));
    },
    async close() { if (closed) return; closed = true; if (ownPool) await pool.end(); },
  });
  return factory;
}
