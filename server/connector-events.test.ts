import test from "node:test";
import assert from "node:assert/strict";
import { createConnectorEventService, type ConnectorEventState, type ConnectorEventScope, type ConnectorWakeEvent, type ConnectorEventOptions } from "./connector-events.js";

type Json = Record<string, unknown>;
const scope = (ownerId = "owner-a", text = "请持续留意我的邮箱，有新邮件时帮我判断是否重要。", messageId = "request-1"): ConnectorEventScope => ({
  ownerId, agentId: `agent-${ownerId}`, conversationId: `chat-${ownerId}`, runId: "run-1", subscriptionRequest: { messageId, text },
});
function fixture(read: ConnectorEventOptions["read"] = async () => ({ messages: [] })) {
  let clock = Date.parse("2026-10-12T04:00:00Z");
  let state: ConnectorEventState = { watches: [], pendingEvents: [] };
  let disk = structuredClone(state);
  let rejectCommit = false;
  const emitted: ConnectorWakeEvent[] = [];
  const calls: { name: string; args: Json; scope: ConnectorEventScope }[] = [];
  const options: ConnectorEventOptions = {
    now: () => clock, state: () => state,
    commit() { if (rejectCommit) { rejectCommit = false; state = structuredClone(disk); throw new Error("disk failed"); } disk = structuredClone(state); },
    read: async (name, args, own) => { calls.push({ name, args, scope: own }); return read(name, args, own); },
    enqueue: event => { if (!emitted.some(item => item.id === event.id)) emitted.push(event); },
  };
  let service = createConnectorEventService(options);
  return {
    get service() { return service; }, get state() { return state; }, options, calls, emitted,
    advance(ms = 60_000) { clock += ms; }, failCommit() { rejectCommit = true; },
    restart() { service.close(); state = structuredClone(disk); service = createConnectorEventService(options); },
    watch: (own = scope(), args: Json = { source: "google_mail", intervalSeconds: 60 }) => service.execute("watch_connector_events", args, own),
  };
}

test("a Google grant or one-off read never subscribes; only an actual explicit user request can start a private watch", async () => {
  const f = fixture();
  for (const own of [
    { ...scope(), subscriptionRequest: undefined }, scope("owner-a", "读一下我的邮箱"), scope("owner-a", "我已经授权 Google 邮箱了"),
    scope("owner-a", "不要持续监控我的邮箱"), scope("owner-a", "Please don't monitor my inbox"),
  ]) assert.equal((await f.watch(own)).code, "CONNECTOR_EXPLICIT_REQUEST_REQUIRED");
  assert.equal(f.calls.length, 0); assert.equal(f.state.watches.length, 0);
  assert.equal((await f.watch({ ...scope(), readOnly: true })).code, "CONNECTOR_READ_ONLY");
  assert.equal((await f.watch({ ...scope(), conversationId: "" })).code, "CONNECTOR_PRIVATE_CHAT_REQUIRED");
  assert.equal((await f.watch(scope(), { source: "google_mail", intervalSeconds: 30 })).code, "CONNECTOR_INVALID_INPUT");
  assert.deepEqual(f.service.definitions(true).map(item => item.function.name), ["list_connector_watches"]);
  const result = await f.watch();
  assert.equal(result.created, true); assert.equal(result.requiresApproval, false);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].scope.readOnly, true);
  assert.equal(f.emitted.length, 0);
});

test("mail baseline is silent, incremental reads are owner isolated, bounded by interval, and deduplicate after restart", async () => {
  let fresh = false;
  const f = fixture(async (_name, _args, own) => ({ messages: [{ id: `${own.ownerId}-old` }, ...(fresh ? [{ id: `${own.ownerId}-new`, threadId: "thread" }] : [])] }));
  await f.watch(); await f.watch(scope("owner-b"));
  assert.equal(f.emitted.length, 0);
  fresh = true;
  f.advance(30_000); await f.service.tick(); assert.equal(f.calls.length, 2);
  f.advance(30_000); await f.service.tick();
  assert.equal(f.emitted.length, 2);
  for (const own of ["owner-a", "owner-b"]) {
    const event = f.emitted.find(item => item.ownerId === own)!;
    assert(event.summary.includes(`${own}-new`)); assert(!event.summary.includes(`${own}-old`));
    assert.equal(event.conversationId, `chat-${own}`);
    assert.equal(f.calls.filter(item => item.scope.ownerId === own).length, 2);
  }
  assert.match(String(f.calls[2].args.query), /after:1791777598$/);
  const list = await f.service.execute("list_connector_watches", {}, scope());
  assert.equal((list.watches as Json[]).length, 1); assert(!("cursor" in (list.watches as Json[])[0]));
  assert.equal((await f.watch()).alreadyWatching, true);
  f.restart(); f.advance(); await f.service.tick();
  assert.equal(f.emitted.length, 2); assert.equal(f.state.pendingEvents.length, 0);
});

test("calendar snapshots follow exact platform pagination and wake only on new or changed signatures", async () => {
  let changed = false;
  const f = fixture(async (name, args) => {
    assert.equal(name, "google_calendar_events"); assert.equal(args.calendarId, "primary");
    assert(args.timeMin && args.timeMax); assert.equal(args.limit, 50);
    if (!args.pageToken) return { events: [{ id: "event-a", etag: changed ? "a-v2" : "a-v1", summary: "Project", start: { dateTime: "2026-10-13T09:00:00Z" } }], nextPageToken: "next" };
    assert.equal(args.pageToken, "next");
    return { events: [{ id: "event-b", etag: "b-v1" }, ...(changed ? [{ id: "event-c", etag: "c-v1", summary: "New meeting" }] : [])] };
  });
  await f.watch(scope("owner-a", "请持续关注我的日历，有变化时提醒我。"), { source: "google_calendar", intervalSeconds: 60 });
  assert.equal(f.calls.length, 2); assert.equal(f.emitted.length, 0);
  changed = true; f.advance(); await f.service.tick();
  assert.equal(f.emitted.length, 2);
  const changes = f.emitted.map(item => JSON.parse(item.summary).change);
  assert.deepEqual(changes.map(item => item.change).sort(), ["new", "updated"]);
  assert(changes.some(item => item.eventId === "event-a" && item.title === "Project"));
  f.restart(); f.advance(); await f.service.tick(); assert.equal(f.emitted.length, 2);
});

test("a partial failed page does not advance the cursor or emit, and a transient error backs off before retry", async () => {
  let phase = "baseline", failSecond = true;
  const f = fixture(async (_name, args) => {
    if (phase === "baseline") return { messages: [{ id: "old" }] };
    if (!args.pageToken) return { messages: [{ id: "new" }], nextPageToken: "page-2" };
    if (failSecond) return { error: "Try later", code: "GOOGLE_HTTP_503" };
    return { messages: [{ id: "new-2" }] };
  });
  await f.watch();
  const cursor = structuredClone(f.state.watches[0].cursor);
  phase = "new"; f.advance(); await f.service.tick();
  assert.deepEqual(f.state.watches[0].cursor, cursor); assert.equal(f.emitted.length, 0);
  assert.equal(f.state.watches[0].status, "error"); assert.equal(f.state.watches[0].error?.code, "GOOGLE_HTTP_503");
  const calls = f.calls.length; f.advance(); await f.service.tick(); assert.equal(f.calls.length, calls);
  failSecond = false; f.advance(); await f.service.tick();
  assert.equal(f.emitted.length, 2); assert.equal(f.state.watches[0].status, "active");
  assert(!f.state.watches[0].error);
});

test("authorization loss disconnects the subscription without requesting OAuth or silently resuming", async () => {
  let disconnected = false;
  const f = fixture(async (name, _args, own) => {
    assert.equal(name, "google_mail_search"); assert.equal(own.readOnly, true);
    return disconnected ? { error: "请重新连接", code: "GOOGLE_NOT_CONNECTED" } : { messages: [] };
  });
  await f.watch(); disconnected = true; f.advance(); await f.service.tick();
  assert.equal(f.state.watches[0].status, "disconnected");
  const calls = f.calls.length; disconnected = false; f.advance(86_400_000); await f.service.tick();
  assert.equal(f.calls.length, calls); assert.equal(f.emitted.length, 0);
  assert.equal((await f.watch(scope("owner-a", "请重新监控我的邮箱", "request-2"))).created, true);
  assert.equal(f.state.watches[1].status, "active");
});

test("a durable outbox replays after delivery failure or restart with a stable id", async () => {
  let fresh = false;
  const f = fixture(async () => ({ messages: [{ id: fresh ? "new" : "old" }] }));
  await f.watch();
  const enqueue = f.options.enqueue;
  let deliveredId = "";
  f.options.enqueue = async event => { deliveredId = event.id; throw new Error("queue unavailable"); };
  fresh = true; f.advance(); await assert.rejects(f.service.tick(), /queue unavailable/);
  assert.equal(f.state.pendingEvents.length, 1); assert(f.state.watches[0].cursor.seen.new);
  f.restart(); f.options.enqueue = enqueue;
  await f.service.tick();
  assert.equal(f.emitted.length, 1); assert.equal(f.emitted[0].id, deliveredId); assert.equal(f.state.pendingEvents.length, 0);
  f.advance(); await f.service.tick(); assert.equal(f.emitted.length, 1);
});

test("commit rollback replaces state references without losing unread changes", async () => {
  let fresh = false;
  const f = fixture(async () => ({ messages: [{ id: fresh ? "new" : "old" }] }));
  await f.watch(); const cursor = structuredClone(f.state.watches[0].cursor);
  fresh = true; f.failCommit(); f.advance(); await f.service.tick();
  assert.deepEqual(f.state.watches[0].cursor, cursor); assert.equal(f.emitted.length, 0);
  f.advance(120_000); await f.service.tick(); assert.equal(f.emitted.length, 1);
  f.restart(); f.advance(); await f.service.tick(); assert.equal(f.emitted.length, 1);
});

test("stop is owner-bound and prevents an already in-flight snapshot from queuing a wake", async () => {
  let release: (() => void) | undefined;
  let pending = false;
  const f = fixture(async () => {
    if (pending) await new Promise<void>(resolve => { release = resolve; });
    return { messages: [{ id: pending ? "new" : "old" }] };
  });
  await f.watch(); const watchId = f.state.watches[0].id;
  assert.equal((await f.service.execute("stop_connector_watch", { watchId }, scope("owner-b"))).code, "CONNECTOR_WATCH_NOT_FOUND");
  pending = true; f.advance(); const tick = f.service.tick();
  await new Promise(resolve => setImmediate(resolve)); assert(release);
  const stopped = await f.service.execute("stop_connector_watch", { watchId }, scope());
  assert.equal(stopped.stopped, true); assert.equal(stopped.requiresApproval, false);
  release(); await tick;
  assert.equal(f.emitted.length, 0); assert.equal(f.state.pendingEvents.length, 0);
  const calls = f.calls.length; f.advance(86_400_000); await f.service.tick(); assert.equal(f.calls.length, calls);
});
