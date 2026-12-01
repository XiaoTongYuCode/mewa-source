import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile, open, unlink, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const TOKEN_ENDPOINT = `${ISSUER}/api/accounts/oauth/token`;
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const jwks = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks.json`));
export const defaultPlanProfile = resolve('.data/chatgpt-plan/profile.json');

interface PlanProfile {
  client_id?: string;
  ext_agent_host_id: string;
  subject?: string;
  email?: string;
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  scopes?: string[];
  expires_at?: number;
}

async function readProfile(path: string): Promise<PlanProfile | undefined> {
  try {
    const mode = await stat(path);
    if (process.platform !== 'win32' && (mode.mode & 0o077)) throw new Error('CHATGPT_PROFILE_PERMISSIONS: expected owner-only credentials');
    return JSON.parse(await readFile(path, 'utf8')) as PlanProfile;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function saveProfile(path: string, profile: PlanProfile) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(profile), { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => {}); }
}

/** Serialize rotating refresh tokens across local processes. A crashed lock is
 * intentionally not broken automatically: login/recovery should be explicit. */
async function profileLock<T>(path: string, action: () => Promise<T>): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  const deadline = Date.now() + 35_000;
  let lock;
  while (!lock) {
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw new Error('CHATGPT_PROFILE_BUSY: another login or refresh is active');
      await new Promise(done => setTimeout(done, 100));
    }
  }
  try { return await action(); }
  finally { await lock.close(); await unlink(lockPath).catch(() => {}); }
}

async function exchange(parameters: Record<string, string>) {
  const response = await fetch(TOKEN_ENDPOINT, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...parameters, resource: RESOURCE }), signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) {
    // Never include remote bodies or credentials in diagnostics.
    await response.body?.cancel();
    throw new Error(`CHATGPT_TOKEN_EXCHANGE_FAILED: HTTP ${response.status}; sign in again if authorization expired`);
  }
  const data = await response.json() as Record<string, unknown>;
  if (typeof data.access_token !== 'string' || typeof data.refresh_token !== 'string' ||
      typeof data.scope !== 'string' || typeof data.expires_in !== 'number' || data.expires_in <= 0 ||
      String(data.token_type).toLowerCase() !== 'bearer') throw new Error('CHATGPT_INVALID_TOKEN_RESPONSE');
  return {
    access_token: data.access_token, refresh_token: data.refresh_token,
    ...(typeof data.id_token === 'string' ? { id_token: data.id_token } : {}),
    scopes: data.scope.split(/\s+/), expires_at: Date.now() + data.expires_in * 1000,
  };
}

export function hasPlanPermission(profile: { scopes?: string[] }): boolean {
  return !!profile.scopes?.includes('chatgpt.tokens.use.direct') && !!profile.scopes?.includes('resource.invoke');
}

export async function chatgptPlanStatus(path = defaultPlanProfile) {
  const p = await readProfile(path);
  return { registered: !!p?.client_id, signedIn: !!p?.access_token,
    planUsage: !!p && hasPlanPermission(p), email: p?.email ?? null,
    expiresAt: p?.expires_at ? new Date(p.expires_at).toISOString() : null };
}

export async function chatgptPlanAccessToken(path = defaultPlanProfile): Promise<string> {
  return profileLock(path, async () => {
    let p = await readProfile(path);
    if (!p?.client_id || !p.access_token || !p.refresh_token) throw new Error('CHATGPT_LOGIN_REQUIRED: run npm run chatgpt:login');
    if (!hasPlanPermission(p)) throw new Error('CHATGPT_PLAN_PERMISSION_REQUIRED');
    if (!p.expires_at || p.expires_at < Date.now() + 90_000) {
      const tokens = await exchange({ grant_type: 'refresh_token', client_id: p.client_id, refresh_token: p.refresh_token });
      p = { ...p, ...tokens };
      await saveProfile(path, p);
      if (!hasPlanPermission(p)) throw new Error('CHATGPT_PLAN_PERMISSION_REQUIRED');
    }
    return p.access_token!;
  });
}

export async function listChatgptPlanModels(path = defaultPlanProfile) {
  const token = await chatgptPlanAccessToken(path);
  const response = await fetch(`${RESOURCE}/models`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(25_000) });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`CHATGPT_MODELS_FAILED: HTTP ${response.status}`); }
  const value = await response.json() as { models?: { slug: string; display_name: string; visibility?: string }[] };
  if (!Array.isArray(value.models)) throw new Error('CHATGPT_INVALID_MODEL_CATALOG');
  return value.models.filter(m => m.visibility === 'list').map(m => ({ slug: m.slug, name: m.display_name }));
}

export async function logoutChatgptPlan(path = defaultPlanProfile) {
  return profileLock(path, async () => {
    const p = await readProfile(path);
    if (!p) return { signedIn: false, remoteRevocationConfirmed: true };
    let confirmed = !p.refresh_token;
    if (p.refresh_token && p.client_id) for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(`${ISSUER}/api/accounts/oauth/revoke`, {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: p.refresh_token, token_type_hint: 'refresh_token', client_id: p.client_id }),
          signal: AbortSignal.timeout(10_000),
        });
        await response.body?.cancel();
        confirmed = response.status === 200;
        if (confirmed || response.status < 500) break;
      } catch { /* Clear local credentials even when remote revocation is unavailable. */ }
      if (!attempt) await new Promise(done => setTimeout(done, 500));
    }
    await saveProfile(path, { client_id: p.client_id, ext_agent_host_id: p.ext_agent_host_id, subject: p.subject, email: p.email });
    return { signedIn: false, remoteRevocationConfirmed: confirmed,
      ...(!confirmed ? { action: 'Remote revocation was not confirmed. Disconnect Mewa in ChatGPT Settings.' } : {}) };
  });
}

/** Local personal-project OAuth. The loopback page is the only place that holds
 * an authorization URL; no OAuth code, hint or token is printed to the console. */
export async function loginChatgptPlan(options: { path?: string; onReady(url: string): void; timeoutMs?: number; signal?: AbortSignal }) {
  const path = options.path ?? defaultPlanProfile;
  return profileLock(path, async () => {
    const saved = await readProfile(path) ?? { ext_agent_host_id: `urn:uuid:${randomUUID()}` };
    await saveProfile(path, saved);
    const state = randomBytes(32).toString('base64url'), nonce = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    let redirectUri = '', authorizationUrl = '', consumed = false;
    let resolveResult!: (value: void) => void, rejectResult!: (error: Error) => void;
    const result = new Promise<void>((yes, no) => { resolveResult = yes; rejectResult = no; });
    const server = createServer(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action https://auth.openai.com; frame-ancestors 'none'");
      if (req.headers.host !== new URL(redirectUri).host) { res.writeHead(400).end(); return; }
      const url = new URL(req.url ?? '/', redirectUri);
      if (req.method !== 'GET') { res.writeHead(405).end(); return; }
      if (url.pathname === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end('<!doctype html><title>Mewa · ChatGPT</title><main style="max-width:560px;margin:12vh auto;font:18px system-ui;line-height:1.7"><h1>Mewa 本地模型对比</h1><p>连接你的 ChatGPT 账号，授权本地 Mewa 使用套餐额度。测试不使用 OpenAI API Key，不自动回退到美元计费。</p><p>请在 ChatGPT 的 Usage 设置中关闭额外 credits 消耗。</p><p><a href="/authorize">Continue with ChatGPT</a></p></main>'); return;
      }
      if (url.pathname === '/authorize') { res.writeHead(302, { Location: authorizationUrl }).end(); return; }
      if (url.pathname !== '/auth/callback') { res.writeHead(404).end(); return; }
      if (consumed || url.searchParams.get('state') !== state) { res.writeHead(400).end('Invalid or expired login state.'); return; }
      consumed = true;
      try {
        if (url.searchParams.has('error')) throw new Error('CHATGPT_AUTHORIZATION_DECLINED');
        const clientId = url.searchParams.get('client_id') ?? saved.client_id;
        if (!clientId || clientId === 'dynamic_agent_client' || saved.client_id && clientId !== saved.client_id) throw new Error('CHATGPT_CLIENT_MISMATCH');
        const code = url.searchParams.get('code');
        if (!code) throw new Error('CHATGPT_AUTHORIZATION_CODE_MISSING');
        // Preserve registration even if an expired code requires another login.
        await saveProfile(path, { ...saved, client_id: clientId });
        const tokens = await exchange({ grant_type: 'authorization_code', client_id: clientId, code,
          code_verifier: verifier, redirect_uri: redirectUri });
        if (!tokens.id_token) throw new Error('CHATGPT_ID_TOKEN_MISSING');
        const { payload } = await jwtVerify(tokens.id_token, jwks, { issuer: ISSUER, audience: clientId, algorithms: ['RS256'], requiredClaims: ['exp', 'sub', 'nonce'] });
        if (payload.nonce !== nonce || !payload.sub || saved.subject && payload.sub !== saved.subject) throw new Error('CHATGPT_IDENTITY_MISMATCH');
        await saveProfile(path, { ...saved, ...tokens, client_id: clientId, subject: payload.sub,
          email: typeof payload.email === 'string' ? payload.email : undefined });
        if (!hasPlanPermission(tokens)) throw new Error('CHATGPT_PLAN_PERMISSION_REQUIRED');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end('<!doctype html><title>Mewa 已连接</title><h1>已连接 ChatGPT 套餐</h1><p>可以返回 Codex 继续本地测试。</p><a href="https://chatgpt.com/settings/usage">查看套餐用量与 credits 设置</a>');
        resolveResult();
      } catch (error) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('ChatGPT 登录未完成。请返回终端查看安全错误提示。');
        rejectResult(error instanceof Error ? error : new Error('CHATGPT_LOGIN_FAILED'));
      }
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('CHATGPT_CALLBACK_UNAVAILABLE');
    const localUrl = `http://127.0.0.1:${address.port}`;
    redirectUri = `${localUrl}/auth/callback`;
    const params = new URLSearchParams({ client_id: saved.client_id ?? 'dynamic_agent_client',
      ext_agent_host_id: saved.ext_agent_host_id, response_type: 'code', redirect_uri: redirectUri, scope: SCOPE,
      resource: RESOURCE, state, nonce, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      ...(!saved.client_id ? { agent_name_hint: 'Mewa' } : {}),
      ...(saved.id_token ? { id_token_hint: saved.id_token } : {}),
    });
    authorizationUrl = `${ISSUER}/api/accounts/authorize?${params}`;
    const timer = setTimeout(() => rejectResult(new Error('CHATGPT_LOGIN_TIMEOUT')), options.timeoutMs ?? 15 * 60_000);
    // Let an in-flight token exchange finish atomically before releasing its lock.
    const abort = () => { if (!consumed) rejectResult(new Error('CHATGPT_LOGIN_CANCELLED')); };
    options.signal?.addEventListener('abort', abort, { once: true });
    try { if (options.signal?.aborted) abort(); options.onReady(localUrl); await result; return await chatgptPlanStatus(path); }
    finally { options.signal?.removeEventListener('abort', abort); clearTimeout(timer); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  });
}
