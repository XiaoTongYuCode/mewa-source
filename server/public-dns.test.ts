import assert from "node:assert/strict";
import test from "node:test";
import { createPublicDnsResolver } from "./public-dns.js";
import { resolveBrowserAddress } from "./browser-egress.js";

test("explicit DNS configuration rejects ambiguous or model-controlled transports", () => {
  assert.throws(() => createPublicDnsResolver({ mode: "https://evil.example/dns" }));
  for (const servers of ["", "example.com", "1.1.1.1:53", "1.1.1.1,", "1.1.1.1,1.0.0.1,8.8.8.8,8.8.4.4,9.9.9.9"]) {
    assert.throws(() => createPublicDnsResolver({ servers }), servers);
  }
  assert.throws(() => createPublicDnsResolver({ mode: "cloudflare-doh", servers: "1.1.1.1" }));
});

test("DoH inspects both families and the browser rejects every mixed or fake-IP response", async () => {
  const types: number[] = [];
  const resolver = createPublicDnsResolver({ mode: "cloudflare-doh", dohQuery: async (hostname, type) => {
    assert.equal(hostname, "example.com"); types.push(type);
    return { Status: 0, Answer: type === 1 ? [{ type: 5, data: "edge.example.com" }, { type: 1, data: "8.8.8.8" }] : [{ type: 28, data: "2606:4700:4700::1111" }] };
  } });
  assert.deepEqual(await resolver("example.com"), [{ address: "8.8.8.8", family: 4 }, { address: "2606:4700:4700::1111", family: 6 }]);
  assert.deepEqual(types.sort((a, b) => a - b), [1, 28]);
  for (const bad of ["127.0.0.1", "198.18.1.170", "169.254.169.254"]) {
    const mixed = createPublicDnsResolver({ mode: "cloudflare-doh", dohQuery: async (_hostname, type) => ({ Status: 0,
      Answer: type === 1 ? [{ type: 1, data: "8.8.8.8" }, { type: 1, data: bad }] : [],
    }) });
    await assert.rejects(resolveBrowserAddress(new URL("https://example.com"), mixed), { code: "UNSAFE_URL" });
  }
  const privateV6 = createPublicDnsResolver({ mode: "cloudflare-doh", dohQuery: async (_hostname, type) => ({ Status: 0,
    Answer: type === 1 ? [{ type: 1, data: "8.8.8.8" }] : [{ type: 28, data: "::1" }],
  }) });
  await assert.rejects(resolveBrowserAddress(new URL("https://example.com"), privateV6), { code: "UNSAFE_URL" });
});

test("malformed, truncated and partial DNS failures fail closed without family or system fallback", async () => {
  for (const answer of [null, { Status: 3 }, { Status: 0, TC: true }, { Status: 0, Answer: {} }, { Status: 0, Answer: [null] },
    { Status: 0, Answer: [{ type: 1, data: "not-an-ip" }] }, { Status: 0, Answer: [{ type: 28, data: "::1" }] }]) {
    const resolver = createPublicDnsResolver({ mode: "cloudflare-doh", dohQuery: async () => answer });
    await assert.rejects(resolver("example.com"));
  }
  const resolver = createPublicDnsResolver({ mode: "cloudflare-doh", dohQuery: async (_host, type) => {
    if (type === 28) throw new Error("AAAA failed");
    return { Status: 0, Answer: [{ type: 1, data: "8.8.8.8" }] };
  } });
  await assert.rejects(resolver("example.com"), /AAAA failed/);
  for (const host of ["https://example.com", "example.com:443", "example.com\n", "-bad.example", "example..com"]) await assert.rejects(resolver(host));
});

test("DoH queries have a shared deadline that aborts unfinished network work", { timeout: 6000 }, async () => {
  let signal: AbortSignal | undefined;
  const resolver = createPublicDnsResolver({ mode: "cloudflare-doh", dohQuery: (_host, _type, currentSignal) => {
    signal = currentSignal; return new Promise(() => {});
  } });
  await assert.rejects(resolver("example.com"));
  assert.equal(signal?.aborted, true);
});
