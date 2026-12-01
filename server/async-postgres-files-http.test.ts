import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import sharp from 'sharp';
import { createAsyncMewaServerWithPostgres } from './async-postgres-app.js';
import { createPostgresDatabaseStore } from './database-store.js';
import { createPostgresFileStoreFactory } from './postgres-files.js';
import { createSeed } from './seed.js';
import type { FileStoreFactory } from './file-store.js';

const url = process.env.MEWA_TEST_DATABASE_URL;
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function fixture(t: TestContext) {
  const admin = new Pool({ connectionString: url }), schema = `async_files_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!); connection.searchParams.set('options', `-c search_path=${schema}`);
  const sql = new Pool({ connectionString: connection.href });
  const secret = 'async-files-fixture-secret-at-least-32-characters', token = randomBytes(32).toString('hex');
  const sessionKey = createHmac('sha256', secret).update(`session:${token}`).digest('hex'), cookie = `mewa_session=${token}`;
  const state = createSeed(); state.revision = 1;
  state.auth = { accounts: { 'files@example.test': { id: 'me', email: 'files@example.test', onboarded: true, createdAt: Date.now() } }, sessions: { [sessionKey]: { actorId: 'me', expiresAt: Date.now() + 86_400_000 } }, challenges: {}, limits: {} };
  const database = await createPostgresDatabaseStore({ connectionString: connection.href });
  await database.importDatabase(state); await database.close();
  const files = await createPostgresFileStoreFactory({ connectionString: connection.href, orphanGraceMs: 0 });
  const nodes = new Set<Awaited<ReturnType<typeof createAsyncMewaServerWithPostgres>>>();
  t.after(async () => {
    for (const node of nodes) { node.httpServer.closeAllConnections(); await node.close(); }
    await files.close(); await sql.end(); await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end();
  });
  const start = async (fileStoreFactory: FileStoreFactory = files) => {
    const node = await createAsyncMewaServerWithPostgres({ connectionString: connection.href, provider: {}, fileStoreFactory,
      auth: { secret, sendCode: async () => { throw new Error('OTP unused in this fixture'); } },
    });
    nodes.add(node); await new Promise<void>(resolve => node.httpServer.listen(0, '127.0.0.1', resolve));
    const address = node.httpServer.address(); assert(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const request = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => fetch(base + path, { method, signal: AbortSignal.timeout(8_000), headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const api = async (path: string, body?: unknown, method?: string) => { const response = await request(`/api${path}`, body, method); return { status: response.status, data: await response.json(), headers: response.headers }; };
    return { node, api, request, async stop() { await node.close(); nodes.delete(node); } };
  };
  const count = async (scope = 'attachments') => Number((await sql.query('SELECT count(*) FROM mewa_files WHERE scope=$1', [scope])).rows[0].count);
  return { sql, start, files, count };
}
const payload = (requestId = randomUUID()) => ({ conversationId: 'direct-xia', requestId, text: 'durable file message', attachment: { name: 'message.txt', type: 'file', url: `data:text/plain;base64,${Buffer.from('durable attachment contents').toString('base64')}` } });

test('async PostgreSQL duplicate attachment sends keep one message and one blob across instances and restart', { skip: !url, timeout: 25_000 }, async t => {
  const f = await fixture(t), first = await f.start(), second = await f.start(), input = payload();
  const results = await Promise.all([first.api('/messages', input), second.api('/messages', input)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 201]); assert.equal(results[0].data.id, results[1].data.id);
  assert.equal(await f.count(), 1);
  const committed = results.find(result => result.status === 201)!;
  assert((await f.sql.query('SELECT payload FROM mewa_messages WHERE id=$1', [committed.data.id])).rows[0].payload.attachment);
  await first.stop(); const restarted = await f.start();
  const replay = await restarted.api('/messages', input);
  assert.equal(replay.status, 200); assert.equal(replay.data.id, committed.data.id); assert.equal(await f.count(), 1);
  const file = await second.request(committed.data.attachment.url);
  assert.equal(file.status, 200); assert.equal(await file.text(), 'durable attachment contents');
});

test('failed async message commits remove the provisional blob and the same request can retry successfully', { skip: !url, timeout: 25_000 }, async t => {
  const f = await fixture(t), node = await f.start(), input = payload();
  await f.sql.query(`CREATE FUNCTION reject_file_message() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.payload ? 'attachment' THEN RAISE EXCEPTION 'synthetic rejection'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_file_message BEFORE INSERT ON mewa_messages FOR EACH ROW EXECUTE FUNCTION reject_file_message()`);
  const failed = await node.api('/messages', input); assert.equal(failed.status, 500); assert.equal(await f.count(), 0);
  assert.equal(Number((await f.sql.query("SELECT count(*) FROM mewa_state_entries WHERE collection='requests' AND key=$1", [`me:${input.requestId}`])).rows[0].count), 0);
  await f.sql.query('DROP TRIGGER reject_file_message ON mewa_messages');
  assert.equal((await node.api('/messages', input)).status, 201); assert.equal(await f.count(), 1);
});

test('failed async deletion preserves the message and bytes, successful retry commits a tombstone before deletion', { skip: !url, timeout: 25_000 }, async t => {
  const f = await fixture(t), first = await f.start(), second = await f.start(), input = payload();
  const sent = await first.api('/messages', input); assert.equal(sent.status, 201);
  await f.sql.query(`CREATE FUNCTION reject_file_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.payload ? 'deletedAt' THEN RAISE EXCEPTION 'synthetic deletion rejection'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_file_delete BEFORE UPDATE ON mewa_messages FOR EACH ROW EXECUTE FUNCTION reject_file_delete()`);
  assert.equal((await first.api(`/messages/${sent.data.id}`, {}, 'DELETE')).status, 500);
  assert.equal((await second.request(sent.data.attachment.url)).status, 200); assert.equal(await f.count(), 1);
  await f.sql.query('DROP TRIGGER reject_file_delete ON mewa_messages');
  const removed = await first.api(`/messages/${sent.data.id}`, {}, 'DELETE');
  assert.equal(removed.status, 200); assert(removed.data.deletedAt); assert.equal(await f.count(), 0);
  assert.equal((await second.request(sent.data.attachment.url)).status, 404);
  const replay = await second.api('/messages', input);
  assert.equal(replay.status, 200); assert.equal(replay.data.id, sent.data.id); assert(replay.data.deletedAt); assert.equal(await f.count(), 0);
});

test('async avatar pointer failure keeps the old image and drops only the failed replacement', { skip: !url, timeout: 25_000 }, async t => {
  const f = await fixture(t), first = await f.start(), second = await f.start();
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#5096f0' } }).png().toBuffer();
  const body = { image: `data:image/png;base64,${png.toString('base64')}` };
  const original = await first.api('/auth/avatar', body); assert.equal(original.status, 200); assert.equal(await f.count('avatars'), 1);
  await f.sql.query(`CREATE FUNCTION reject_avatar_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='me' AND NEW.payload->>'avatar' <> OLD.payload->>'avatar' THEN RAISE EXCEPTION 'synthetic avatar rejection'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_avatar_update BEFORE UPDATE ON mewa_principals FOR EACH ROW EXECUTE FUNCTION reject_avatar_update()`);
  assert.equal((await first.api('/auth/avatar', body)).status, 500); assert.equal(await f.count('avatars'), 1);
  assert.equal((await second.request(original.data.avatar)).status, 200);
  await f.sql.query('DROP TRIGGER reject_avatar_update ON mewa_principals');
  const replacement = await first.api('/auth/avatar', body); assert.equal(replacement.status, 200); assert.notEqual(replacement.data.avatar, original.data.avatar);
  assert.equal(await f.count('avatars'), 1); assert.equal((await second.request(replacement.data.avatar)).status, 200);
  assert.equal((await second.request(original.data.avatar)).status, 404);
});

test('another async instance starting during an uncommitted upload never prunes its bytes, regardless of age', { skip: !url, timeout: 25_000 }, async t => {
  const f = await fixture(t), saved = deferred(), release = deferred(); t.after(() => release.resolve());
  const factory: FileStoreFactory = (scope, limits) => {
    const store = f.files(scope, limits);
    return { ...store, async save(...args) {
      const result = await store.save(...args);
      if (scope === 'attachments') { saved.resolve(); await release.promise; }
      return result;
    } };
  };
  const first = await f.start(factory), pending = first.api('/messages', payload());
  await saved.promise;
  await f.sql.query("UPDATE mewa_files SET created_at=now()-interval '2 days' WHERE scope='attachments'");
  const second = await f.start();
  assert.equal(await f.count(), 1, 'startup cannot infer that an upload without a committed pointer is orphaned');
  release.resolve(); const sent = await pending; assert.equal(sent.status, 201);
  const file = await second.request(sent.data.attachment.url); assert.equal(file.status, 200); assert.equal(await file.text(), 'durable attachment contents');
});
