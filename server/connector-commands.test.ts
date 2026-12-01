import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { createStateCommands } from './state-commands.js';
import type { Database } from './seed.js';
import { createConnectorEventService, type ConnectorEventOptions, type ConnectorEventScope } from './connector-events.js';
import { createConnectorWebhookService, connectorWebhookSigningPayload } from './connector-webhooks.js';
import type { WakeInput } from './agent-wake.js';

function deferred<T = void>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}
function stateFixture(t: TestContext) {
  const initial: Database = { version: 1, revision: 0, principals: [], conversations: [], messages: [], friendsByActor: {}, requests: {}, agentWakes: { events: [], policies: {} } };
  const gates: { entered: ReturnType<typeof deferred<void>>; ack: ReturnType<typeof deferred<void>> }[] = [], allGates: typeof gates = [];
  let stored = structuredClone(initial), held = false, writes = 0;
  const commands = createStateCommands({ initial, adapter: {
    async acquire() { assert.equal(held, false); held = true; return async () => { held = false; }; },
    async loadIfChanged(revision) { return revision === stored.revision ? undefined : structuredClone(stored); },
    async persist(draft) {
      const gate = gates.shift();
      if (gate) { gate.entered.resolve(); await gate.ack.promise; }
      stored = structuredClone(draft); writes++;
    },
  } });
  t.after(async () => { for (const gate of allGates) gate.ack.resolve(); await commands.close(); });
  const enqueue = (event: WakeInput) => {
    assert.equal(commands.isMutating(), true, 'wake enqueue belongs to the same draft as its delivery receipt');
    const events = commands.db.agentWakes!.events;
    if (!events.some(item => item.id === event.id)) events.push({ ...event, status: 'pending', availableAt: 0 });
    return true;
  };
  return { commands, enqueue, held: () => held, writes: () => writes,
    nextCommit() { const gate = { entered: deferred(), ack: deferred() }; gates.push(gate); allGates.push(gate); return gate; },
  };
}
const scope: ConnectorEventScope = { ownerId: 'owner', agentId: 'agent', conversationId: 'chat', runId: 'test', subscriptionRequest: { messageId: 'request', text: '请持续留意我的邮箱，有新邮件时提醒我。' } };
function pollFixture(t: TestContext, read: ConnectorEventOptions['read'] = async () => ({ messages: [] })) {
  const f = stateFixture(t), { commands } = f;
  let clock = Date.parse('2026-10-28T12:00:00Z'), valid = true;
  const options: ConnectorEventOptions = {
    commands, commit: () => commands.markDirty(), now: () => clock,
    state: (write = false) => commands.db.connectorEvents ?? (write ? (commands.db.connectorEvents = { watches: [], pendingEvents: [] }) : { watches: [], pendingEvents: [] }),
    read: (...args) => { assert.equal(commands.isMutating(), false); assert.equal(f.held(), false, 'external read must not hold the state lease'); return read(...args); },
    enqueue: event => { f.enqueue({ ...event, eventId: event.id }); }, canPoll: () => valid,
  };
  const service = createConnectorEventService(options);
  t.after(() => service.close());
  return { ...f, options, service, advance: (ms = 60_000) => { clock += ms; }, revoke: () => { valid = false; },
    watch: () => service.execute('watch_connector_events', { source: 'google_mail', intervalSeconds: 60 }, scope),
  };
}

test('connector getters and failed lookups never initialize optional published collections', async t => {
  const f = pollFixture(t);
  assert.deepEqual(await f.service.execute('list_connector_watches', {}, scope), { watches: [] });
  assert.equal((await f.service.execute('stop_connector_watch', { watchId: 'missing' }, scope)).code, 'CONNECTOR_WATCH_NOT_FOUND');
  assert.equal(f.commands.snapshot().connectorEvents, undefined);
  assert.equal(f.writes(), 0);
});

test('watch reservation waits for storage; external polling permits unrelated commands and stale results cannot undo stop', async t => {
  const started = deferred(), read = deferred<Record<string, unknown>>();
  t.after(() => read.resolve({ messages: [] }));
  let reads = 0;
  const f = pollFixture(t, async () => { reads++; started.resolve(); return read.promise; });
  const gate = f.nextCommit(), pending = f.watch();
  await gate.entered.promise;
  assert.equal(reads, 0); assert.equal(f.commands.snapshot().connectorEvents, undefined);
  gate.ack.resolve(); await started.promise;
  const id = f.commands.snapshot().connectorEvents!.watches[0].id;
  await f.commands.mutate(() => { f.commands.db.friendsByActor.independent = ['done']; f.commands.markDirty(); });
  const stopped = await f.service.execute('stop_connector_watch', { watchId: id }, scope);
  assert.equal(stopped.stopped, true);
  read.resolve({ messages: [{ id: 'stale' }] }); await pending;
  const state = f.commands.snapshot().connectorEvents!;
  assert.equal(state.watches[0].status, 'stopped'); assert.equal(state.watches[0].cursor.initialized, false);
  assert.equal(state.pendingEvents.length, 0); assert.equal(f.commands.snapshot().agentWakes!.events.length, 0);
});

test('failed watch reservation starts no external read and retains no published watch', async t => {
  let reads = 0;
  const f = pollFixture(t, async () => { reads++; return { messages: [] }; });
  const gate = f.nextCommit(), pending = f.watch();
  await gate.entered.promise; gate.ack.reject(new Error('storage failed'));
  await assert.rejects(pending, /storage failed/);
  assert.equal(reads, 0); assert.equal(f.commands.snapshot().connectorEvents, undefined);
});

test('overlapping pollers compare the fresh watch cursor and discard older success or failure', async t => {
  const old = deferred<Record<string, unknown>>(), started = deferred();
  t.after(() => old.resolve({ messages: [] }));
  let calls = 0;
  const f = pollFixture(t, async () => {
    calls++;
    if (calls === 1) return { messages: [] };
    if (calls === 2) { started.resolve(); return old.promise; }
    return { messages: [{ id: 'newer' }] };
  });
  await f.watch(); f.advance();
  const slow = f.service.tick(); await started.promise;
  f.advance();
  const fresh = createConnectorEventService(f.options); t.after(() => fresh.close());
  await fresh.tick();
  const committed = structuredClone(f.commands.snapshot().connectorEvents!);
  old.resolve({ error: 'Old request lost authorization', code: 'GOOGLE_HTTP_401' }); await slow;
  assert.deepEqual(f.commands.snapshot().connectorEvents, committed);
  assert.equal(committed.watches[0].status, 'active');
  assert.equal(f.commands.snapshot().agentWakes!.events.length, 1);
});

test('fresh authorization is checked after external reads, before cursor and outbox publication', async t => {
  const response = deferred<Record<string, unknown>>(), started = deferred();
  t.after(() => response.resolve({ messages: [] }));
  let reads = 0;
  const f = pollFixture(t, async () => { if (++reads === 1) return { messages: [] }; started.resolve(); return response.promise; });
  await f.watch(); const before = structuredClone(f.commands.snapshot().connectorEvents!);
  f.advance(); const pending = f.service.tick(); await started.promise;
  f.revoke(); response.resolve({ messages: [{ id: 'private-new' }] }); await pending;
  assert.deepEqual(f.commands.snapshot().connectorEvents, before);
  assert.equal(f.commands.snapshot().agentWakes!.events.length, 0);
});

test('outbox removal and wake enqueue share one acknowledgement and replay atomically on failure', async t => {
  const f = pollFixture(t); await f.watch();
  const watch = f.commands.snapshot().connectorEvents!.watches[0];
  const event = { id: `connector:${watch.id}:stable`, ownerId: 'owner', agentId: 'agent', conversationId: 'chat', kind: 'connector' as const, summary: 'change', occurredAt: watch.createdAt };
  await f.commands.mutate(() => { f.commands.db.connectorEvents!.pendingEvents.push(event); f.commands.markDirty(); });
  const gate = f.nextCommit(), pending = f.service.tick();
  await gate.entered.promise;
  assert.equal(f.commands.snapshot().connectorEvents!.pendingEvents.length, 1);
  assert.equal(f.commands.snapshot().agentWakes!.events.length, 0);
  gate.ack.reject(new Error('storage failed')); await assert.rejects(pending, /storage failed/);
  assert.equal(f.commands.snapshot().connectorEvents!.pendingEvents.length, 1);
  assert.equal(f.commands.snapshot().agentWakes!.events.length, 0);
  await f.service.tick(); await f.service.tick();
  assert.equal(f.commands.snapshot().connectorEvents!.pendingEvents.length, 0);
  assert.equal(f.commands.snapshot().agentWakes!.events.length, 1);
});

async function hookFixture(t: TestContext) {
  const f = stateFixture(t), { commands } = f;
  const clock = Date.parse('2026-10-28T12:00:00Z');
  const service = createConnectorWebhookService({ commands, commit: () => commands.markDirty(), now: () => clock, enqueue: f.enqueue,
    state: (write = false) => commands.db.connectorWebhooks ?? (write ? (commands.db.connectorWebhooks = { subscriptions: [] }) : { subscriptions: [] }),
  });
  const app = express(); app.use(express.json()); service.registerPublic(app);
  service.registerOwner(app, { actor: () => ({ id: 'owner' }), assertOwner: () => ({ ownerId: 'owner', agentId: 'agent' }), conversation: () => 'chat' });
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = (server.address() as import('node:net').AddressInfo).port;
  const api = async (path: string, options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: options.method ?? (options.body ? 'POST' : 'GET'), headers: { 'Content-Type': 'application/json', ...options.headers }, ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
    return { status: response.status, data: await response.json() };
  };
  const create = () => api('/api/agents/agent/event-hooks', { body: { label: 'test' } });
  const deliver = (hook: { secret: string; hook: { endpoint: string } }) => {
    const event = { eventId: 'event-1', type: 'changed', summary: 'external event', occurredAt: new Date(clock).toISOString() };
    const stamp = String(clock / 1000), signature = createHmac('sha256', hook.secret).update(connectorWebhookSigningPayload(stamp, event)).digest('hex');
    return api(hook.hook.endpoint, { body: event, headers: { 'X-Mewa-Timestamp': stamp, 'X-Mewa-Signature': signature } });
  };
  return { ...f, api, create, deliver };
}

test('webhook GET is pure and creation exposes neither key nor success until committed', async t => {
  const f = await hookFixture(t);
  assert.deepEqual((await f.api('/api/agents/agent/event-hooks')).data, { hooks: [] });
  assert.equal(f.commands.snapshot().connectorWebhooks, undefined); assert.equal(f.writes(), 0);
  const gate = f.nextCommit(); let settled = false;
  const pending = f.create().then(result => { settled = true; return result; });
  await gate.entered.promise;
  assert.equal(settled, false); assert.equal(f.commands.snapshot().connectorWebhooks, undefined);
  gate.ack.reject(new Error('storage failed'));
  assert.equal((await pending).status, 503); assert.equal(f.commands.snapshot().connectorWebhooks, undefined);
  assert.equal((await f.create()).status, 201);
});

test('webhook receipt and wake are acknowledged atomically, failed delivery retries and concurrent duplicates enqueue once', async t => {
  const f = await hookFixture(t), hook = (await f.create()).data;
  const gate = f.nextCommit(); let settled = false;
  const pending = f.deliver(hook).then(result => { settled = true; return result; });
  await gate.entered.promise;
  assert.equal(settled, false); assert.equal(f.commands.snapshot().agentWakes!.events.length, 0);
  assert.equal(Object.keys(f.commands.snapshot().connectorWebhooks!.subscriptions[0].receipts).length, 0);
  gate.ack.reject(new Error('storage failed')); assert.equal((await pending).status, 503);
  assert.equal(f.commands.snapshot().agentWakes!.events.length, 0);
  const results = await Promise.all([f.deliver(hook), f.deliver(hook)]);
  assert.deepEqual(results.map(result => result.data.duplicate).sort(), [false, true]);
  assert.equal(f.commands.snapshot().agentWakes!.events.length, 1);
  assert.equal(Object.keys(f.commands.snapshot().connectorWebhooks!.subscriptions[0].receipts).length, 1);
});

test('webhook delivery queued behind revocation validates the committed hook instead of a stale signing key', async t => {
  const f = await hookFixture(t), hook = (await f.create()).data;
  const gate = f.nextCommit();
  const revoke = f.api(`/api/agents/agent/event-hooks/${hook.hook.id}`, { method: 'DELETE' });
  await gate.entered.promise;
  const delivery = f.deliver(hook);
  gate.ack.resolve();
  assert.equal((await revoke).status, 200); assert.equal((await delivery).status, 410);
  assert.equal(f.commands.snapshot().agentWakes!.events.length, 0);
});
