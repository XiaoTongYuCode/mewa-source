/** Mounted only in the disposable utility container, never in the application. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { Pool } from 'pg';
import { createPostgresDatabaseStore } from '../server/database-store.js';
import { createContainerBenchmarkFixture } from './benchmark-ecs-fixture.js';

assert.equal(process.env.MEWA_PERF_CONTAINER_TEST, '1');
const fixturePath = '/tmp/mewa-fixture.json', resultPath = '/tmp/mewa-load-result.json';
const pool = new Pool({ connectionString: process.env.MEWA_DATABASE_URL, max: 2 });
let store: Awaited<ReturnType<typeof createPostgresDatabaseStore>> | undefined;
try {
  const action = process.argv[2];
  if (action === 'seed') {
    assert.equal((await pool.query('SHOW server_encoding')).rows[0].server_encoding, 'UTF8');
    store = await createPostgresDatabaseStore({ connectionString: process.env.MEWA_DATABASE_URL! });
    const fixture = await createContainerBenchmarkFixture(pool, process.env.MEWA_AUTH_SECRET!, Number(process.env.MEWA_PERF_USERS), Number(process.env.MEWA_PERF_EVIDENCE_MIB), (count, bytes) => console.log(JSON.stringify({ event: 'mewa.container_benchmark.fixture', count, bytes })));
    await store.importDatabase(fixture.database);
    await writeFile(fixturePath, JSON.stringify(fixture), { mode: 0o600 });
    console.log(JSON.stringify({ event: 'seeded', bodyCount: fixture.bodyCount, bodyBytes: fixture.bodyBytes, bodyHash: fixture.bodyHash, postgres: (await pool.query('SHOW server_version')).rows[0].server_version }));
  } else if (action === 'warm') {
    const fixture = JSON.parse(await readFile(fixturePath, 'utf8')) as Awaited<ReturnType<typeof createContainerBenchmarkFixture>>;
    for (const user of fixture.users) for (const resource of ['ideas', 'work?overview=true', 'status']) assert.equal((await fetch(`${process.env.MEWA_PERF_BASE}/api/agents/${user.agentId}/${resource}`, { headers: { Cookie: user.cookie }, signal: AbortSignal.timeout(10_000) })).status, 200);
    console.log(JSON.stringify({ event: 'warm', requests: fixture.users.length * 3 }));
  } else if (action === 'load') {
    const fixture = JSON.parse(await readFile(fixturePath, 'utf8')) as Awaited<ReturnType<typeof createContainerBenchmarkFixture>>;
    const worker = new Worker(new URL('./benchmark-ecs-load-worker.ts', import.meta.url), { execArgv: ['--import', 'tsx'], workerData: { base: process.env.MEWA_PERF_BASE, users: fixture.users, durationSeconds: Number(process.env.MEWA_PERF_DURATION_SECONDS), requestsPerSecond: Number(process.env.MEWA_PERF_REQUESTS_PER_SECOND), concurrency: 16, phase: 'containers' } });
    const result = await new Promise<any>((resolve, reject) => { let completed = false; worker.on('message', message => { if (message.event === 'mewa.benchmark.progress') console.log(JSON.stringify(message)); else { completed = true; resolve(message); } }); worker.once('error', reject); worker.once('exit', code => { if (code || !completed) reject(new Error('Load worker failed to return a result')); }); });
    await writeFile(resultPath, JSON.stringify(result), { mode: 0o600 });
    const { acknowledged_message_ids: _ids, ...summary } = result;
    console.log(JSON.stringify({ event: 'loaded', summary }));
  } else if (action === 'verify') {
    const fixture = JSON.parse(await readFile(fixturePath, 'utf8')) as Awaited<ReturnType<typeof createContainerBenchmarkFixture>>;
    const result = JSON.parse(await readFile(resultPath, 'utf8'));
    const durable = Number((await pool.query('SELECT count(*) FROM mewa_messages WHERE id=ANY($1::text[])', [result.acknowledged_message_ids])).rows[0].count);
    assert.equal(durable, result.acknowledged_messages); assert.equal(new Set(result.acknowledged_message_ids).size, durable);
    const actual = createHash('sha256'); let bytes = 0, count = 0;
    for (const [id, metadata] of Object.entries(fixture.database.agentResultArtifacts!)) {
      const row = (await pool.query('SELECT text,sha256,byte_length FROM mewa_tool_result_bodies WHERE id=$1 AND content_version=$2', [id, metadata.contentVersion])).rows[0]; assert(row);
      const hash = createHash('sha256').update(row.text).digest('hex'), length = Buffer.byteLength(row.text); assert.equal(hash, metadata.body!.sha256); assert.equal(hash, row.sha256); assert.equal(length, Number(row.byte_length));
      actual.update(`${id}:${hash}:${length}\n`); bytes += length; count++;
    }
    assert.equal(actual.digest('hex'), fixture.bodyHash); assert.equal(bytes, fixture.bodyBytes); assert.equal(count, fixture.bodyCount);
    assert.equal(Number((await pool.query("SELECT count(*) FROM mewa_state_entries WHERE collection='agentResultArtifacts' AND payload ? 'text'")).rows[0].count), 0);
    assert.equal(Number((await pool.query("SELECT count(*) FROM mewa_usage_events WHERE kind='model'")).rows[0].count), 0);
    console.log(JSON.stringify({ event: 'verified', durable_acknowledgements: durable, model_usage_events: 0, body_integrity: { count, bytes, sha256: fixture.bodyHash, all_bodies_read_back: true } }));
  } else throw new Error('Unknown isolated driver action');
} finally { await Promise.allSettled([store?.close(), pool.end()]); }
