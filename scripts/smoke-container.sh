#!/usr/bin/env bash
# Isolated production-image check; no host .env, published port, or real mail.
set -euo pipefail

image="${1:-mewa:local}"
container="mewa-smoke-$$-${RANDOM}"
worker="${container}-worker"
postgres="${container}-postgres"
smtp="${container}-smtp"
network="${container}-network"
volume="${container}-postgres-data"
cleanup() {
  docker unpause "$postgres" >/dev/null 2>&1 || true
  docker rm --force "$worker" >/dev/null 2>&1 || true
  docker rm --force "$container" >/dev/null 2>&1 || true
  docker rm --force "$smtp" >/dev/null 2>&1 || true
  docker rm --force "$postgres" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker volume create "$volume" >/dev/null
docker network create --internal "$network" >/dev/null
docker run --detach --name "$postgres" --network "$network" \
  --mount "type=volume,source=$volume,target=/var/lib/postgresql/data" \
  --env POSTGRES_DB=mewa --env POSTGRES_USER=mewa --env POSTGRES_PASSWORD=fixture-smoke-only \
  "${MEWA_SMOKE_POSTGRES_IMAGE:-postgres:17-bookworm}" >/dev/null
postgres_ready=false
for attempt in {1..60}; do
  if docker exec "$postgres" pg_isready -U mewa -d mewa >/dev/null 2>&1; then postgres_ready=true; break; fi
  sleep 0.5
done
if [[ "$postgres_ready" != true ]]; then docker logs "$postgres"; exit 1; fi

docker run --detach --name "$smtp" --network "$network" \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --mount "type=bind,source=$(pwd)/scripts/smoke-smtp.mjs,target=/tmp/smoke-smtp.mjs,readonly" \
  --entrypoint node "$image" /tmp/smoke-smtp.mjs >/dev/null

start_container() {
  docker run --detach --name "$container" --network "$network" \
    --read-only --tmpfs /tmp:rw,noexec,nosuid,size=32m \
    --cap-drop ALL --security-opt no-new-privileges:true \
    --env NODE_ENV=production --env HOST=0.0.0.0 --env PORT=8787 \
    --env MEWA_ADMIN_EMAIL=admin@example.test --env MEWA_RUNTIME_ROLE=api \
    --env "MEWA_DATABASE_URL=postgresql://mewa:fixture-smoke-only@$postgres:5432/mewa" \
    --env MEWA_CREDENTIAL_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
    --env MEWA_FILE_STORE_BACKEND=postgres --env MEWA_DEMO_MODE=false \
    --env MEWA_AUTH_SECRET=mewa-container-smoke-only-not-for-real-users \
    --env MEWA_PUBLIC_URL=https://mewa.example.test \
    --env "SMTP_HOST=$smtp" --env SMTP_PORT=2525 --env SMTP_USE_SSL=false --env SMTP_USE_TLS=false \
    --env SMTP_USERNAME=fixture --env SMTP_PASSWORD=fixture --env SMTP_FROM_EMAIL=smoke@mewa.example.test \
    --env "MEWA_SMOKE_SMTP_URL=http://$smtp:8025" \
    "$image" >/dev/null
  for attempt in {1..60}; do
    if docker exec "$container" node -e 'fetch("http://127.0.0.1:8787/api/ready", {signal: AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' >/dev/null 2>&1; then
      return
    fi
    sleep 0.5
  done
  docker logs "$container"
  return 1
}

start_container
docker exec --interactive "$container" node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { WebSocket } from 'ws';
import { Pool } from 'pg';

const base = 'http://127.0.0.1:8787';
assert.notEqual(process.getuid(), 0, 'the application must run without root');
assert.equal(existsSync('/app/.env'), false, 'host credentials must not enter the image');
const health = await fetch(`${base}/api/health`);
assert.equal(health.status, 200);
const liveness = await health.json();
assert.equal(liveness.ok, true); assert.equal(liveness.check, 'liveness');
assert.equal(liveness.role, 'api'); assert.equal(liveness.backgroundLeader, false);
const readiness = await fetch(`${base}/api/ready`);
assert.equal(readiness.status, 200); assert.equal((await readiness.json()).check, 'readiness');
const home = await fetch(base);
assert.equal(home.status, 200);
const homeHtml = await home.text();
assert.match(homeHtml, /id="hero-title"/);
assert.match(homeHtml, /AI助理与朋友社区/);
assert.match(homeHtml, /href="\/chat">试一试/);
assert.equal(home.headers.get('cache-control'), 'private, no-store');
const appEntry = await fetch(base + '/chat');
assert.equal(appEntry.status, 200);
assert.match(await appEntry.text(), /<div id="root"><\/div>/);
for (const asset of ['/brand/icon.svg', '/brand/logo.svg', '/avatars/corn.png']) {
  assert.equal((await fetch(base + asset)).status, 200, asset);
}
const adminPage = await fetch(`${base}/admin.html`);
assert.equal(adminPage.status, 200);
assert.match(await adminPage.text(), /管理控制台/);
assert.equal((await fetch(`${base}/api/billing-admin/usage`)).status, 401);
const loginHeaders = { 'Content-Type': 'application/json', Origin: 'https://mewa.example.test' };
assert.equal((await fetch(`${base}/api/billing-admin/login`, { method: 'POST', headers: loginHeaders, body: '{"password":"old-password"}' })).status, 404);
const challenge = await fetch(`${base}/api/billing-admin/code`, { method: 'POST', headers: loginHeaders, body: '{}' });
assert.equal(challenge.status, 200);
assert.deepEqual(await challenge.json(), { email: 'admin@example.test', expiresIn: 600, retryAfter: 60 });
const captured = await (await fetch(process.env.MEWA_SMOKE_SMTP_URL)).json();
assert.equal(captured.email, 'admin@example.test'); assert.match(captured.code, /^\d{6}$/);
const verifyHeaders = { ...loginHeaders, Cookie: challenge.headers.get('set-cookie').split(';')[0] };
const adminLogin = await fetch(`${base}/api/billing-admin/verify`, {
  method: 'POST', headers: verifyHeaders, body: JSON.stringify({ code: captured.code }),
});
assert.equal(adminLogin.status, 200);
const adminCookie = adminLogin.headers.getSetCookie().find(v => v.startsWith('mewa_billing_admin='));
assert.match(adminCookie, /HttpOnly/); assert.match(adminCookie, /Secure/);
assert.equal((await fetch(`${base}/api/billing-admin/verify`, { method: 'POST', headers: verifyHeaders, body: JSON.stringify({ code: captured.code }) })).status, 401);
const adminHeaders = { 'Content-Type': 'application/json', Origin: 'https://mewa.example.test', Cookie: adminCookie.split(';')[0] };
const configuration = await (await fetch(`${base}/api/billing-admin/plans`, { headers: adminHeaders })).json();
configuration.plans.plus.schedules = 7;
const saved = await fetch(`${base}/api/billing-admin/plans`, {
  method: 'PUT', headers: adminHeaders, body: JSON.stringify({ ...configuration, reason: 'Container smoke fixture' }),
});
assert.equal(saved.status, 200); assert.equal((await saved.json()).revision, 2);
const summary = await (await fetch(`${base}/api/billing-admin/usage?days=7`, { headers: adminHeaders })).json();
assert.equal(summary.totals.events, 0); assert.equal(summary.daily.length, 7);
const accounts = await fetch(`${base}/api/billing-admin/accounts`, { headers: adminHeaders });
assert.equal(accounts.status, 200); assert.equal((await accounts.json()).total, 0);
const activity = await fetch(`${base}/api/billing-admin/activity?days=7`, { headers: adminHeaders });
assert.equal(activity.status, 200); const active = await activity.json();
assert.equal(active.totalAccounts, 0); assert.equal(active.activeWeek, 0); assert.equal(active.daily.length, 7);

assert.equal((await fetch(`${base}/api/billing-admin/logout`, { method: 'POST', headers: adminHeaders, body: '{}' })).status, 200);
assert.equal((await fetch(`${base}/api/billing-admin/plans`, { headers: adminHeaders })).status, 401);
const session = await fetch(`${base}/api/auth/session`);
assert.deepEqual(await session.json(), { demo: false, user: null });
const privateData = await fetch(`${base}/api/bootstrap`);
assert.equal(privateData.status, 401);
assert.equal(privateData.headers.get('cache-control'), 'no-store');
const rejectedOrigin = await fetch(`${base}/api/auth/code`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://unrelated.example.test' },
  body: JSON.stringify({ email: 'smoke@example.test' }),
});
assert.equal(rejectedOrigin.status, 403);
await new Promise((resolve, reject) => {
  const ws = new WebSocket('ws://127.0.0.1:8787/ws');
  const timer = setTimeout(() => { ws.terminate(); reject(new Error('anonymous WebSocket check timed out')); }, 5000);
  ws.on('unexpected-response', (_request, response) => {
    clearTimeout(timer); response.resume(); ws.terminate();
    try { assert.equal(response.statusCode, 403); resolve(); } catch (error) { reject(error); }
  });
  ws.on('open', () => { clearTimeout(timer); ws.terminate(); reject(new Error('anonymous WebSocket was accepted')); });
  ws.on('error', () => {});
});
// The isolated SMTP fixture rejects ordinary-auth recipients; exercise safe failure and an actual PG commit.
const mail = await fetch(`${base}/api/auth/code`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://mewa.example.test' },
  body: JSON.stringify({ email: 'smoke@example.test' }),
});
assert.equal(mail.status, 503);
assert.equal((await mail.json()).code, 'EMAIL_UNAVAILABLE');
const pool = new Pool({ connectionString: process.env.MEWA_DATABASE_URL });
try {
  assert.equal(Number((await pool.query('SELECT count(*) FROM mewa_accounts')).rows[0].count), 0);
  const limits = await pool.query("SELECT payload FROM mewa_state_entries WHERE collection='auth.limits' AND key='global'");
  assert.equal(limits.rows[0].payload.length, 1);
  assert.equal(Number((await pool.query('SELECT count(*) FROM mewa_conversations')).rows[0].count), 0, 'a production database must not contain demo chats');
  assert.equal(existsSync('/data/accounts.json'), false, 'the runtime must not create a JSON state file');
} finally { await pool.end(); }
console.log('Production pages, assets, permissions, origin checks, safe email failure, and durable PG writes passed.');
NODE

docker stop --time 10 "$container" >/dev/null
docker rm "$container" >/dev/null
start_container
docker exec "$container" node --input-type=module -e '
  import assert from "node:assert/strict";
  import { Pool } from "pg";
  const pool = new Pool({ connectionString: process.env.MEWA_DATABASE_URL });
  try {
    const limits = await pool.query("SELECT payload FROM mewa_state_entries WHERE collection=$1 AND key=$2", ["auth.limits", "global"]);
    assert.equal(limits.rows[0].payload.length, 1);
    assert.equal(Number((await pool.query("SELECT count(*) FROM mewa_accounts")).rows[0].count), 0);
    const config = (await pool.query("SELECT revision,plans FROM mewa_plan_config WHERE singleton=true")).rows[0];
    assert.equal(config.revision, 2); assert.equal(config.plans.plus.schedules, 7);
    console.log("Replacing the application container preserved PostgreSQL state and admin plan configuration.");
  } finally { await pool.end(); }
'

# Pause only this disposable PostgreSQL container: a live process must not be
# mistaken for a backend that can serve authenticated requests.
docker pause "$postgres" >/dev/null
sleep 0.3 # Let the deliberately short successful readiness cache expire.
docker exec --interactive "$container" node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
const base = 'http://127.0.0.1:8787';
const readyAt = performance.now();
const ready = await fetch(base + '/api/ready', { signal: AbortSignal.timeout(3000) });
assert.equal(ready.status, 503);
assert(performance.now() - readyAt < 2500, 'dependency readiness must be bounded');
const health = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1000) });
assert.equal(health.status, 200); assert.equal((await health.json()).check, 'liveness');
NODE
docker unpause "$postgres" >/dev/null
ready=false
for attempt in {1..60}; do
  if docker exec "$container" node -e 'fetch("http://127.0.0.1:8787/api/ready", {signal: AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' >/dev/null 2>&1; then ready=true; break; fi
  sleep 0.5
done
if [[ "$ready" != true ]]; then docker logs "$container"; exit 1; fi

docker run --detach --name "$worker" --network "$network" \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=32m \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --env NODE_ENV=production --env MEWA_WORKER_PORT=8788 \
  --env "MEWA_DATABASE_URL=postgresql://mewa:fixture-smoke-only@$postgres:5432/mewa" \
  --env MEWA_CREDENTIAL_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
  --env MEWA_FILE_STORE_BACKEND=postgres --env MEWA_DEMO_MODE=false \
  --env MEWA_AUTH_SECRET=mewa-container-smoke-only-not-for-real-users \
  --env MEWA_PUBLIC_URL=https://mewa.example.test \
  --health-cmd 'node -e "fetch(\"http://127.0.0.1:8788/api/ready\", {signal: AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"' \
  "$image" node --import tsx server/background-worker.ts >/dev/null
worker_ready=false
for attempt in {1..60}; do
  if docker exec "$worker" node --input-type=module -e '
    import assert from "node:assert/strict";
    const health = await (await fetch("http://127.0.0.1:8788/api/health")).json();
    assert.equal(health.role, "worker"); assert.equal(health.backgroundLeader, true);
    assert.equal((await fetch("http://127.0.0.1:8788/api/ready")).status, 200);
    assert.equal((await fetch("http://127.0.0.1:8788/api/state")).status, 404);
  ' >/dev/null 2>&1; then worker_ready=true; break; fi
  sleep 0.5
done
if [[ "$worker_ready" != true ]]; then docker logs "$worker"; exit 1; fi
docker stop --time 30 "$worker" >/dev/null
[[ "$(docker inspect --format '{{.State.ExitCode}}' "$worker")" == 0 ]]
echo 'API/worker roles, bounded database readiness, liveness during outage, and worker shutdown passed.'
echo 'Container smoke test passed.'
