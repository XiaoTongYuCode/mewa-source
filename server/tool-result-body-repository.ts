import { createHash } from "node:crypto";
import { Pool, type PoolClient, type QueryResult } from "pg";
import type { DatabaseRowDelta } from "./database-projection.js";
import type { AgentResultArtifact } from "./agent-result-store.js";
import { externalResultMetadata, toolResultBody, type ToolResultBodyReader, type ToolResultBodyWrite } from "./tool-result-bodies.js";

export const TOOL_RESULT_BODY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS mewa_tool_result_bodies (
    id text NOT NULL, content_version text NOT NULL,
    owner_id text NOT NULL, agent_id text NOT NULL, conversation_id text NOT NULL,
    text text NOT NULL, sha256 text NOT NULL, length bigint NOT NULL,
    byte_length bigint NOT NULL, utf16_length bigint NOT NULL,
    PRIMARY KEY(id,content_version)
  );
  CREATE INDEX IF NOT EXISTS mewa_result_metadata_body ON mewa_state_entries((payload->>'id'),(payload->>'contentVersion')) WHERE collection='agentResultArtifacts';
`;

/** The enclosing state CAS transaction owns both evidence and its metadata. */
export async function writeToolResultBodies(client: PoolClient, bodies: readonly ToolResultBodyWrite[]) {
  for (const item of bodies) {
    const actual = toolResultBody(item, item.text);
    if (item.body.storage !== "postgres" || actual.body.sha256 !== item.body.sha256 || actual.body.byteLength !== item.body.byteLength || actual.body.utf16Length !== item.body.utf16Length || actual.length !== item.length) throw new Error("Tool result body integrity check failed");
    await client.query(`INSERT INTO mewa_tool_result_bodies(id,content_version,owner_id,agent_id,conversation_id,text,sha256,length,byte_length,utf16_length)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
    [item.id,item.contentVersion,item.ownerId,item.agentId,item.conversationId,item.text,item.body.sha256,item.length,item.body.byteLength,item.body.utf16Length]);
    const existing = (await client.query(`SELECT owner_id,agent_id,conversation_id,sha256,length,byte_length,utf16_length
      FROM mewa_tool_result_bodies WHERE id=$1 AND content_version=$2`, [item.id,item.contentVersion])).rows[0];
    if (!existing || existing.owner_id !== item.ownerId || existing.agent_id !== item.agentId || existing.conversation_id !== item.conversationId
      || existing.sha256 !== item.body.sha256 || Number(existing.length) !== item.length || Number(existing.byte_length) !== item.body.byteLength || Number(existing.utf16_length) !== item.body.utf16Length)
      throw new Error("Immutable tool result body conflict");
  }
}

export interface ChangedToolResultReferences { keys: string[]; ids: string[] }
/** Capture old IDs before row writes: a key may be removed or change body identity. */
export async function changedToolResultReferences(client: PoolClient, entries: DatabaseRowDelta, bodies: readonly ToolResultBodyWrite[]): Promise<ChangedToolResultReferences> {
  const upserts = entries.upserts.map(row => JSON.parse(row) as { collection: string; key: string; payload: { id: string } }).filter(row => row.collection === 'agentResultArtifacts');
  const keys = [...new Set([...entries.deletes.filter(row => row.collection === 'agentResultArtifacts').map(row => row.key), ...upserts.map(row => row.key)])];
  const ids = new Set([...bodies.map(row => row.id), ...upserts.map(row => row.payload.id)]);
  if (keys.length) {
    const old = await client.query(`SELECT payload->>'id' AS id FROM mewa_state_entries WHERE collection='agentResultArtifacts' AND key=ANY($1::text[])`, [keys]);
    for (const row of old.rows) if (row.id) ids.add(row.id);
  }
  return { keys, ids: [...ids] };
}

/** Fail before COMMIT if metadata would refer to missing or differently scoped evidence. */
export async function reconcileToolResultBodies(client: PoolClient, changed?: ChangedToolResultReferences) {
  if (changed && !changed.keys.length && !changed.ids.length) return;
  if (!changed || changed.keys.length) {
  const missing = await client.query(`SELECT 1 FROM mewa_state_entries e
    LEFT JOIN mewa_tool_result_bodies b ON b.id=e.payload->>'id' AND b.content_version=e.payload->>'contentVersion'
      AND b.owner_id=e.payload->>'ownerId' AND b.agent_id=e.payload->>'agentId' AND b.conversation_id=e.payload->>'conversationId'
      AND b.sha256=e.payload->'body'->>'sha256' AND b.length=(e.payload->>'length')::bigint
      AND b.byte_length=(e.payload->'body'->>'byteLength')::bigint AND b.utf16_length=(e.payload->'body'->>'utf16Length')::bigint
    WHERE e.collection='agentResultArtifacts' ${changed ? 'AND e.key=ANY($1::text[])' : ''} AND e.payload->'body'->>'storage'='postgres' AND b.id IS NULL LIMIT 1`, changed ? [changed.keys] : []);
  if (missing.rowCount) throw new Error("Tool result metadata references unavailable evidence");
  }
  if (!changed || changed.ids.length) await client.query(`DELETE FROM mewa_tool_result_bodies b WHERE ${changed ? 'b.id=ANY($1::text[]) AND' : ''} NOT EXISTS (
    SELECT 1 FROM mewa_state_entries e WHERE e.collection='agentResultArtifacts'
      AND e.payload->>'id'=b.id AND e.payload->>'contentVersion'=b.content_version)`, changed ? [changed.ids] : []);
}

/** Explicit migration only. Each batch is bounded and every copied body is read back and hashed before old text is removed. */
export async function migrateToolResultBodies(client: PoolClient) {
  let after: string | null = null, count = 0, bytes = 0;
  while (true) {
    const batch: QueryResult<{ key: string; payload: AgentResultArtifact }> = await client.query(`SELECT key,payload FROM mewa_state_entries
      WHERE collection='agentResultArtifacts' AND payload ? 'text' AND ($1::text IS NULL OR key>$1) ORDER BY key LIMIT 16`, [after]);
    if (!batch.rowCount) break;
    for (const row of batch.rows) {
      const item = row.payload as AgentResultArtifact;
      if (typeof item.text !== "string") throw new Error("Legacy tool result body is invalid");
      const body = toolResultBody(item, item.text);
      await writeToolResultBodies(client, [body]);
      const copied = (await client.query("SELECT text FROM mewa_tool_result_bodies WHERE id=$1 AND content_version=$2", [item.id,item.contentVersion])).rows[0]?.text;
      if (typeof copied !== "string" || createHash("sha256").update(copied).digest("hex") !== body.body.sha256 || Buffer.byteLength(copied) !== body.body.byteLength || copied.length !== body.body.utf16Length)
        throw new Error("Migrated tool result body readback failed");
      await client.query("UPDATE mewa_state_entries SET payload=$1::jsonb WHERE collection='agentResultArtifacts' AND key=$2", [JSON.stringify(externalResultMetadata(item, body)),row.key]);
      after = row.key; count++; bytes += body.body.byteLength;
    }
  }
  await reconcileToolResultBodies(client);
  return { count, bytes };
}

/** Independent bounded read pool: large evidence reads cannot occupy the command worker queue. */
export function createToolResultBodyReader(options: string | { pool: Pool }): ToolResultBodyReader & { close(): Promise<void> } {
  const ownPool = typeof options === "string";
  const pool = ownPool ? new Pool({ connectionString: options, max: 4, connectionTimeoutMillis: 5_000, statement_timeout: 10_000, application_name: "mewa-tool-result-reader" }) : options.pool;
  if (ownPool) pool.on("error", () => console.error("Mewa tool result reader connection failed"));
  return {
    async read(scope,id,contentVersion,offset,limit) {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 6000) throw new Error("Invalid tool result page");
      // PostgreSQL substring uses Unicode code points, matching Array.from(text).
      const result = await pool.query(`SELECT substring(text FROM $6::integer+1 FOR $7::integer) AS content,length,sha256
        FROM mewa_tool_result_bodies WHERE id=$1 AND content_version=$2 AND owner_id=$3 AND agent_id=$4 AND conversation_id=$5`,
      [id,contentVersion,scope.ownerId,scope.agentId,scope.conversationId,offset,limit]);
      const row = result.rows[0];
      return row ? { content: row.content as string, length: Number(row.length), sha256: row.sha256 as string } : undefined;
    },
    close: () => ownPool ? pool.end() : Promise.resolve(),
  };
}
