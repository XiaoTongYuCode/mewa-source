/** Explicit isolated resource test: MEWA_PERF_CONTAINER_TEST=1, no production env.
 * Defaults: actual API/worker entry points, 512 MiB/1 CPU each, 1400 MiB bodies,
 * 16 users, 20 rps, 30 seconds. Set MEWA_PERF_DURATION_SECONDS=1800 for steady state.
 */
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, copyFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

assert.equal(process.env.MEWA_PERF_CONTAINER_TEST, '1', 'Explicitly opt in to disposable Docker fixtures');
const execute = promisify(execFile);
const integer = (key: string, fallback: number, maximum: number) => {
  const value = Number(process.env[key] ?? fallback); assert(Number.isSafeInteger(value) && value > 0 && value <= maximum, `Invalid ${key}`); return value;
};
const duration = integer('MEWA_PERF_DURATION_SECONDS', 30, 7200), evidence = integer('MEWA_PERF_EVIDENCE_MIB', 1400, 14000);
const rate = integer('MEWA_PERF_REQUESTS_PER_SECOND', 20, 1000), users = integer('MEWA_PERF_USERS', 16, 100); assert(users >= 2);
const image = process.env.MEWA_PERF_CONTAINER_IMAGE ?? 'mewa:performance-20261028';
const pgImage = process.env.MEWA_PERF_POSTGRES_IMAGE ?? 'postgres:17-alpine', redisImage = process.env.MEWA_PERF_REDIS_IMAGE ?? 'redis:8-alpine';
const reportPath = process.env.MEWA_PERF_REPORT_PATH ?? '/tmp/mewa-performance-20261028/container-smoke.json';
const id = `mewa-perf-${randomUUID().slice(0, 8)}`, network = `${id}-net`, volume = `${id}-pgdata`;
const names = { postgres: `${id}-pg`, redis: `${id}-redis`, api: `${id}-api`, worker: `${id}-worker`, utility: `${id}-utility` };
const password = randomBytes(24).toString('hex'), secret = randomBytes(32).toString('hex'), credentialKey = randomBytes(32).toString('base64'), redisPassword = randomBytes(24).toString('hex');
const privateValues = [password, secret, credentialKey, redisPassword];
const sanitize = (value: string) => privateValues.reduce((text, item) => text.replaceAll(item, '[redacted]'), value).replace(/(?:postgres(?:ql)?|rediss?):\/\/[^\s)"']+/gi, '[redacted URL]');
const docker = async (args: string[], timeout = 30_000) => {
  try { return (await execute('docker', args, { timeout, maxBuffer: 16 * 1024 * 1024 })).stdout.trim(); }
  catch (error) { const e = error as { stderr?: string; message?: string }; throw new Error(sanitize(e.stderr || e.message || 'Docker command failed').slice(0, 3000)); }
};
let directory: string | undefined, loadProcess: ChildProcess | undefined, interval: ReturnType<typeof setInterval> | undefined;
let interrupted = false, failure: unknown, madeNetwork = false, madeVolume = false, sampling = false;
let report: Record<string, any> = { benchmark: 'Production API and worker in separate constrained Docker containers', image, duration_seconds: duration, users, requests_per_second: rate, evidence_mib: evidence };
const madeContainers: string[] = [], samples: any[] = [], metrics: Record<string, any[]> = { api: [], worker: [] };
const pending = new Set<Promise<void>>(); let failLoad: ((error: Error) => void) | undefined;
const interrupt = () => { interrupted = true; failLoad?.(new Error('Container benchmark interrupted')); loadProcess?.kill('SIGTERM'); };
process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
const continuing = () => { if (interrupted) throw new Error('Container benchmark interrupted'); };
async function envFile(name: string, values: Record<string, string>) { const path = join(directory!, name); await writeFile(path, Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 }); return path; }
async function start(name: string, args: string[]) { continuing(); madeContainers.push(name); await docker(['run', '--detach', '--name', name, '--network', network, ...args], 120_000); }
async function removeResource(kind: 'container' | 'network' | 'volume', name: string) {
  let removalError: unknown;
  try { await docker(kind === 'container' ? ['rm', '--force', name] : [kind, 'rm', name]); } catch (error) { removalError = error; }
  try {
    await docker(kind === 'container' ? ['inspect', name] : [kind, 'inspect', name]);
  } catch (error) {
    const missing = new RegExp(`(?:No such (?:object|container|network|volume):?\\s*${name}|(?:network|volume)\\s+${name}\\s+not found|get\\s+${name}:\\s+no such volume)`, 'i');
    if (error instanceof Error && missing.test(error.message)) return;
    throw removalError ?? error;
  }
  throw removalError ?? new Error(`Disposable ${kind} remains after cleanup`);
}
async function poll(check: () => Promise<boolean>, seconds = 60) { const deadline = Date.now() + seconds * 1000; while (Date.now() < deadline) { continuing(); if (await check()) return; await wait(500); } throw new Error('Container readiness timeout'); }
async function logs(role: 'api' | 'worker') {
  const result = await execute('docker', ['logs', '--timestamps', names[role]], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
  const text = sanitize(result.stdout + result.stderr); await writeFile(`${reportPath}.${role}.log`, text);
  metrics[role] = text.split('\n').flatMap(line => { try { const match = line.match(/^(\S+)\s+(\{.*)$/); const event = JSON.parse(match?.[2] ?? line); return event.event === 'mewa.performance' ? [{ ...event, logged_at: match?.[1] }] : []; } catch { return []; } });
}
const driverArgs = (action: string) => ['exec', names.utility, 'node', '--import', 'tsx', '/app/scripts/benchmark-container-driver.ts', action];
async function driver(action: string) {
  const output = await docker(driverArgs(action), 240_000), events = output.split('\n').map(line => JSON.parse(line));
  for (const event of events) if (event.event === 'mewa.container_benchmark.fixture') console.log(JSON.stringify(event));
  return events.at(-1);
}
async function sample() {
  if (sampling) return; sampling = true;
  try {
    const states = JSON.parse(await docker(['inspect', names.api, names.worker])) as any[];
    if (states.some(state => !state.State.Running || state.State.OOMKilled)) throw new Error('An application container exited or was OOM-killed');
    const stats = (await docker(['stats', '--no-stream', '--format', '{{json .}}', names.api, names.worker, names.postgres, names.redis], 15_000)).split('\n').map(line => JSON.parse(line));
    const processes = await Promise.all((['api', 'worker'] as const).map(async role => {
      const data = await docker(['exec', names[role], 'cat', '/proc/1/status', '/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory.peak', '/sys/fs/cgroup/memory.events', '/sys/fs/cgroup/cpu.stat', '/sys/fs/cgroup/memory.swap.current', '/sys/fs/cgroup/memory.swap.peak', '/sys/fs/cgroup/memory.swap.max', '/sys/fs/cgroup/memory.swap.events']);
      const value = (key: string) => Number(data.match(new RegExp(`^${key}[:\\t ]+([0-9]+)`, 'm'))?.[1] ?? 0);
      const memory = [...data.matchAll(/^([0-9]+)$/gm)].map(match => Number(match[1]));
      assert(value('VmRSS') > 0 && memory.length === 5, 'Process and cgroup memory readings must be present');
      return { role, rss_bytes: value('VmRSS') * 1024, cgroup_memory_bytes: memory[0], cgroup_memory_peak_bytes: memory[1], swap_current_bytes: memory[2], swap_peak_bytes: memory[3], swap_max_bytes: memory[4], swap_events: Object.fromEntries(['high', 'max', 'fail'].map(key => [key, Number([...data.matchAll(new RegExp(`^${key} ([0-9]+)$`, 'gm'))].at(-1)?.[1] ?? 0)])), oom: value('oom'), oom_kill: value('oom_kill'), nr_periods: value('nr_periods'), nr_throttled: value('nr_throttled'), throttled_usec: value('throttled_usec') };
    }));
    const connections = JSON.parse(await docker(['exec', names.postgres, 'psql', '-U', 'mewa', '-d', 'mewa_perf', '-Atc', "SELECT coalesce(json_agg(t),'[]') FROM (SELECT application_name,state,count(*)::integer AS count FROM pg_stat_activity WHERE datname=current_database() GROUP BY application_name,state) t"]));
    samples.push({ at: new Date().toISOString(), docker: stats, processes, postgres_connections: connections });
    await Promise.all([logs('api'), logs('worker')]);
  } finally { sampling = false; }
}
try {
  await mkdir(dirname(reportPath), { recursive: true }); directory = await mkdtemp(join(tmpdir(), 'mewa-container-perf-'));
  const imageId = await docker(['image', 'inspect', image, '--format', '{{.Id}}']);
  const provenanceName = `${id}-provenance`; madeContainers.push(provenanceName);
  const provenance = JSON.parse(await docker(['run', '--rm', '--name', provenanceName, '--network', 'none', '--entrypoint', 'node', imageId, '--input-type=module', '-e', "import{readdirSync,readFileSync}from'node:fs';import{createHash}from'node:crypto';const files={};for(const path of readdirSync('/app/server').filter(p=>/\\.(ts|mjs)$/.test(p)&&!p.endsWith('.test.ts')).sort())files[path]=createHash('sha256').update(readFileSync('/app/server/'+path)).digest('hex');console.log(JSON.stringify({node:process.version,files,sha256:createHash('sha256').update(JSON.stringify(files)).digest('hex')}))"]));
  Object.assign(report, { image_id: imageId, image_source_sha256: provenance.sha256, node: provenance.node });
  await writeFile(`${reportPath}.image-source-manifest.json`, JSON.stringify({ image, imageId, ...provenance }, null, 2) + '\n');
  madeNetwork = true; await docker(['network', 'create', '--internal', network]);
  madeVolume = true; await docker(['volume', 'create', volume]);
  const pgEnv = await envFile('postgres.env', { POSTGRES_USER: 'mewa', POSTGRES_PASSWORD: password, POSTGRES_DB: 'mewa_perf' });
  await start(names.postgres, ['--memory', '768m', '--env-file', pgEnv, '--mount', `type=volume,source=${volume},target=/var/lib/postgresql/data`, pgImage, '-c', 'max_connections=40']);
  await poll(async () => { try { await docker(['exec', names.postgres, 'pg_isready', '-U', 'mewa', '-d', 'mewa_perf'], 3000); return true; } catch { return false; } });
  const postgresVersion = await docker(['exec', names.postgres, 'psql', '-U', 'mewa', '-d', 'mewa_perf', '-Atc', 'SHOW server_version']);
  const redisConfig = join(directory, 'redis.conf');
  await writeFile(redisConfig, `bind 0.0.0.0\nport 6379\nrequirepass ${redisPassword}\nmaxmemory 64mb\nmaxmemory-policy volatile-lru\nmaxclients 64\nmaxmemory-clients 16mb\nclient-output-buffer-limit normal 2mb 0 0\nclient-output-buffer-limit pubsub 2mb 512kb 15\nclient-query-buffer-limit 1mb\nsave ""\nappendonly no\ndir /tmp\n`, { mode: 0o644 });
  await start(names.redis, ['--memory', '128m', '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=16m', '--mount', `type=bind,source=${redisConfig},target=/etc/redis/perf.conf,readonly`, redisImage, 'redis-server', '/etc/redis/perf.conf']);
  const environment = await envFile('application.env', { NODE_ENV: 'production', HOST: '0.0.0.0', PORT: '8787', MEWA_WORKER_PORT: '8788', MEWA_SERVERLESS: 'false', MEWA_DEMO_MODE: 'false',
    MEWA_DATABASE_URL: `postgresql://mewa:${password}@${names.postgres}:5432/mewa_perf`, MEWA_AUTH_SECRET: secret, MEWA_CREDENTIAL_KEY: credentialKey,
    MEWA_TASK_QUEUE_SCHEMA: 'mewa_perf_jobs', MEWA_FILE_STORE_BACKEND: 'postgres', MEWA_PUBLIC_URL: 'https://performance.example.invalid',
    MEWA_REDIS_URL: `redis://:${redisPassword}@${names.redis}:6379`, MEWA_REDIS_NAMESPACE: id,
    MEWA_BROWSER_ENABLED: 'false', MEWA_AGENT_CODE_ENABLED: 'false', MEWA_AGENT_WEB_ENABLED: 'false', MEWA_COMMERCE_ENABLED: 'false',
    MEWA_PERF_CONTAINER_TEST: '1', MEWA_PERF_USERS: String(users), MEWA_PERF_EVIDENCE_MIB: String(evidence), MEWA_PERF_DURATION_SECONDS: String(duration), MEWA_PERF_REQUESTS_PER_SECOND: String(rate), MEWA_PERF_BASE: `http://${names.api}:8787` });
  const scriptDirectory = join(directory, 'scripts'); await mkdir(scriptDirectory, { mode: 0o755 });
  for (const name of ['benchmark-ecs-fixture.ts', 'benchmark-ecs-load-worker.ts', 'benchmark-container-driver.ts']) await copyFile(join('scripts', name), join(scriptDirectory, name));
  await start(names.utility, ['--memory', '1g', '--cpus', '1', '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m', '--env-file', environment, '--mount', `type=bind,source=${scriptDirectory},target=/app/scripts,readonly`, '--entrypoint', 'node', imageId, '-e', 'setInterval(()=>{},1000)']);
  await driver('seed');
  for (const role of ['api', 'worker'] as const) {
    const port = role === 'api' ? 8787 : 8788;
    await start(names[role], ['--memory', '512m', '--memory-swap', '512m', '--cpus', '1', '--pids-limit', '128', '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=32m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--env-file', environment,
      imageId, 'node', '--import', 'tsx', role === 'api' ? 'server/api.ts' : 'server/background-worker.ts']);
    await poll(async () => { try { await docker(['exec', names[role], 'node', '-e', `fetch('http://127.0.0.1:${port}/api/ready',{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`], 4000); return true; } catch { return false; } });
    const health = JSON.parse(await docker(['exec', names[role], 'node', '-e', `fetch('http://127.0.0.1:${port}/api/health').then(r=>r.text()).then(console.log)`]));
    assert.equal(health.role, role); assert.equal(health.provider, 'demo');
  }
  await driver('warm'); continuing(); await sample(); continuing();
  interval = setInterval(() => { const work = sample(); pending.add(work); void work.catch(error => { failure ??= error; failLoad?.(error); }).finally(() => pending.delete(work)); }, 5000);
  const result = await new Promise<any>((resolve, reject) => {
    failLoad = reject; loadProcess = spawn('docker', driverArgs('load'), { stdio: ['ignore', 'pipe', 'pipe'] });
    let buffer = '', errors = '', outcome: any;
    loadProcess.stdout!.on('data', chunk => {
      buffer += chunk.toString(); let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        try { const message = JSON.parse(line); if (message.event === 'mewa.benchmark.progress') console.log(JSON.stringify({ ...message, latest_resources: samples.at(-1), metric_windows: { api: metrics.api.length, worker: metrics.worker.length } })); else if (message.event === 'loaded') outcome = message.summary; }
        catch { reject(new Error('Invalid load driver response')); }
      }
    });
    loadProcess.stderr!.on('data', chunk => { errors = (errors + chunk.toString()).slice(-4000); });
    loadProcess.once('error', reject); loadProcess.once('exit', code => { if (code || !outcome) reject(new Error(sanitize(errors || 'Load driver failed'))); else resolve(outcome); });
  }).finally(() => { failLoad = undefined; });
  clearInterval(interval); interval = undefined; await Promise.allSettled([...pending]); await sample();
  const metricTargetTime = Date.now();
  const verified = await driver('verify'), collectionStarted = Date.now(); continuing();
  while ((['api', 'worker'] as const).some(role => !metrics[role].length || Date.parse(metrics[role].at(-1).logged_at) < metricTargetTime) && Date.now() - collectionStarted < 70_000) { continuing(); await wait(5000); await Promise.all([logs('api'), logs('worker')]); }
  assert((['api', 'worker'] as const).every(role => metrics[role].length && Date.parse(metrics[role].at(-1).logged_at) >= metricTargetTime), 'Both applications must retain stage histograms through the final workload ACK');
  Object.assign(report, { postgres: postgresVersion, postgres_image: pgImage, redis_version: await docker(['exec', names.redis, 'redis-server', '--version']), redis_image: redisImage, redis_image_id: await docker(['image', 'inspect', redisImage, '--format', '{{.Id}}']),
    application_limits: { memory_bytes_each: 536870912, memory_and_swap_bytes_each: 536870912, swap_disabled: true, cpus_each: 1 }, infrastructure: { postgres_max_connections: 40, postgres_memory_bytes: 805306368, redis_memory_bytes: 134217728, redis_maxmemory_bytes: 67108864, network: 'Dedicated --internal; no published ports; utility runs seed/load/verification and is excluded from application memory measurements' },
    scope: 'Local constrained test with paused tasks and human-only messages; no active WebSockets or external model/browser/payment work. No application credentials inherited.',
    http: result, durable_acknowledgements: verified.durable_acknowledgements, body_integrity: verified.body_integrity, model_usage_events: verified.model_usage_events, metric_collection_idle_seconds: (Date.now() - collectionStarted) / 1000,
    metrics_note: 'Full cumulative stage histograms retained. Event-loop metrics are separate 60-second windows. Docker memory differs from PID1 RSS; both recorded.' });
  assert.equal(result.failures, 0); assert.equal(result.admission_drops, 0);
} catch (error) { failure = error; }
finally {
  if (interval) clearInterval(interval); await Promise.allSettled([...pending]); loadProcess?.kill('SIGTERM');
  await Promise.allSettled((['api', 'worker'] as const).filter(role => madeContainers.includes(names[role])).map(role => logs(role)));
  const stops = await Promise.allSettled(madeContainers.filter(name => [names.api, names.worker].includes(name)).map(name => docker(['stop', '--time', '30', name], 40_000)));
  let states: any[] = [];
  for (const name of madeContainers) { try { states.push(JSON.parse(await docker(['inspect', name]))[0]); } catch { /* A run command may have failed before allocating this name. */ } }
  const applications = states.filter(state => [names.api, names.worker].includes(state.Name.slice(1))).map(state => ({ name: state.Name.slice(1), exit_code: state.State.ExitCode, oom_killed: state.State.OOMKilled, error: sanitize(state.State.Error) }));
  if (madeContainers.filter(name => [names.api, names.worker].includes(name)).some(name => !applications.some(state => state.name === name))) failure ??= new Error('Application exit status could not be verified');
  if (stops.some(result => result.status === 'rejected') || applications.some(state => state.exit_code !== 0 || state.oom_killed)) failure ??= new Error('Application container did not stop cleanly');
  const cleanup = await Promise.allSettled(madeContainers.map(name => removeResource('container', name)));
  const infrastructure = await Promise.allSettled([madeNetwork ? removeResource('network', network) : Promise.resolve(), madeVolume ? removeResource('volume', volume) : Promise.resolve(), directory ? rm(directory, { recursive: true, force: true }) : Promise.resolve()]);
  const removed = cleanup.every(result => result.status === 'fulfilled') && infrastructure.every(result => result.status === 'fulfilled');
  if (!removed) failure ??= new Error('Some disposable resources could not be removed');
  if (interrupted) failure ??= new Error('Container benchmark interrupted');
  Object.assign(report, { success: !failure, interrupted, samples, metrics, cleanup: { all_resources_removed: removed, application_exits: applications, containers: states.length, dedicated_network_removed: !madeNetwork || infrastructure[0].status === 'fulfilled', database_volume_removed: !madeVolume || infrastructure[1].status === 'fulfilled' }, ...(failure ? { error: sanitize(failure instanceof Error ? failure.message : String(failure)).slice(0, 3000) } : {}) });
  process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
}
await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ event: 'mewa.container_benchmark.complete', report: reportPath, success: report.success, error: report.error, durable_acknowledgements: report.durable_acknowledgements, body_integrity: report.body_integrity, cleanup: report.cleanup }));
if (failure) process.exitCode = 1;
