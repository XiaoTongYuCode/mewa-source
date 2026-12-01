import { createHash, randomUUID } from "node:crypto";
import type { PoolClient, QueryResult } from "pg";
import { appendStateOutbox } from "./state-outbox.js";
import { CHAT_QUERY_SCHEMA } from "./chat-queries.js";

/** Explicit short-window migration. Caller holds the application lease and a
 * transaction; normal API startup never creates extensions or the GIN index. */
export async function installMessageSearchIndex(client: PoolClient) {
  const version = "20261028_message_search_trigram_v1";
  const checksum = createHash("sha256").update(CHAT_QUERY_SCHEMA + version).digest("hex");
  await client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext('mewa-chat-queries-schema'))");
  await client.query(CHAT_QUERY_SCHEMA);
  await client.query(`CREATE TABLE IF NOT EXISTS mewa_schema_migrations (
    version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const existing = await client.query("SELECT checksum FROM mewa_schema_migrations WHERE version=$1", [version]);
  if (existing.rowCount && existing.rows[0].checksum !== checksum) throw new Error("Search migration checksum differs from its recorded version");
  // Extensions are database-wide, including when tests/tenants have separate schemas.
  await client.query("SELECT pg_advisory_xact_lock(hashtext(current_database()),hashtext('mewa-pg-trgm-extension'))");
  await client.query("CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public");
  const extension = await client.query("SELECT quote_ident(n.nspname) AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pg_trgm'");
  if (!extension.rowCount) throw new Error("Search extension is unavailable");
  // quote_ident comes from PostgreSQL; an existing non-public installation is valid.
  await client.query(`CREATE INDEX IF NOT EXISTS mewa_messages_search_trgm ON mewa_messages USING gin (search_text ${extension.rows[0].schema}.gin_trgm_ops)`);
  const verified = await client.query(`SELECT i.indisvalid AND i.indisready AND i.indrelid='mewa_messages'::regclass
      AND a.attname='search_text' AND am.amname='gin' AND op.opcname='gin_trgm_ops' AND i.indnkeyatts=1
      AND i.indpred IS NULL AS valid, pg_relation_size(i.indexrelid)::text AS bytes
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am am ON am.oid=c.relam
      JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0]
      JOIN pg_opclass op ON op.oid=i.indclass[0]
    WHERE i.indexrelid=to_regclass('mewa_messages_search_trgm')`);
  if (verified.rowCount !== 1 || verified.rows[0].valid !== true) throw new Error("Search index verification failed");
  await client.query("INSERT INTO mewa_schema_migrations(version,checksum) VALUES($1,$2) ON CONFLICT DO NOTHING", [version, checksum]);
  return { version, checksum, indexBytes: Number(verified.rows[0].bytes) };
}

export interface EvidenceAudit { count: number; bytes: number; inline: number; external: number; digest: string }
export interface BusinessTableAudit { table: string; count: number; digest: string }
export interface BusinessStateAudit { version: 1; tableCount: number; rowCount: number; tables: BusinessTableAudit[]; digest: string }
const derivedTables = ["mewa_state_outbox", "mewa_tool_result_bodies", "mewa_file_references", "mewa_schema_migrations", "mewa_state_manifests"];

/** Caller owns a repeatable-read transaction, or a transaction protected by the
 * writer lease with API, worker and other business writers stopped. The state
 * lease alone does not stop independent billing/task writers. Every current-
 * schema mewa_* ordinary table is covered except explicitly derived storage.
 *
 * PostgreSQL canonical JSONB text preserves bigint/numeric precision. SHA-256
 * and sorting happen in PG with bounded work_mem; only 16 row hashes at a time
 * cross the connection. Neither rows nor an unbounded hash list enter Node. */
export async function auditBusinessState(client: PoolClient): Promise<BusinessStateAudit> {
  await client.query("SET LOCAL TIME ZONE 'UTC'");
  await client.query("SET LOCAL DateStyle = 'ISO, YMD'");
  await client.query("SET LOCAL IntervalStyle = 'iso_8601'");
  await client.query("SET LOCAL bytea_output = 'hex'");
  await client.query("SET LOCAL extra_float_digits = 3");
  await client.query("SET LOCAL work_mem = '4MB'");
  const found = await client.query<{ table: string; qualified: string }>(`SELECT c.relname AS table,
      pg_catalog.format('%I.%I',n.nspname,c.relname) AS qualified
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=current_schema() AND c.relkind='r' AND left(c.relname,5)='mewa_'
      AND NOT (c.relname=ANY($1::text[])) ORDER BY c.relname COLLATE "C"`, [derivedTables]);
  const tables: BusinessTableAudit[] = [];
  let rowCount = 0;
  for (const table of found.rows) {
    let logical = "pg_catalog.to_jsonb(t)";
    if (table.table === "mewa_state_revision") logical += " - ARRAY['revision','updated_at']::text[]";
    else if (table.table === "mewa_messages") {
      const generated = await client.query<{ attname: string }>(`SELECT attname FROM pg_catalog.pg_attribute
        WHERE attrelid=$1::regclass AND attgenerated<>'' AND attname=ANY($2::text[]) ORDER BY attname COLLATE "C"`, [table.qualified, ["created_at", "search_text"]]);
      // An unexpected ordinary column with the same name is business data.
      // Only the migration's actual generated columns are derived storage.
      const names = generated.rows.map(row => row.attname).filter(name => name === "created_at" || name === "search_text");
      if (names.length) logical += ` - ARRAY[${names.map(name => `'${name}'`).join(",")}]::text[]`;
    }
    else if (table.table === "mewa_state_entries") logical = `CASE WHEN t.collection='agentResultArtifacts'
      THEN pg_catalog.jsonb_set(${logical},'{payload}',t.payload - ARRAY['text','body','length','legacySourceIds','legacySourceInvalid']::text[])
      ELSE ${logical} END`;
    const cursor = `business_audit_${randomUUID().replaceAll("-", "")}`;
    await client.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR
      SELECT row_hash FROM (SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to((${logical})::text,'UTF8')),'hex') AS row_hash
        FROM ${table.qualified} t) hashed ORDER BY row_hash COLLATE "C"`);
    const digest = createHash("sha256");
    let count = 0;
    try {
      while (true) {
        const batch = await client.query<{ row_hash: string }>(`FETCH FORWARD 16 FROM ${cursor}`);
        if (!batch.rowCount) break;
        for (const row of batch.rows) {
          if (!/^[a-f0-9]{64}$/.test(row.row_hash)) throw new Error("Business audit returned an invalid row hash");
          digest.update(row.row_hash + "\n"); count++;
        }
      }
    } finally { await client.query(`CLOSE ${cursor}`).catch(() => {}); }
    if (!Number.isSafeInteger(count) || !Number.isSafeInteger(rowCount + count)) throw new Error("Business audit row count exceeds the supported range");
    rowCount += count;
    tables.push({ table: table.table, count, digest: digest.digest("hex") });
  }
  return { version: 1, tableCount: tables.length, rowCount, tables,
    digest: createHash("sha256").update(JSON.stringify(tables)).digest("hex") };
}

/** Table names, counts and contents must match; no row data enters errors. */
export function assertBusinessStateUnchanged(before: BusinessStateAudit, after: BusinessStateAudit): void {
  if (before.version !== after.version || before.tableCount !== after.tableCount || before.rowCount !== after.rowCount
    || before.digest !== after.digest || JSON.stringify(before.tables) !== JSON.stringify(after.tables))
    throw new Error("Migration changed logical business state");
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, canonical(child)]));
  return value;
}

/** Caller owns a repeatable-read or writer transaction. Only summaries escape. */
export async function auditToolEvidence(client: PoolClient): Promise<EvidenceAudit> {
  let after: string | null = null, count = 0, bytes = 0, inline = 0, external = 0;
  const digest = createHash("sha256");
  const bodyTable = !!(await client.query("SELECT to_regclass('mewa_tool_result_bodies') AS table_name")).rows[0].table_name;
  while (true) {
    const batch: QueryResult = await client.query(`SELECT e.key,e.payload${bodyTable ? ",b.text AS body_text,b.sha256,b.byte_length,b.utf16_length,b.length" : ""}
      FROM mewa_state_entries e ${bodyTable ? `LEFT JOIN mewa_tool_result_bodies b
        ON b.id=e.payload->>'id' AND b.content_version=e.payload->>'contentVersion'
          AND b.owner_id=e.payload->>'ownerId' AND b.agent_id=e.payload->>'agentId' AND b.conversation_id=e.payload->>'conversationId'` : ""}
      WHERE e.collection='agentResultArtifacts' AND ($1::text IS NULL OR e.key>$1) ORDER BY e.key LIMIT 16`, [after]);
    if (!batch.rowCount) break;
    for (const row of batch.rows) {
      const item = row.payload, isInline = typeof item.text === "string", hasBody = item.body?.storage === "postgres";
      const text = hasBody ? row.body_text : item.text;
      if (typeof text !== "string") throw new Error("Evidence audit found a missing body");
      const hash = createHash("sha256").update(text).digest("hex"), byteLength = Buffer.byteLength(text);
      if (hasBody && (hash !== item.body.sha256 || hash !== row.sha256 || byteLength !== Number(row.byte_length) || byteLength !== item.body.byteLength || text.length !== Number(row.utf16_length) || text.length !== item.body.utf16Length || Array.from(text).length !== Number(row.length) || Number(row.length) !== item.length || isInline && item.text !== text)) throw new Error("Evidence audit found inconsistent bytes or metadata");
      const { text: _text, body: _body, legacySourceIds: _ids, legacySourceInvalid: _invalid, length: _length, ...provenance } = item;
      digest.update(JSON.stringify([row.key, canonical(provenance), hash, byteLength]) + "\n");
      count++; bytes += byteLength; if (hasBody) external++; else inline++;
      after = row.key;
    }
  }
  return { count, bytes, inline, external, digest: digest.digest("hex") };
}

/** The old file store cannot maintain this derived FK index. Clear it only in
 * the verified rollback transaction; current-runtime startup rebuilds it from
 * committed message/avatar/workspace rows before enabling file collection. */
async function clearRollbackFileReferences(client: PoolClient): Promise<void> {
  const existing = await client.query("SELECT to_regclass('mewa_file_references') AS relation");
  if (existing.rows[0]?.relation) await client.query("DELETE FROM mewa_file_references");
}

/** Requires the application lease and a transaction, including the caller's
 * business-state comparison. Stop every writer before restoring the old build. */
export async function restoreInlineEvidence(client: PoolClient): Promise<EvidenceAudit> {
  const current = await client.query("SELECT revision FROM mewa_state_revision WHERE singleton FOR UPDATE");
  const before = await auditToolEvidence(client);
  if (!before.external) {
    await clearRollbackFileReferences(client);
    return before;
  }
  let after: string | null = null;
  while (true) {
    const batch: QueryResult = await client.query(`SELECT e.key,e.payload,b.text FROM mewa_state_entries e JOIN mewa_tool_result_bodies b
      ON b.id=e.payload->>'id' AND b.content_version=e.payload->>'contentVersion'
      WHERE e.collection='agentResultArtifacts' AND e.payload->'body'->>'storage'='postgres'
        AND ($1::text IS NULL OR e.key>$1) ORDER BY e.key LIMIT 16`, [after]);
    if (!batch.rowCount) break;
    for (const row of batch.rows) {
      const { body: _body, legacySourceIds: _ids, legacySourceInvalid: _invalid, ...item } = row.payload;
      await client.query("UPDATE mewa_state_entries SET payload=$1::jsonb WHERE collection='agentResultArtifacts' AND key=$2", [JSON.stringify({ ...item, text: row.text }), row.key]);
      after = row.key;
    }
  }
  const restored = await auditToolEvidence(client);
  if (restored.digest !== before.digest || restored.count !== before.count || restored.bytes !== before.bytes || restored.external) throw new Error("Evidence rollback readback failed");
  const revision = Number(current.rows[0]?.revision) + 1;
  if (!Number.isSafeInteger(revision)) throw new Error("Evidence rollback revision is invalid");
  await client.query("UPDATE mewa_state_revision SET revision=$1,updated_at=now() WHERE singleton", [revision]);
  await appendStateOutbox(client, revision, ["state"]);
  await clearRollbackFileReferences(client);
  return restored;
}
