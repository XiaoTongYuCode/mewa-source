import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createPostgresFileStoreFactory } from './postgres-files.js';
import { createPostgresDatabaseStore } from './database-store.js';
import { createSeed } from './seed.js';
import { createDefaultAgentIdentity } from './agent-identity.js';
import { persistWorkspaceFileContent, saveGeneratedFile } from './generated-file-storage.js';
import { configuredManagedObjectStorage, type ManagedObjectStorage } from './oss-object-storage.js';
import { applyCommittedDelta, isCommittedStateDelta } from './committed-state.js';
import type { StoredWorkspace } from './agent-workspace.js';

const url = process.env.MEWA_TEST_DATABASE_URL;
async function fixture(t: test.TestContext) {
  const admin = new Pool({ connectionString: url });
  const schema = `oss_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(url!); scoped.searchParams.set('options', `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: scoped.href });
  const data = new Map<string, Buffer>();
  const storage: ManagedObjectStorage = { storeId: 'oss://oss-cn-beijing/test', prefix: 'mewa/test', client: {
    async put(key, bytes, options) { assert.equal(options?.headers['x-oss-object-acl'], 'private'); data.set(key, Buffer.from(bytes)); },
    async get(key) { return { content: data.get(key) }; }, async delete(key) { data.delete(key); },
  } };
  const db = await createPostgresDatabaseStore({ pool, validateFileReferences: true, objectStorage: storage });
  const factory = await createPostgresFileStoreFactory({ pool, objectStorage: storage });
  const store = factory('attachments', { directory: 'unused' });
  t.after(async () => { await factory.close(); await db.close(); await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  return { pool, storage, data, db, factory, store };
}
const attachment = (text = 'private image/file') => ({ name: 'private.txt', type: 'file' as const, url: `data:text/plain;base64,${Buffer.from(text).toString('base64')}` });

test('OSS uploads keep SQL metadata only, survive restart, reject corrupt bytes and recover quota/orphans', { skip: !url }, async t => {
  const f = await fixture(t);
  const saved = await f.store.save(attachment(), 'me');
  const row = (await f.pool.query('SELECT data,object_key FROM mewa_files WHERE id=$1', [saved.id])).rows[0];
  assert.equal(row.data, null); assert.equal(f.data.size, 1);
  assert.equal((await f.store.read(saved.id)).data.toString(), 'private image/file');
  const restarted = await createPostgresFileStoreFactory({ pool: f.pool, objectStorage: f.storage }); t.after(() => restarted.close());
  assert.equal((await restarted('attachments', { directory: 'unused' }).read(saved.id)).data.toString(), 'private image/file');
  f.data.set(row.object_key, Buffer.from('corrupt'));
  await assert.rejects(async () => await f.store.read(saved.id), { code: 'FILE_STORAGE_UNAVAILABLE' });
  f.data.set(row.object_key, Buffer.from('private image/file'));
  const database = createSeed(); database.revision = 0; database.messages[0].attachment = saved.attachment;
  await f.db.save(database, null);
  await f.store.discard(saved.id);
  assert.equal((await f.store.read(saved.id)).bytes, saved.bytes);
  delete database.messages[0].attachment; database.revision++;
  await f.db.save(database, 0);
  await f.factory.collectGarbage();
  assert.equal((await f.store.usage('me')).files, 0);
  await f.pool.query("UPDATE mewa_file_objects SET reservation_until=now()-interval '1 second'");
  await f.factory.collectGarbage();
  assert.equal(f.data.size, 0);
});

test('migration preserves historical URLs and bytes, is resumable, and restores an OSS-only upload for rollback', { skip: !url }, async t => {
  const f = await fixture(t);
  const pg = await createPostgresFileStoreFactory({ pool: f.pool }); t.after(() => pg.close());
  const old = await pg('avatars', { directory: 'unused' }).save(attachment('original'), 'me');
  const migrated = await f.factory.migrateToObjects({ limit: 1 });
  assert.equal(migrated.copied, 1);
  const row = (await f.pool.query('SELECT data,object_key FROM mewa_files WHERE id=$1', [old.id])).rows[0];
  assert.equal(row.data.toString(), 'original'); assert(row.object_key);
  assert.equal((await f.factory.migrateToObjects()).copied, 0);
  assert.equal((await f.factory('avatars', { directory: 'unused' }).read(old.id)).data.toString(), 'original');
  const recent = await f.store.save(attachment('new OSS-only'), 'me');
  assert.equal((await f.factory.restoreDatabaseBytes()).restored, 1);
  assert.equal((await pg('attachments', { directory: 'unused' }).read(recent.id)).data.toString(), 'new OSS-only');
});

test('failed upload verification never publishes a file and leaves a durable retryable cleanup record', { skip: !url }, async t => {
  const f = await fixture(t);
  f.storage.client.get = async () => ({ content: Buffer.from('bad receipt') });
  await assert.rejects(async () => await f.store.save(attachment(), 'me'), { code: 'FILE_STORAGE_UNAVAILABLE' });
  assert.equal((await f.store.usage('me')).files, 0);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mewa_file_objects')).rows[0].n, 1);
  await f.pool.query("UPDATE mewa_file_objects SET reservation_until=now()-interval '1 second'");
  await f.factory.collectGarbage(); assert.equal(f.data.size, 0);
});

test('workspace text, binary manifests and immutable deliveries persist only content references and hydrate full/delta reads', { skip: !url }, async t => {
  const f = await fixture(t), database = createSeed(); database.revision = 0;
  const agent = database.principals.find(p => p.kind === 'agent')!;
  const workspace: StoredWorkspace = { agentId: agent.id, identity: createDefaultAgentIdentity(agent, Date.now()), activities: [], approvals: [], schedules: [], claims: {}, toolResults: {}, files: [] };
  database.agentWorkspaces = { [agent.id]: workspace };
  await saveGeneratedFile({ name: 'report.md', format: 'text', revision: 0, content: '# 私有报告\nhello 🐈' }, { state: () => workspace, store: f.store, ownerId: agent.ownerId!, runId: 'text', canWrite: () => true, commit() {} });
  await saveGeneratedFile({ name: 'data.xlsx', format: 'xlsx', revision: 0, workbook: { sheets: [{ name: '数据', rows: [['x', 7]] }] } }, { state: () => workspace, store: f.store, ownerId: agent.ownerId!, runId: 'xlsx', canWrite: () => true, commit() {} });
  const text = workspace.files![0], binary = workspace.files![1];
  assert.equal(text.contentRef!.blobId, text.blobId); assert.notEqual(binary.contentRef!.blobId, binary.blobId);
  workspace.artifacts = [{ ...text, id: 'artifact', agentId: agent.id, fileId: text.id, title: 'report', summary: 'saved', preview: 'preview', conversationId: database.conversations[0].id, sourceMessageIds: [], runId: 'text', notification: '' }];
  await f.db.save(database, null);
  const stored = (await f.pool.query('SELECT payload FROM mewa_agent_workspaces')).rows[0].payload;
  assert(stored.files.every((file: any) => file.content === '' && file.contentRef));
  assert.equal(stored.artifacts[0].content, '');
  const reader = await createPostgresDatabaseStore({ pool: f.pool, objectStorage: f.storage }); t.after(() => reader.close());
  const loaded = (await reader.load())!;
  assert.equal(loaded.agentWorkspaces![agent.id].files![0].content, text.content);
  assert.equal(loaded.agentWorkspaces![agent.id].files![1].content, binary.content);
  // Remove the working text file; the immutable artifact must retain its content.
  workspace.files = [binary]; database.revision = 1; await f.db.save(database, 0);
  const update = await f.db.readChanges(0); assert(isCommittedStateDelta(update));
  const next = applyCommittedDelta(loaded, update);
  assert.equal(next.agentWorkspaces![agent.id].artifacts![0].content, text.content);
  await f.store.discard(text.blobId!);
  assert.equal((await f.store.read(text.blobId!)).data.toString(), text.content);
  const empty = { id: randomUUID(), name: 'empty.txt', content: '', revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await persistWorkspaceFileContent(empty, f.store, agent.ownerId!);
  assert.equal((await f.store.read((empty as any).blobId)).bytes, 0);
});

test('canonical OSS configuration rejects missing secrets, unexpected hosts and unrelated backend values', async () => {
  assert.equal(await configuredManagedObjectStorage({}), undefined);
  await assert.rejects(() => configuredManagedObjectStorage({ MEWA_FILE_STORE_BACKEND: 'local' }));
  await assert.rejects(() => configuredManagedObjectStorage({ MEWA_FILE_STORE_BACKEND: 'oss' }));
  await assert.rejects(() => configuredManagedObjectStorage({ MEWA_FILE_STORE_BACKEND: 'oss', MEWA_OSS_REGION: 'oss-cn-beijing', MEWA_OSS_BUCKET: 'mewa-test', MEWA_OSS_ENDPOINT: 'https://attacker.example' }));
});
