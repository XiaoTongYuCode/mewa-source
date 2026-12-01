import { createWorkspaceContentReader } from './workspace-file-content.js';
import type { ManagedObjectStorage } from './oss-object-storage.js';
import { isCommittedStateDelta } from './committed-state.js';
import { Pool, type PoolClient } from "pg";
import type { Database } from "./seed.js";
import { importPostgresFileRows, type ImportedPostgresFile } from "./postgres-files.js";
import { captureDatabaseProjection, diffDatabaseProjection, databaseTableNames, databaseTables,
  validateDatabase, type JsonRecord, type StateRow, type DatabaseDelta, type DatabaseProjectionSnapshot } from "./database-projection.js";
import { applyRowDelta, reconcileRows } from "./database-row-repository.js";
import { TOOL_RESULT_BODY_SCHEMA, migrateToolResultBodies, writeToolResultBodies, reconcileToolResultBodies, changedToolResultReferences } from "./tool-result-body-repository.js";
import type { ToolResultBodyWrite } from "./tool-result-bodies.js";
import { STATE_OUTBOX_SCHEMA, appendStateOutbox } from "./state-outbox.js";
import { POSTGRES_FILE_SCHEMA, reconcilePostgresFileReferences, changedFileSources } from "./postgres-file-references.js";
import { postgresPoolSize } from "./postgres-pool-config.js";
import { STATE_MANIFEST_SCHEMA, appendStateManifest, hasNormalizedStateManifest, readStateManifestDelta } from "./state-manifest.js";
import type { StateReadResult } from "./committed-state.js";

export { validateDatabase } from "./database-projection.js";

export interface DatabasePoolMetrics { total: number; idle: number; waiting: number }
/** The application store never reads or writes a local state file. */
export interface DatabaseStore {
  poolMetrics(): DatabasePoolMetrics;
  load(): Promise<Database | null>;
  /** Call under the coordinator lease. Undefined means the snapshot is unchanged. */
  loadIfChanged(revision: number | null): Promise<Database | null | undefined>;
  /** Fresh MVCC snapshot, carrying only changed rows when the manifest is complete. */
  readChanges(revision: number | null): Promise<StateReadResult>;
  /** The caller must supply the revision it loaded, not its new revision. */
  save(database: Database, expectedRevision: number | null, resultBodies?: readonly ToolResultBodyWrite[]): Promise<void>;
  /** Applies a delta captured from the accepted revision. The caller must first
   * normalize legacy physical keys with an explicit full save, as the bridge does. */
  saveDelta(delta: DatabaseDelta, resultBodies?: readonly ToolResultBodyWrite[]): Promise<void>;
  /** Explicit startup migration; caller holds the application lease. */
  migrateResultBodies(): Promise<{ count: number; bytes: number }>;
  initializeFileReferences(): Promise<void>;
  /** Imports are intentionally explicit and never replace existing PostgreSQL data. */
  importDatabase(database: Database, files?: ImportedPostgresFile[]): Promise<void>;
  /** A schema-scoped, cross-instance lock for reloading and mutating shared state. */
  acquireLease(): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export class DatabaseConflictError extends Error {
  readonly code = "DATABASE_REVISION_CONFLICT";
  constructor(readonly expectedRevision: number | null, readonly actualRevision: number | null) {
    super("Mewa database changed in another process; reload before applying this change");
    this.name = "DatabaseConflictError";
  }
}

function assignOwn(record: JsonRecord, key: string, value: unknown) {
  Object.defineProperty(record, key, { value, configurable: true, enumerable: true, writable: true });
}

const schema = `
  CREATE TABLE IF NOT EXISTS mewa_state_revision (
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
    revision bigint NOT NULL CHECK(revision >= 0),
    attributes jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS mewa_principals (
    id text PRIMARY KEY, kind text NOT NULL CHECK(kind IN ('human','agent')),
    owner_id text, name text NOT NULL, position integer NOT NULL, payload jsonb NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mewa_principals_owner ON mewa_principals(owner_id);
  CREATE TABLE IF NOT EXISTS mewa_conversations (
    id text PRIMARY KEY, kind text NOT NULL CHECK(kind IN ('direct','group')),
    owner_id text, position integer NOT NULL, payload jsonb NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mewa_conversation_members (
    conversation_id text NOT NULL, principal_id text NOT NULL, position integer NOT NULL,
    PRIMARY KEY(conversation_id, principal_id)
  );
  CREATE INDEX IF NOT EXISTS mewa_conversation_members_principal ON mewa_conversation_members(principal_id);
  CREATE TABLE IF NOT EXISTS mewa_messages (
    id text PRIMARY KEY, conversation_id text NOT NULL, sender_id text NOT NULL,
    text text NOT NULL, position integer NOT NULL, payload jsonb NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mewa_messages_conversation ON mewa_messages(conversation_id, position);
  CREATE TABLE IF NOT EXISTS mewa_accounts (
    email text PRIMARY KEY, id text NOT NULL UNIQUE, google_sub text UNIQUE, payload jsonb NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mewa_agent_workspaces (agent_id text PRIMARY KEY, payload jsonb NOT NULL);
  CREATE TABLE IF NOT EXISTS mewa_friendships (
    actor_id text NOT NULL, friend_id text NOT NULL, position integer NOT NULL,
    PRIMARY KEY(actor_id, friend_id)
  );
  CREATE TABLE IF NOT EXISTS mewa_state_entries (
    collection text NOT NULL, key text NOT NULL, position integer NOT NULL, payload jsonb NOT NULL,
    PRIMARY KEY(collection, key)
  );
`;

async function loadDatabase(client: PoolClient, externalResultBodies: boolean, contents: ReturnType<typeof createWorkspaceContentReader>): Promise<Database | null> {
  // One SQL statement gives every table the same MVCC snapshot and avoids
  // a round trip per collection on a remotely hosted PostgreSQL database.
  const result = await client.query(`SELECT revision,attributes,
    (SELECT coalesce(jsonb_agg(payload ORDER BY position,id),'[]'::jsonb) FROM mewa_principals) AS principals,
    (SELECT coalesce(jsonb_agg(payload ORDER BY position,id),'[]'::jsonb) FROM mewa_conversations) AS conversations,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('conversation_id',conversation_id,'principal_id',principal_id) ORDER BY conversation_id,position),'[]'::jsonb) FROM mewa_conversation_members) AS members,
    (SELECT coalesce(jsonb_agg(payload ORDER BY position,id),'[]'::jsonb) FROM mewa_messages) AS messages,
    (SELECT coalesce(jsonb_object_agg(email,payload),'{}'::jsonb) FROM mewa_accounts) AS accounts,
    (SELECT coalesce(jsonb_object_agg(agent_id,payload),'{}'::jsonb) FROM mewa_agent_workspaces) AS workspaces,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('actor_id',actor_id,'friend_id',friend_id) ORDER BY actor_id,position),'[]'::jsonb) FROM mewa_friendships) AS friendships,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('collection',e.collection,'key',e.key,'position',e.position,'payload',
      CASE WHEN NOT $1::boolean AND e.collection='agentResultArtifacts' AND e.payload->'body'->>'storage'='postgres'
        THEN e.payload || jsonb_build_object('text',b.text) ELSE e.payload END) ORDER BY e.collection,e.position,e.key),'[]'::jsonb)
      FROM mewa_state_entries e LEFT JOIN mewa_tool_result_bodies b ON NOT $1::boolean AND e.collection='agentResultArtifacts'
        AND b.id=e.payload->>'id' AND b.content_version=e.payload->>'contentVersion') AS entries
    FROM mewa_state_revision WHERE singleton`, [externalResultBodies]);
  if (!result.rowCount) return null;
  const row = result.rows[0];
  const attributes = row.attributes as JsonRecord;
  const database = { ...attributes, revision: Number(row.revision), principals: row.principals, messages: row.messages } as unknown as Database;
  database.conversations = row.conversations.map((chat: JsonRecord) => ({ ...chat, memberIds: [] }));
  const chatById = new Map(database.conversations.map(chat => [chat.id, chat]));
  for (const member of row.members) chatById.get(member.conversation_id)?.memberIds.push(member.principal_id);
  database.friendsByActor = Object.fromEntries((attributes.friendsByActor as string[]).map(id => [id, []]));
  for (const friend of row.friendships) (database.friendsByActor[friend.actor_id] ??= []).push(friend.friend_id);
  if (attributes.auth !== undefined) database.auth = { accounts: row.accounts, sessions: {}, challenges: {}, limits: {} };
  if (attributes.agentWorkspaces !== undefined) database.agentWorkspaces = row.workspaces;
  for (const entry of row.entries as StateRow[]) {
    const [section, field] = entry.collection.split(".");
    const target = (field ? (database as unknown as JsonRecord)[section] as JsonRecord : database as unknown as JsonRecord);
    const key = field ?? section;
    if (Array.isArray(target[key])) (target[key] as unknown[]).push(entry.payload);
    else assignOwn(target[key] as JsonRecord, entry.key, entry.payload);
  }
  for (const workspace of Object.values(database.agentWorkspaces ?? {})) await contents.hydrate(client, workspace);
  validateDatabase(database);
  return database;
}

export async function createPostgresDatabaseStore(options: { pool?: Pool; connectionString?: string; externalResultBodies?: boolean; validateFileReferences?: boolean; objectStorage?: ManagedObjectStorage } = {}): Promise<DatabaseStore> {
  if (!options.pool && !options.connectionString?.trim()) throw new Error("MEWA_DATABASE_URL is required for PostgreSQL application storage");
  const ownPool = !options.pool;
  const pool = options.pool ?? new Pool({ connectionString: options.connectionString, max: postgresPoolSize(process.env,"MEWA_STATE_POOL_MAX",2,2), connectionTimeoutMillis: 15000, statement_timeout: 15000, application_name: "mewa-state" });
  if (ownPool) pool.on("error", () => console.error("Mewa application database connection error"));
  let setup: PoolClient;
  try { setup = await pool.connect(); }
  catch (error) { if (ownPool) await pool.end(); throw error; }
  try {
    await setup.query("BEGIN");
    await setup.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('mewa-primary-schema'))");
    await setup.query(schema);
    await setup.query(TOOL_RESULT_BODY_SCHEMA);
    await setup.query(STATE_OUTBOX_SCHEMA);
    await setup.query(STATE_MANIFEST_SCHEMA);
    if (options.validateFileReferences) {
      // File-store processes initialize this shared schema independently.
      await setup.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('mewa-files-schema'))");
      await setup.query(POSTGRES_FILE_SCHEMA);
    }
    await setup.query("COMMIT");
  } catch (error) {
    await setup.query("ROLLBACK").catch(() => {});
    setup.release();
    if (ownPool) await pool.end();
    throw error;
  }
  setup.release();
  const contents = createWorkspaceContentReader(options.objectStorage);
  let closed = false;
  let baseline: DatabaseProjectionSnapshot | undefined;
  const leases = new Set<() => Promise<void>>();
  const connected = async <T>(work: (client: PoolClient) => Promise<T>): Promise<T> => {
    if (closed) throw new Error("Mewa application database store is closed");
    const client = await pool.connect();
    try { return await work(client); } finally { client.release(); }
  };
  const save = async (database: Database, expectedRevision: number | null, resultBodies: readonly ToolResultBodyWrite[] = [], importedFiles: ImportedPostgresFile[] = []) => {
    validateDatabase(database);
    if (expectedRevision !== null && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) throw new Error("Invalid expected database revision");
    const revision = database.revision ?? 0;
    if (expectedRevision !== null && revision !== expectedRevision + 1) throw new Error("Mewa database revision must advance exactly once per commit");
    const projection = captureDatabaseProjection(database);
    const delta = baseline?.revision === expectedRevision ? diffDatabaseProjection(baseline, projection) : undefined;
    await connected(async client => {
      await client.query("BEGIN");
      try {
        // The metadata row serializes writers; the predicate also refuses stale snapshots.
        let accepted;
        if (expectedRevision === null) accepted = await client.query("INSERT INTO mewa_state_revision(singleton, revision, attributes) VALUES(true,$1,$2::jsonb) ON CONFLICT DO NOTHING RETURNING revision", [revision, projection.attributes]);
        else accepted = await client.query("UPDATE mewa_state_revision SET revision=$1,attributes=$2::jsonb,updated_at=now() WHERE singleton AND revision=$3 RETURNING revision", [revision, projection.attributes, expectedRevision]);
        if (!accepted.rowCount) {
          const current = await client.query("SELECT revision FROM mewa_state_revision WHERE singleton");
          throw new DatabaseConflictError(expectedRevision, current.rowCount ? Number(current.rows[0].revision) : null);
        }
        if (importedFiles.length) await importPostgresFileRows(client, importedFiles);
        const changedResults = delta ? await changedToolResultReferences(client, delta.tables.entries, resultBodies) : undefined;
        await writeToolResultBodies(client, resultBodies);
        for (const key of databaseTableNames) {
          if (delta) await applyRowDelta(client, databaseTables[key], delta.tables[key]);
          else await reconcileRows(client, databaseTables[key], projection.tables[key]);
        }
        await reconcileToolResultBodies(client, changedResults);
        if (options.validateFileReferences) await reconcilePostgresFileReferences(client, false, delta ? changedFileSources(delta) : undefined);
        await appendStateOutbox(client, revision, ["state"]);
        await appendStateManifest(client, revision, delta);
        await client.query("COMMIT");
        baseline = projection;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    });
  };
  return {
    poolMetrics: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
    async loadIfChanged(this: DatabaseStore, revision) {
      const current = await connected(client => client.query("SELECT revision FROM mewa_state_revision WHERE singleton"));
      if (!current.rowCount) return null;
      if (revision !== null && Number(current.rows[0].revision) === revision) return undefined;
      return this.load();
    },
    async load() {
      baseline = undefined;
      return connected(client => loadDatabase(client, options.externalResultBodies ?? false, contents));
    },
    async readChanges(revision) {
      if (revision !== null && (!Number.isSafeInteger(revision) || revision < 0)) throw new Error("Invalid committed state revision");
      return connected(async client => {
        // This statement is the freshness point when nothing changed. A changed
        // head is reread inside RR; never attach this outside revision to rows.
        const head = await client.query("SELECT revision FROM mewa_state_revision WHERE singleton");
        if (!head.rowCount) return null;
        const observed = Number(head.rows[0].revision);
        if (!Number.isSafeInteger(observed) || observed < 0 || (revision !== null && observed < revision)) throw new Error("Committed database revision regressed");
        if (observed === revision) return undefined;
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        try {
          const current = await client.query("SELECT revision,attributes FROM mewa_state_revision WHERE singleton");
          let fresh: StateReadResult;
          if (!current.rowCount) fresh = null;
          else {
            const target = Number(current.rows[0].revision);
            if (!Number.isSafeInteger(target) || target < 0 || (revision !== null && target < revision)) throw new Error("Committed database revision regressed");
            if (target === revision) fresh = undefined;
            else {
              fresh = revision === null ? undefined : await readStateManifestDelta(client, revision, target, current.rows[0].attributes, options.externalResultBodies ?? false);
              if (!fresh) {
                const database = await loadDatabase(client, options.externalResultBodies ?? false, contents);
                fresh = database && await hasNormalizedStateManifest(client, target)
                  ? { kind: "full", revision: target, database, normalized: true } : database;
              }
            }
          }
          if (isCommittedStateDelta(fresh) && fresh.delta.tables.workspaces.upserts.length) {
            const upserts: string[] = [];
            for (const json of fresh.delta.tables.workspaces.upserts) {
              const row = JSON.parse(json);
              await contents.hydrate(client, row.payload);
              upserts.push(JSON.stringify(row));
            }
            fresh = { ...fresh, delta: { ...fresh.delta, tables: { ...fresh.delta.tables, workspaces: { ...fresh.delta.tables.workspaces, upserts } } } };
          }
          await client.query("COMMIT");
          if (fresh !== undefined) baseline = undefined;
          return fresh;
        } catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
      });
    },
    save,
    async saveDelta(delta, resultBodies = []) {
      if (!Number.isSafeInteger(delta.expectedRevision) || delta.expectedRevision < 0 || !Number.isSafeInteger(delta.revision) || delta.revision !== delta.expectedRevision + 1)
        throw new Error("Invalid database delta revision");
      await connected(async client => {
        await client.query("BEGIN");
        try {
          const accepted = await client.query("UPDATE mewa_state_revision SET revision=$1,attributes=$2::jsonb,updated_at=now() WHERE singleton AND revision=$3 RETURNING revision", [delta.revision, delta.attributes, delta.expectedRevision]);
          if (!accepted.rowCount) {
            const current = await client.query("SELECT revision FROM mewa_state_revision WHERE singleton");
            throw new DatabaseConflictError(delta.expectedRevision, current.rowCount ? Number(current.rows[0].revision) : null);
          }
          if (!await hasNormalizedStateManifest(client, delta.expectedRevision))
            throw Object.assign(new Error("Database projection requires a full normalization save"), { code: "DATABASE_PROJECTION_REQUIRED" });
          const changedResults = await changedToolResultReferences(client, delta.tables.entries, resultBodies);
          await writeToolResultBodies(client, resultBodies);
          for (const key of databaseTableNames) await applyRowDelta(client, databaseTables[key], delta.tables[key]);
          await reconcileToolResultBodies(client, changedResults);
          if (options.validateFileReferences) await reconcilePostgresFileReferences(client, false, changedFileSources(delta));
          await appendStateOutbox(client, delta.revision, ["state"]);
          await appendStateManifest(client, delta.revision, delta);
          await client.query("COMMIT");
          baseline = undefined;
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        }
      });
    },
    async migrateResultBodies() {
      return connected(async client => {
        await client.query("BEGIN");
        try {
          const current = await client.query("SELECT revision FROM mewa_state_revision WHERE singleton FOR UPDATE");
          const migrated = await migrateToolResultBodies(client);
          if (migrated.count && current.rowCount) {
            const revision = Number(current.rows[0].revision) + 1;
            await client.query("UPDATE mewa_state_revision SET revision=$1,updated_at=now() WHERE singleton", [revision]);
            await appendStateOutbox(client, revision, ["state"]);
            await appendStateManifest(client, revision, undefined, await hasNormalizedStateManifest(client, revision - 1));
          }
          await client.query("COMMIT"); baseline = undefined; return migrated;
        } catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
      });
    },
    async initializeFileReferences() {
      if (!options.validateFileReferences) return;
      await connected(async client => {
        await client.query("BEGIN");
        try { await reconcilePostgresFileReferences(client, true); await client.query("COMMIT"); }
        catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
      });
    },
    importDatabase: (database, files = []) => save(database, null, [], files),
    async acquireLease() {
      if (closed) throw new Error("Mewa application database store is closed");
      const client = await pool.connect();
      try {
        if (closed) throw new Error("Mewa application database store is closed");
        // This session stays checked out until release, so another pool borrower
        // cannot inherit a lock. PostgreSQL releases it automatically on disconnect.
        await client.query("SELECT set_config('statement_timeout','30000',false)");
        await client.query("SELECT pg_advisory_lock(hashtext(current_schema()), hashtext('mewa-application-state'))");
      } catch (error) { client.release(true); throw error; }
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        leases.delete(release);
        try {
          await client.query("SELECT pg_advisory_unlock(hashtext(current_schema()), hashtext('mewa-application-state'))");
          await client.query("SELECT set_config('statement_timeout','15000',false)");
          client.release();
        } catch (error) { client.release(true); throw error; }
      };
      leases.add(release);
      if (closed) { await release(); throw new Error("Mewa application database store is closed"); }
      return release;
    },
    async close() {
      if (closed) return;
      closed = true;
      await Promise.allSettled([...leases].map(release => release()));
      if (ownPool) await pool.end();
    },
  };
}
