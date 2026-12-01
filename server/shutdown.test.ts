import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { createMewaServer } from "./app.js";
import type { AgentPlatform } from "./agent-platform.js";

test("platform shutdown failure still closes HTTP and WebSocket admissions", async t => {
  const directory = await mkdtemp(join(tmpdir(), "mewa-shutdown-"));
  const platform = { close: async () => { throw new Error("fixture platform cleanup failure"); } } as unknown as AgentPlatform;
  const server = createMewaServer({ auth: false, provider: {}, dataFile: join(directory, "db.json"), platform });
  t.after(async () => { await server.close().catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  await server.ready();
  await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address(); assert(address && typeof address !== "string");
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws?actorId=me`);
  await once(socket, "open"); const disconnected = once(socket, "close");
  const closing = server.close();
  assert.equal(server.close(), closing, "concurrent shutdown callers await the same drain");
  await assert.rejects(closing, /shutdown cleanup failed/);
  await disconnected;
  assert.equal(server.httpServer.listening, false);
});
