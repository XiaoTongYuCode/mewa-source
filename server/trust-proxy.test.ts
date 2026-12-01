import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMewaServer, trustedProxy } from "./app.js";

test("proxy configuration accepts a single trusted address and rejects broad or ambiguous trust", () => {
  assert.equal(trustedProxy(undefined), undefined);
  assert.equal(trustedProxy("  "), undefined);
  for (const value of ["loopback", "172.30.24.2", "127.0.0.1/32", "10.10.10.0/24", "::1", "2001:db8::/64"])
    assert.equal(trustedProxy(value), value);
  for (const value of ["true", "false", "1", "2", "0.0.0.0/0", "::/0", "127.0.0.1,10.0.0.1", "caddy", "10.0.0.1/33", "::1/129", "10.0.0.1/", "10.0.0.1/24/8", "10.0.0.1/-1"])
    assert.throws(() => trustedProxy(value), /MEWA_TRUST_PROXY/, value);
});

test("forwarded client IP is accepted only through the configured proxy", async () => {
  const previous = process.env.MEWA_TRUST_PROXY;
  const previousNodeEnv = process.env.NODE_ENV;
  const directory = mkdtempSync(join(tmpdir(), "mewa-proxy-test-"));
  // The test-only probe must not be intercepted by the production SPA fallback.
  process.env.NODE_ENV = "test";
  try {
    for (const [configured, expected] of [[undefined, "127.0.0.1"], ["172.30.24.2", "127.0.0.1"], ["127.0.0.1", "203.0.113.15"], ["loopback", "203.0.113.15"]] as const) {
      if (configured === undefined) delete process.env.MEWA_TRUST_PROXY;
      else process.env.MEWA_TRUST_PROXY = configured;
      const server = createMewaServer({ dataFile: join(directory, "db.json"), auth: false, provider: {} });
      server.app.get("/probe-client-ip", (req, res) => res.json({ ip: req.ip }));
      try {
        await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
        const port = (server.httpServer.address() as { port: number }).port;
        const response = await fetch(`http://127.0.0.1:${port}/probe-client-ip`, { headers: { "X-Forwarded-For": "198.51.100.90, 203.0.113.15" } });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).ip, expected, configured ?? "no trust");
      } finally { await server.close(); }
    }
  } finally {
    if (previous === undefined) delete process.env.MEWA_TRUST_PROXY;
    else process.env.MEWA_TRUST_PROXY = previous;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    rmSync(directory, { recursive: true, force: true });
  }
});
