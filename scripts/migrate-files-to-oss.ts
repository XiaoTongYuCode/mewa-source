import { Pool } from 'pg';
import { createPostgresFileStoreFactory } from '../server/postgres-files.js';
import { createPostgresDatabaseStore } from '../server/database-store.js';
import { configuredManagedObjectStorage } from '../server/oss-object-storage.js';
import { persistWorkspaceFileContent } from '../server/generated-file-storage.js';
import type { AgentWorkspaceFile } from '../src/agent-details-types.js';

// No payloads, signed URLs, owner identifiers or credentials in receipts.
const mode = process.argv[2] ?? '--dry-run';
if (!['--dry-run', '--apply', '--verify', '--drop-database-bytes', '--restore-database'].includes(mode)) throw new Error('Choose --dry-run, --apply, --verify, --drop-database-bytes or --restore-database');
const pool = new Pool({ connectionString: process.env.MEWA_DATABASE_URL, max: 2 });
const receipts: Record<string, unknown> = { mode };
let factory: Awaited<ReturnType<typeof createPostgresFileStoreFactory>> | undefined;
let state: Awaited<ReturnType<typeof createPostgresDatabaseStore>> | undefined;
try {
  if (mode === '--dry-run') {
    await pool.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    receipts.files = (await pool.query('SELECT scope,count(*)::integer AS files,coalesce(sum(bytes),0)::bigint AS bytes FROM mewa_files GROUP BY scope')).rows;
    receipts.workspaces = (await pool.query(`SELECT count(*)::integer AS workspaces,
      coalesce(sum(jsonb_array_length(coalesce(payload->'files','[]'::jsonb))),0)::integer AS files,
      coalesce(sum(jsonb_array_length(coalesce(payload->'artifacts','[]'::jsonb))),0)::integer AS artifacts FROM mewa_agent_workspaces`)).rows[0];
    await pool.query('COMMIT');
  } else {
    const objectStorage = await configuredManagedObjectStorage();
    if (!objectStorage) throw new Error('Set MEWA_FILE_STORE_BACKEND=oss and dedicated OSS configuration');
    factory = await createPostgresFileStoreFactory({ pool, objectStorage });
    const store = factory('attachments', { directory: 'unused' });
    if (mode === '--apply') {
      let cursor: { scope: string; id: string } | undefined, copied = 0, bytes = 0;
      do { const batch = await factory.migrateToObjects({ limit: 50, after: cursor }); copied += batch.copied; bytes += batch.bytes; cursor = batch.cursor; } while (cursor);
      receipts.copiedFiles = copied; receipts.copiedBytes = bytes;
      state = await createPostgresDatabaseStore({ connectionString: process.env.MEWA_DATABASE_URL, validateFileReferences: true, externalResultBodies: true, objectStorage });
      const release = await state.acquireLease();
      try {
        const database = await state.load(); let externalized = 0;
        if (database) {
          for (const [agentId, workspace] of Object.entries(database.agentWorkspaces ?? {})) {
            const ownerId = database.principals.find(p => p.id === agentId && p.kind === 'agent')?.ownerId;
            if (!ownerId) throw new Error('Workspace owner is missing; migration stopped without deleting source bytes');
            for (const file of [...(workspace.files ?? []), ...(workspace.artifacts ?? [])]) {
              if (file.contentRef) continue;
              await persistWorkspaceFileContent(file as AgentWorkspaceFile, store, ownerId);
              if (!file.contentRef) throw new Error('Workspace content was not persisted');
              externalized++;
            }
          }
          if (externalized) { const revision = database.revision ?? 0; database.revision = revision + 1; await state.save(database, revision); }
        }
        receipts.externalizedWorkspaceFiles = externalized;
      } finally { await release(); }
    } else if (mode === '--restore-database') {
      let restored = 0, batch;
      do { batch = await factory.restoreDatabaseBytes(); restored += batch.restored; } while (batch.restored);
      // Hydrate first, then remove the references to restore the old JSON layout.
      state = await createPostgresDatabaseStore({ connectionString: process.env.MEWA_DATABASE_URL, validateFileReferences: true, externalResultBodies: true, objectStorage });
      const release = await state.acquireLease();
      try {
        const database = await state.load(); let contents = 0;
        if (database) {
          for (const workspace of Object.values(database.agentWorkspaces ?? {})) for (const file of [...(workspace.files ?? []), ...(workspace.artifacts ?? [])]) {
            if (file.contentRef) { delete file.contentRef; contents++; }
          }
          if (contents) { const revision = database.revision ?? 0; database.revision = revision + 1; await state.save(database, revision); }
        }
        receipts.restoredWorkspaceContents = contents;
      } finally { await release(); }
      receipts.restoredBytes = restored;
    }
    if (mode !== '--restore-database') {
      // Verify every current row through the configured OSS reader before removing
      // any retained SQL copy. IDs and immutable SHA-256 must remain unchanged.
      let after: { scope: string; id: string } | undefined, verified = 0, verifiedBytes = 0;
      while (true) {
        const rows = (await pool.query(`SELECT scope,id,bytes,object_key FROM mewa_files WHERE ($1::text IS NULL OR (scope,id)>($1,$2)) ORDER BY scope,id LIMIT 50`, [after?.scope ?? null,after?.id ?? null])).rows;
        if (!rows.length) break;
        for (const row of rows) {
          if (!row.object_key) throw new Error('Unmigrated SQL file remains');
          const file = await factory(row.scope, { directory: 'unused' }).read(row.id);
          if (file.bytes !== row.bytes) throw new Error('File byte count changed during verification');
          if (mode === '--drop-database-bytes') await pool.query('UPDATE mewa_files SET data=NULL WHERE scope=$1 AND id=$2 AND object_key=$3', [row.scope,row.id,row.object_key]);
          verified++; verifiedBytes += row.bytes;
        }
        const last = rows.at(-1)!; after = { scope: last.scope, id: last.id };
      }
      receipts.verifiedFiles = verified; receipts.verifiedBytes = verifiedBytes;
      receipts.remaining = (await pool.query(`SELECT
        (SELECT count(*)::int FROM mewa_files WHERE data IS NOT NULL) AS sql_byte_copies,
        (SELECT count(*)::int FROM mewa_agent_workspaces w CROSS JOIN LATERAL jsonb_array_elements(coalesce(w.payload->'files','[]'::jsonb)||coalesce(w.payload->'artifacts','[]'::jsonb)) f WHERE NOT(f ? 'contentRef') OR coalesce(f->>'content','')<>'') AS inline_workspace_contents`)).rows[0];
      if (receipts.remaining && (receipts.remaining as { inline_workspace_contents: number }).inline_workspace_contents) throw new Error('Inline workspace file content remains; run --apply');
    }
  }
  console.log(JSON.stringify({ ...receipts, complete: true }));
} catch (error) {
  console.error(JSON.stringify({ ...receipts, complete: false, error: error instanceof Error && !('requestId' in error) ? error.message.replace(/(?:https?:\/\/|postgres(?:ql)?:\/\/)\S+/g, '[redacted URL]') : 'Storage migration failed' }));
  process.exitCode = 1;
} finally { await state?.close(); await factory?.close(); await pool.end(); }
