/** Real React + HTTP/WebSocket regression with synthetic data only.
 * node --import tsx scripts/qa-frontend-performance.ts
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once, EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import type { Bootstrap, Message } from '../src/types';
import { SnapshotDeltaPublisher } from '../src/lib/snapshot-delta';

const root = resolve(import.meta.dirname, '..');
const bundle = await build({
  stdin: { resolveDir: root, loader: 'tsx', contents: `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { useMewa } from './src/lib/client';
    import { InitiativePage } from './src/components/InitiativePage';
    function Fixture() {
      const [actor, setActor] = useState('alice');
      const [view, setView] = useState('ideas');
      const [ack, setAck] = useState('');
      const state = useMewa(actor);
      window.fixture = { state, setActor, setView };
      return <><p id="actor">{state.data?.principals[0]?.id}</p><p id="status">{state.status}</p>
        <button id="send" onClick={async () => { await state.mutate('/messages', { conversationId: actor + '-room', text: 'committed' }); setAck(actor); }}>Send</button>
        <p id="ack">{ack}</p><p id="messages">{state.data?.messages.map(m => m.text).join('|')}</p>
        <p id="replying">{state.data?.replying?.length ?? 0}</p><p id="revision">{state.data?.revision}</p>
        {state.data && <InitiativePage actorId={actor} view={view} data={state.data} onOpenChat={async () => {}}
          startChat={async () => { throw new Error('Unused fixture action'); }} renderChat={() => null} />}</>;
    }
    createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture /></React.StrictMode>);
  ` },
  bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
  define: { 'process.env.NODE_ENV': '"development"' },
});
let revision = 1, broadcastMutation = false, replying = false, negotiateDelta = true;
let bootstrapGate: Promise<void> | undefined, releaseBootstrap: (() => void) | undefined;
const observed = new EventEmitter();
const counts = { bootstrap: 0, ideas: 0, goals: 0, messages: 0 };
const frames = { full: 0, delta: 0, legacy: 0 };
const saved: Message[] = [];
const snapshot = (actorId: string): Bootstrap => ({
  version: 1, revision, provider: 'demo', friendIds: [],
  principals: [
    { id: actorId, name: actorId, kind: 'human', avatar: '', bio: '', online: true },
    { id: `${actorId}-agent`, name: 'Companion', kind: 'agent', ownerId: actorId, avatar: '', bio: '', online: true },
  ],
  conversations: [{ id: `${actorId}-room`, kind: 'direct', name: 'Room', memberIds: [actorId, `${actorId}-agent`], createdAt: '2026-10-28T00:00:00Z' }],
  messages: saved.filter(message => message.senderId === actorId),
  ...(replying ? { replying: [{ conversationId: `${actorId}-room`, principalIds: [`${actorId}-agent`] }] } : {}),
});
const sockets = new WebSocketServer({ noServer: true });
const actors = new Map<import('ws').WebSocket, string>();
const publishers = new Map<import('ws').WebSocket, SnapshotDeltaPublisher>();
const publish = (override?: Bootstrap) => {
  for (const [socket, actor] of actors) {
    const publisher = publishers.get(socket);
    const frame = publisher ? publisher.next(override ?? snapshot(actor)) : { type: 'snapshot', data: override ?? snapshot(actor) };
    if (!frame) continue;
    if (frame.type === 'snapshot-delta') frames.delta++; else frames.legacy++;
    socket.send(JSON.stringify(frame));
  }
};
const server = createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://localhost');
  if (url.pathname === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><div id="root"></div><script src="/fixture.js"></script>'); return; }
  if (url.pathname === '/fixture.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundle.outputFiles[0].contents); return; }
  res.setHeader('Content-Type', 'application/json');
  if (url.pathname === '/api/bootstrap') {
    counts.bootstrap++;
    const data = snapshot(url.searchParams.get('actorId')!);
    observed.emit("bootstrap");
    await bootstrapGate;
    res.end(JSON.stringify(data)); return;
  }
  if (url.pathname.endsWith('/ideas')) { counts.ideas++; res.end(JSON.stringify({ items: [], attention: { status: 'ready' } })); return; }
  if (url.pathname.endsWith('/work')) { counts.goals++; res.end(JSON.stringify({ items: [] })); return; }
  if (url.pathname === '/api/messages') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const value = JSON.parse(body);
    const message: Message = { id: `message-${++counts.messages}`, conversationId: value.conversationId, senderId: value.actorId,
      text: `${value.text}-${counts.messages}`, createdAt: new Date().toISOString(), reactions: {} };
    saved.push(message); revision++;
    if (broadcastMutation) publish();
    res.setHeader('X-Mewa-Revision', String(revision)); res.end(JSON.stringify(message)); return;
  }
  res.statusCode = 404; res.end('{}');
});
server.on('upgrade', (req, socket, head) => sockets.handleUpgrade(req, socket, head, client => {
  const params = new URL(req.url!, 'http://localhost').searchParams;
  const actor = params.get('actorId')!;
  actors.set(client, actor);
  client.on('close', () => { actors.delete(client); publishers.delete(client); });
  if (negotiateDelta && params.get('protocol') === 'delta-v1') {
    const publisher = new SnapshotDeltaPublisher();
    publishers.set(client, publisher); frames.full++; observed.emit("full");
    client.send(JSON.stringify(publisher.initial(snapshot(actor))));
  } else { frames.legacy++; client.send(JSON.stringify({ type: 'snapshot', data: snapshot(actor) })); }
}));
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as import('node:net').AddressInfo).port;
const browser = await chromium.launch();
const errors: string[] = [];
try {
  const page = await browser.newPage();
  await page.clock.install();
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${port}`);
  await page.waitForFunction(() => document.querySelector('#actor')?.textContent === 'alice' && document.querySelector('.initiative-empty') && document.querySelector('#status')?.textContent === 'connected');
  assert.equal(counts.bootstrap, 1, 'StrictMode + WebSocket startup makes one bootstrap GET');
  assert.equal(counts.ideas, 1, 'ideas mount makes one GET');
  replying = true; publish();
  await page.waitForFunction(() => document.querySelector('#replying')?.textContent === '1');
  assert.equal(await page.locator('#revision').textContent(), '1', 'transient delta applies without a new durable revision');
  replying = false; publish();
  await page.waitForFunction(() => document.querySelector('#replying')?.textContent === '0');
  await page.evaluate(() => (window as any).fixture.setView('goals'));
  await page.waitForFunction(() => document.querySelector('.initiative-page--goals') && !document.querySelector('.skeleton-content'));
  assert.equal(counts.goals, 1, 'goals mount makes one GET');
  bootstrapGate = new Promise<void>(done => { releaseBootstrap = done; });
  const reconciliationStarted = once(observed, "bootstrap");
  const before = counts.bootstrap;
  const started = Date.now();
  await page.click('#send');
  await page.waitForFunction(() => document.querySelector('#ack')?.textContent === 'alice' && document.querySelector('#messages')?.textContent?.includes('committed-1'));
  const acknowledgementMs = Date.now() - started;
  assert(bootstrapGate, 'the mutation must acknowledge while reconciliation is still explicitly blocked');
  await page.clock.runFor(200); await reconciliationStarted;
  publish({ ...snapshot('alice'), revision: 1, messages: [], replying: [] });
  await page.clock.runFor(200);
  assert.ok(await page.locator('#messages').textContent().then(value => value?.includes('committed-1')), 'old WebSocket snapshot must not remove the committed message');
  assert.equal(counts.bootstrap, before + 1, 'missing commit broadcast triggers one background reconciliation');
  const reconciledResponse = page.waitForResponse(response => response.url().includes('/api/bootstrap'));
  releaseBootstrap!(); releaseBootstrap = undefined; bootstrapGate = undefined;
  await (await reconciledResponse).finished();
  await page.waitForFunction(() => (window as any).fixture.state.data?.revision === 2);
  broadcastMutation = true;
  const reconciled = counts.bootstrap;
  await page.click('#send');
  await page.waitForFunction(() => document.querySelector('#messages')?.textContent?.includes('committed-2'));
  await page.clock.runFor(200);
  assert.equal(counts.bootstrap, reconciled, 'a delivered commit snapshot avoids another bootstrap');
  const fullBefore = frames.full;
  const resynchronized = once(observed, "full");
  for (const socket of actors.keys()) socket.send(JSON.stringify({ type: 'snapshot-delta', protocol: 'delta-v1', baseSequence: 999,
    sequence: 1000, revision, changes: { messages: { remove: ['message-1'] } } }));
  await page.clock.runFor(2000); await resynchronized;
  assert.equal(frames.full, fullBefore + 1, 'a missing delta sequence reconnects for one complete baseline');
  await page.waitForFunction(() => document.querySelector('#status')?.textContent === 'connected');
  assert.ok((await page.locator('#messages').textContent())?.includes('committed-1'), 'invalid delta never removes a message');
  await page.evaluate(() => (window as any).fixture.setActor('bob'));
  await page.waitForFunction(() => document.querySelector('#actor')?.textContent === 'bob');
  assert.equal(await page.locator('#messages').textContent(), '', 'identity change clears private messages');
  negotiateDelta = false;
  const legacyPage = await browser.newPage();
  legacyPage.on('pageerror', error => errors.push(error.message));
  await legacyPage.goto(`http://127.0.0.1:${port}`);
  await legacyPage.waitForFunction(() => document.querySelector('#actor')?.textContent === 'alice' && document.querySelector('#status')?.textContent === 'connected');
  assert.ok((await legacyPage.locator('#messages').textContent())?.includes('committed-2'), 'the client accepts a legacy server full snapshot');
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, counts, frames, acknowledgementMs, checks: ['single initial GET per resource', 'committed response before slow reconciliation',
    'old WS rejected', 'WS catch-up skips bootstrap', 'same-revision transient delta', 'missing sequence reconnects with full snapshot', 'identity isolation', 'legacy server compatibility'] }, null, 2));
} finally {
  releaseBootstrap?.();
  await browser.close();
  for (const client of sockets.clients) client.terminate();
  sockets.close();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
