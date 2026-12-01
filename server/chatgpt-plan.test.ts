import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chatgptPlanAccessToken, chatgptPlanStatus, loginChatgptPlan, logoutChatgptPlan } from './chatgpt-plan.js';

test('concurrent refreshes rotate credentials once, preserve registration and retain owner-only permissions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mewa-oauth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'profile.json');
  await writeFile(path, JSON.stringify({ client_id: 'oaiapp_test', ext_agent_host_id: 'urn:uuid:test', subject: 'test-user', access_token: 'old-access', refresh_token: 'old-refresh', expires_at: 1, scopes: ['resource.invoke','chatgpt.tokens.use.direct'] }), { mode: 0o600 });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls++;
    assert.equal(url, 'https://auth.openai.com/api/accounts/oauth/token');
    const body = options.body as URLSearchParams;
    assert.equal(body.get('client_id'), 'oaiapp_test');
    assert.equal(body.get('refresh_token'), 'old-refresh');
    assert.equal(body.get('resource'), 'https://api.openai.com/v1');
    assert.equal(body.has('scope'), false);
    return Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'Bearer', expires_in: 3600, scope: 'resource.invoke chatgpt.tokens.use.direct' });
  });
  assert.deepEqual(await Promise.all([chatgptPlanAccessToken(path),chatgptPlanAccessToken(path)]), ['new-access','new-access']);
  assert.equal(calls, 1);
  const stored = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(stored.refresh_token, 'new-refresh');
  assert.equal(stored.subject, 'test-user');
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await chatgptPlanStatus(path)).planUsage, true);
});

test('logout revokes the renewable session and clears tokens without deleting its registration', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mewa-oauth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'profile.json');
  await writeFile(path, JSON.stringify({ client_id: 'oaiapp_test', ext_agent_host_id: 'urn:uuid:test', subject: 'test-user', access_token: 'access', refresh_token: 'refresh', id_token: 'id', scopes: ['resource.invoke','chatgpt.tokens.use.direct'] }), { mode: 0o600 });
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'https://auth.openai.com/api/accounts/oauth/revoke');
    assert.equal((options.body as URLSearchParams).get('token_type_hint'), 'refresh_token');
    return new Response(null, { status: 200 });
  });
  assert.deepEqual(await logoutChatgptPlan(path), { signedIn: false, remoteRevocationConfirmed: true });
  const status = await chatgptPlanStatus(path);
  assert.equal(status.registered, true); assert.equal(status.signedIn, false); assert.equal(status.planUsage, false);
  const stored = JSON.parse(await readFile(path, 'utf8'));
  assert(!stored.access_token && !stored.refresh_token && !stored.id_token);
});

test('cancelled loopback login releases its listener and credential lock', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mewa-oauth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'profile.json'), controller = new AbortController();
  let localUrl = '';
  await assert.rejects(loginChatgptPlan({ path, signal: controller.signal, onReady(url) { localUrl = url; controller.abort(); } }), /CHATGPT_LOGIN_CANCELLED/);
  assert.match(localUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  await assert.rejects(stat(path+'.lock'), { code: 'ENOENT' });
  assert.equal((await chatgptPlanStatus(path)).signedIn, false);
});
