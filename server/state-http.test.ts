import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import { createServer } from 'node:http';
import { stateRoute } from './state-http.js';
import { createStateCommands } from './state-commands.js';
import type { Database } from './seed.js';

function deferred() {
  let resolve!: () => void, reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}
async function fixture(t: TestContext) {
  const initial: Database = { version: 1, revision: 0, principals: [], conversations: [], messages: [], requests: {}, friendsByActor: {} };
  const gates: { entered: ReturnType<typeof deferred>; ack: ReturnType<typeof deferred> }[] = [], allGates: typeof gates = [];
  let stored = structuredClone(initial), writes = 0;
  const commands = createStateCommands({ initial, adapter: {
    async acquire() { return async () => {}; },
    async loadIfChanged(revision) { return revision === stored.revision ? undefined : structuredClone(stored); },
    async persist(draft) { const gate = gates.shift(); if (gate) { gate.entered.resolve(); await gate.ack.promise; } stored = structuredClone(draft); writes++; },
  } });
  const app = express(); app.use(express.json());
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as import('node:net').AddressInfo).port;
  t.after(async () => { for (const gate of allGates) gate.ack.resolve(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await commands.close(); });
  const register = (handler: RequestHandler) => {
    app.post('/write', stateRoute(commands, handler));
    app.use(((error, _req, res, _next) => { res.status(503).json({ error: error.message }); }) as ErrorRequestHandler);
  };
  const send = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/write`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    return { status: response.status, headers: response.headers, data: await response.json() };
  };
  return { commands, register, send, writes: () => writes,
    gate() { const gate = { entered: deferred(), ack: deferred() }; gates.push(gate); allGates.push(gate); return gate; },
  };
}

test('HTTP status, headers, cookies and a copied response DTO are released only after commit acknowledgement', async t => {
  const f = await fixture(t), dto = { id: 'original', nested: { value: 1 } };
  f.register((req, res) => {
    assert.deepEqual(req.body, {}, 'a completely parsed JSON body remains a valid live request');
    assert.equal(req.aborted, false);
    f.commands.db.friendsByActor.owner = ['friend']; f.commands.markDirty();
    res.status(201).set('X-Result', 'committed').cookie('session', 'committed', { httpOnly: true }).json(dto);
  });
  const gate = f.gate(); let settled = false;
  const pending = f.send().then(result => { settled = true; return result; });
  await gate.entered.promise;
  assert.equal(settled, false); assert.deepEqual(f.commands.snapshot().friendsByActor, {});
  dto.id = 'mutated'; dto.nested.value = 2;
  gate.ack.resolve();
  const response = await pending;
  assert.equal(response.status, 201); assert.equal(response.headers.get('x-result'), 'committed');
  assert.match(response.headers.get('set-cookie')!, /session=committed;.*HttpOnly/);
  assert.deepEqual(response.data, { id: 'original', nested: { value: 1 } });
  assert.deepEqual(f.commands.snapshot().friendsByActor.owner, ['friend']);
});

test('failed persistence discards every queued success response and cookie with its private draft', async t => {
  const f = await fixture(t);
  f.register((_req, res) => {
    f.commands.db.friendsByActor.owner = ['uncommitted']; f.commands.markDirty();
    res.status(201).set('X-Uncommitted', 'never').cookie('session', 'never').json({ success: true });
  });
  const gate = f.gate(), pending = f.send(); await gate.entered.promise;
  gate.ack.reject(new Error('commit failed'));
  const response = await pending;
  assert.equal(response.status, 503); assert.deepEqual(response.data, { error: 'commit failed' });
  assert.equal(response.headers.get('set-cookie'), null); assert.equal(response.headers.get('x-uncommitted'), null);
  assert.deepEqual(f.commands.snapshot().friendsByActor, {}); assert.equal(f.writes(), 0);
});

test('an async route is rejected before invoking its first side effect', async t => {
  const f = await fixture(t); let invoked = false;
  assert.throws(() => stateRoute(f.commands, async (_req, res) => { invoked = true; res.json({ ok: true }); }), /must be synchronous/);
  assert.equal(invoked, false); assert.equal(f.writes(), 0);
});

test('a non-async thenable route is rejected, rolls back and observes a later rejection', async t => {
  const f = await fixture(t), later = deferred();
  f.register((_req, res) => {
    f.commands.db.friendsByActor.owner = ['uncommitted']; f.commands.markDirty();
    res.json({ never: true });
    return later.promise.then(() => { throw new Error('late handler rejection'); });
  });
  const response = await f.send();
  assert.equal(response.status, 503); assert.match(response.data.error, /must be synchronous/);
  assert.equal(f.writes(), 0); assert.deepEqual(f.commands.snapshot().friendsByActor, {});
  later.resolve(); await new Promise<void>(resolve => setImmediate(resolve));
});

test('streaming and direct response mutation cannot bypass the acknowledgement barrier', async t => {
  for (const handler of [((_req, res) => { res.write('stream'); }) as RequestHandler, ((_req, res) => { res.statusCode = 201; }) as RequestHandler]) {
    const f = await fixture(t); f.register(handler);
    const response = await f.send();
    assert.equal(response.status, 503); assert.match(response.data.error, /not supported|cannot run/);
    assert.equal(f.writes(), 0);
  }
});

test('middleware delegation is rejected and the legacy route is returned unchanged', async t => {
  const f = await fixture(t), handler: RequestHandler = (_req, _res, next) => next();
  assert.equal(stateRoute(undefined, handler), handler);
  f.register(handler);
  assert.match((await f.send()).data.error, /cannot delegate/);
});
