// Local-only, isolated PostgreSQL + real provider + real tools playground.
// Run: node --env-file=.env --import tsx scripts/qa-agent-tools.ts
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { createServer as createViteServer } from 'vite';
import { createAgentPlatform } from '../server/agent-platform.js';
import { createAsyncMewaServerWithPostgres } from '../server/async-postgres-app.js';
import { createManagedRunner } from '../server/managed-runner.js';
import { chatProviderConfig } from '../server/provider-config.js';

const original = new URL(process.env.MEWA_DATABASE_URL || '');
if (!['localhost', '127.0.0.1', '[::1]'].includes(original.hostname)) throw Error('QA requires a local PostgreSQL server');
const directory = resolve('.data/agent-tools-20261030'); mkdirSync(directory, { recursive: true });
const previous = process.argv.includes('--resume') ? JSON.parse(readFileSync(resolve(directory, 'launch.json'), 'utf8')) : undefined;
const schema = previous?.schema ?? `qa_tools_${randomUUID().replaceAll('-', '')}`;
const admin = new Pool({ connectionString: original.href });
if (!previous) await admin.query(`CREATE SCHEMA ${schema}`); await admin.end();
const connection = new URL(original); connection.searchParams.set('options', `-c search_path=${schema}`);
// Never inherit commerce, SMTP, existing task queues, or live Google credentials.
for (const name of Object.keys(process.env)) if (name.startsWith('MEWA_') && !/^MEWA_(?:AI_|OPENAI_|CHATGPT_PLAN_|AGENT_WEB_|DOUBAO_SEARCH_|WEB_SEARCH_|DOCLING_|BROWSER_DNS_)/.test(name)) delete process.env[name];
const credentialKey = previous?.credentialKey ?? randomBytes(32).toString('base64');
const authSecret = previous?.authSecret ?? randomBytes(32).toString('hex');
writeFileSync(resolve(directory, 'launch.json'), JSON.stringify({ schema, credentialKey, authSecret }), { mode: 0o600 });
Object.assign(process.env, {
  MEWA_DATABASE_URL: connection.href, MEWA_TASK_QUEUE_SCHEMA: `${schema}_jobs`,
  MEWA_CREDENTIAL_KEY: credentialKey, MEWA_MANAGED_STATE: 'true',
  MEWA_AGENT_EMBEDDED_WORKER: 'false', MEWA_AGENT_CODE_ENABLED: 'true',
  MEWA_BROWSER_ENABLED: 'true', MEWA_BROWSER_PROVIDER: 'local', MEWA_RUNTIME_ROLE: 'combined',
});
const provider = chatProviderConfig();
provider.onRequest = receipt => appendFileSync(resolve(directory, 'model-requests.jsonl'), JSON.stringify(receipt) + '\n');
let code = '';
const auth = { secret: authSecret, sendCode: async (_email: string, value: string) => { code = value; } };
const platform = (await createAgentPlatform({ provider }))!;
const server = await createAsyncMewaServerWithPostgres({ platform, provider, auth });
server.attachBackgroundRunner({ waitUntil(work) { void work.catch(error => console.error('QA maintenance', error.message)); }, run: createManagedRunner(server, platform) });
await new Promise<void>(done => server.httpServer.listen(8787, '127.0.0.1', done));
let cookie = '';
async function api(path: string, body?: unknown) {
  const response = await fetch(`http://127.0.0.1:8787/api${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json(); if (!response.ok) throw Error(`${path}: ${JSON.stringify(data)}`);
  return { data, response };
}
const challenge = await api('/auth/code', { email: 'agent-tools-qa@example.test' });
const verified = await api('/auth/verify', { challengeId: challenge.data.challengeId, code });
cookie = verified.response.headers.get('set-cookie')!.split(';')[0];
if (!previous) await api('/auth/onboard', { name: '本地工具测试', avatar: '/avatars/onboard-1.svg', agent: { name: 'Mewa', avatar: '/avatars/corn.png' } });
const { data: bootstrap } = await api('/bootstrap');
const owner = bootstrap.principals.find((p: { kind: string }) => p.kind === 'human');
const agent = bootstrap.principals.find((p: { kind: string }) => p.kind === 'agent');
if (!previous) await platform.billing.grant(owner.id, 'pro', new Date(Date.now() + 86400000 * 7).toISOString(), 'isolated local tools QA');
const chat = bootstrap.conversations.find((c: { kind: string; memberIds: string[] }) => c.kind === 'direct' && c.memberIds.includes(agent.id));
writeFileSync(resolve(directory, 'session.json'), JSON.stringify({ cookie, ownerId: owner.id, agentId: agent.id, conversationId: chat.id, schema, connectionString: connection.href }, null, 2), { mode: 0o600 });
writeFileSync(resolve(directory, 'platform-catalog.json'), JSON.stringify(platform.definitions(), null, 2));
const vite = await createViteServer({ server: { host: '127.0.0.1', port: 4173, strictPort: true }, plugins: [{ name: 'qa-local-login', configureServer(vite) {
  vite.middlewares.use('/__qa/login', (_req, res) => { res.setHeader('Set-Cookie', `${cookie}; HttpOnly; SameSite=Lax; Path=/`); res.statusCode = 302; res.setHeader('Location', `/chat/${chat.id}`); res.end(); });
} }] });
await vite.listen();
console.log(JSON.stringify({ ready: true, web: 'http://127.0.0.1:4173/__qa/login', api: 8787, schema, ownerId: owner.id, agentId: agent.id, conversationId: chat.id, model: provider.model, tools: platform.definitions().length }));
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, async () => { if (stopping) return; stopping = true; await vite.close(); await server.close(); process.exit(0); });
