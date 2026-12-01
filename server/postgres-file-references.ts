import type { PoolClient } from "pg";
import type { DatabaseDelta } from "./database-projection.js";

export const POSTGRES_FILE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS mewa_file_objects (
    object_key text PRIMARY KEY, store_id text NOT NULL, sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
    bytes integer NOT NULL CHECK(bytes BETWEEN 0 AND 3145728),
    reservation_until timestamptz NOT NULL DEFAULT now()+interval '1 hour',
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS mewa_files (
    scope text NOT NULL CHECK(scope IN ('attachments','avatars')),
    id text NOT NULL CHECK(id ~ '^[a-f0-9]{32}$'), owner_id text NOT NULL,
    name text NOT NULL, type text NOT NULL CHECK(type IN ('image','file')),
    content_type text NOT NULL, bytes integer NOT NULL CHECK(bytes BETWEEN 0 AND 3145728),
    data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
    CHECK(octet_length(data)=bytes), PRIMARY KEY(scope,id)
  );
  ALTER TABLE mewa_files ALTER COLUMN data DROP NOT NULL;
  ALTER TABLE mewa_files DROP CONSTRAINT IF EXISTS mewa_files_bytes_check;
  ALTER TABLE mewa_files ADD CONSTRAINT mewa_files_bytes_check CHECK(bytes BETWEEN 0 AND 3145728);
  ALTER TABLE mewa_files ADD COLUMN IF NOT EXISTS object_key text REFERENCES mewa_file_objects(object_key) ON DELETE RESTRICT;
  DO $$ BEGIN
    IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='mewa_files'::regclass AND conname='mewa_files_content_source') THEN
      ALTER TABLE mewa_files ADD CONSTRAINT mewa_files_content_source CHECK(data IS NOT NULL OR object_key IS NOT NULL);
    END IF;
  END $$;
  CREATE INDEX IF NOT EXISTS mewa_files_object ON mewa_files(object_key) WHERE object_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS mewa_files_owner ON mewa_files(scope,owner_id);
  ALTER TABLE mewa_files ADD COLUMN IF NOT EXISTS reservation_until timestamptz NOT NULL DEFAULT now()+interval '1 hour';
  ALTER TABLE mewa_files ADD COLUMN IF NOT EXISTS claimed_at timestamptz;
  CREATE TABLE IF NOT EXISTS mewa_file_references (
    reference_key text PRIMARY KEY, scope text NOT NULL, id text NOT NULL,
    FOREIGN KEY(scope,id) REFERENCES mewa_files(scope,id) ON DELETE RESTRICT
  );
  ALTER TABLE mewa_file_references
    ADD COLUMN IF NOT EXISTS source_kind text GENERATED ALWAYS AS (CASE WHEN left(reference_key,1)='[' THEN reference_key::jsonb->>0 END) STORED,
    ADD COLUMN IF NOT EXISTS source_id text GENERATED ALWAYS AS (CASE WHEN left(reference_key,1)='[' THEN reference_key::jsonb->>1 END) STORED;
  CREATE INDEX IF NOT EXISTS mewa_file_references_source ON mewa_file_references(source_kind,source_id);
  CREATE INDEX IF NOT EXISTS mewa_file_references_file ON mewa_file_references(scope,id);
`;

/** Only live business references count; cleanup intents and user text do not. */
function fileReferencesSql(changed: boolean) { return `
  SELECT jsonb_build_array('message',id)::text AS reference_key,'attachments'::text AS scope,
    substring(payload->'attachment'->>'url' FROM '^/api/attachments/([a-f0-9]{32})$') AS id
    FROM mewa_messages WHERE ${changed ? 'cardinality($1::text[])>0 AND id=ANY($1::text[]) AND ' : ''}coalesce(payload->>'deletedAt','')='' AND payload->'attachment'->>'url' ~ '^/api/attachments/[a-f0-9]{32}$'
  UNION ALL
  SELECT jsonb_build_array('avatar',id)::text,
    CASE WHEN payload->>'avatar' LIKE '/api/auth/avatars/%' THEN 'avatars' ELSE 'attachments' END,
    substring(payload->>'avatar' FROM '^/api/(?:auth/avatars|attachments)/([a-f0-9]{32})$')
    FROM mewa_principals WHERE ${changed ? 'cardinality($2::text[])>0 AND id=ANY($2::text[]) AND ' : ''}payload->>'avatar' ~ '^/api/(auth/avatars|attachments)/[a-f0-9]{32}$'
  UNION ALL
  SELECT jsonb_build_array('workspace-file',agent_id,file->>'id')::text,'attachments',file->>'blobId'
    FROM mewa_agent_workspaces CROSS JOIN LATERAL jsonb_array_elements(coalesce(payload->'files','[]'::jsonb)) file
    WHERE ${changed ? 'cardinality($3::text[])>0 AND agent_id=ANY($3::text[]) AND ' : ''}file->>'blobId' ~ '^[a-f0-9]{32}$'
  UNION ALL
  SELECT jsonb_build_array('workspace-artifact',agent_id,artifact->>'id')::text,'attachments',artifact->>'blobId'
    FROM mewa_agent_workspaces CROSS JOIN LATERAL jsonb_array_elements(coalesce(payload->'artifacts','[]'::jsonb)) artifact
    WHERE ${changed ? 'cardinality($3::text[])>0 AND agent_id=ANY($3::text[]) AND ' : ''}artifact->>'blobId' ~ '^[a-f0-9]{32}$'
  UNION ALL
  SELECT jsonb_build_array('workspace-content',agent_id,item->>'id',item->'contentRef'->>'blobId')::text,'attachments',item->'contentRef'->>'blobId'
    FROM mewa_agent_workspaces CROSS JOIN LATERAL jsonb_array_elements(coalesce(payload->'files','[]'::jsonb)||coalesce(payload->'artifacts','[]'::jsonb)) item
    WHERE ${changed ? 'cardinality($3::text[])>0 AND agent_id=ANY($3::text[]) AND ' : ''}item->'contentRef'->>'blobId' ~ '^[a-f0-9]{32}$'
`; }
export const CURRENT_FILE_REFERENCES_SQL = fileReferencesSql(false);

export interface ChangedFileSources { messages: string[]; principals: string[]; workspaces: string[] }
export function changedFileSources(delta: DatabaseDelta): ChangedFileSources {
  const ids = (table: 'messages' | 'principals' | 'workspaces', key: 'id' | 'agent_id') => [...new Set([
    ...delta.tables[table].deletes.map(row => row[key]),
    ...delta.tables[table].upserts.map(row => (JSON.parse(row) as Record<string,string>)[key]),
  ])];
  return { messages: ids('messages','id'), principals: ids('principals','id'), workspaces: ids('workspaces','agent_id') };
}
/** The source tables and reference deletes both use their own indexed IDs. */
export const CHANGED_FILE_REFERENCES_SQL = fileReferencesSql(true);
const changedReferenceFilter = `(r.source_kind='message' AND r.source_id=ANY($1::text[]))
  OR (r.source_kind='avatar' AND r.source_id=ANY($2::text[]))
  OR (r.source_kind IN ('workspace-file','workspace-artifact','workspace-content') AND r.source_id=ANY($3::text[]))`;

/** Run after state row writes in the same transaction. FK + row locks fence GC. */
export async function reconcilePostgresFileReferences(client: PoolClient, existingCommittedState = false, changed?: ChangedFileSources) {
  if (changed && !changed.messages.length && !changed.principals.length && !changed.workspaces.length) return;
  const desired = changed ? CHANGED_FILE_REFERENCES_SQL : CURRENT_FILE_REFERENCES_SQL;
  const args = changed ? [changed.messages,changed.principals,changed.workspaces] : [];
  const locked = await client.query(`WITH desired AS (${desired})
    SELECT f.scope,f.id FROM mewa_files f JOIN desired d ON d.scope=f.scope AND d.id=f.id
    ORDER BY f.scope,f.id FOR KEY SHARE OF f`, args);
  const invalid = await client.query(`WITH desired AS (${desired})
    SELECT 1 FROM desired d LEFT JOIN mewa_files f ON f.scope=d.scope AND f.id=d.id
    WHERE f.id IS NULL OR (NOT $${args.length+1}::boolean AND f.reservation_until<=clock_timestamp()
      AND NOT EXISTS(SELECT 1 FROM mewa_file_references r WHERE r.scope=f.scope AND r.id=f.id)) LIMIT 1`, [...args,existingCommittedState]);
  if (invalid.rowCount) throw Object.assign(new Error("Referenced upload is missing or its reservation expired"), { code: "FILE_REFERENCE_UNAVAILABLE" });
  if (locked.rowCount) await client.query(`WITH desired AS (${desired})
    INSERT INTO mewa_file_references(reference_key,scope,id) SELECT reference_key,scope,id FROM desired
    ON CONFLICT(reference_key) DO UPDATE SET scope=EXCLUDED.scope,id=EXCLUDED.id
      WHERE (mewa_file_references.scope,mewa_file_references.id) IS DISTINCT FROM (EXCLUDED.scope,EXCLUDED.id)`, args);
  await client.query(`WITH desired AS (${desired})
    DELETE FROM mewa_file_references r WHERE ${changed ? `(${changedReferenceFilter}) AND` : ''}
      NOT EXISTS(SELECT 1 FROM desired d WHERE d.reference_key=r.reference_key AND d.scope=r.scope AND d.id=r.id)`, args);
  if (locked.rowCount) await client.query(`WITH desired AS (${desired})
    UPDATE mewa_files f SET claimed_at=clock_timestamp() FROM (SELECT DISTINCT scope,id FROM desired) d
    WHERE f.scope=d.scope AND f.id=d.id AND f.claimed_at IS NULL`, args);
}
