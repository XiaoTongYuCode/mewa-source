import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request, type IncomingMessage } from "node:http";
import { connect, isIP, type Socket } from "node:net";
import { isPublicAddress } from "./agent-runtime.js";
import { createPublicDnsResolver, type PublicDnsResolver } from "./public-dns.js";

export class BrowserPolicyError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
export function browserPublicUrl(input: string): URL {
  let url: URL;
  try { url = new URL(input); } catch { throw new BrowserPolicyError("UNSAFE_URL", "仅允许访问公共 HTTP/HTTPS 网站。"); }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || (url.port && !['80', '443'].includes(url.port))
    || !host || /(^|\.)(localhost|local|internal|lan|invalid|test)$/.test(host) || (isIP(host) && !isPublicAddress(host))) {
    throw new BrowserPolicyError("UNSAFE_URL", "仅允许访问公共 HTTP/HTTPS 网站。");
  }
  return url;
}

type Address = { address: string; family: number };
export async function resolveBrowserAddress(url: URL, resolver: PublicDnsResolver = createPublicDnsResolver()): Promise<Address> {
  browserPublicUrl(url.href);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolver(host);
  if (!addresses.length || addresses.some(item => !isPublicAddress(item.address) || isIP(item.address) !== item.family)) {
    throw new BrowserPolicyError("UNSAFE_URL", "目标网站解析到了非公共网络，已阻止访问。");
  }
  return addresses.find(item => item.family === 4) ?? addresses[0];
}

/** Session-local authenticated forward proxy. Every TCP connection goes to a DNS-validated literal IP.
 * No upstream/environment proxy, automatic redirect, shared cookie jar, or direct-browser fallback. */
export async function createBrowserEgress(resolver: PublicDnsResolver = createPublicDnsResolver()) {
  const username = randomBytes(18).toString("hex"); const password = randomBytes(24).toString("hex");
  const authorization = Buffer.from(`Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`);
  const sockets = new Set<Socket>();
  let transferred = 0;
  const maxBytes = 128 * 1024 * 1024;
  const authenticate = (req: IncomingMessage) => {
    const actual = Buffer.from(req.headers["proxy-authorization"] ?? "");
    return actual.length === authorization.length && timingSafeEqual(actual, authorization);
  };
  const track = (socket: Socket) => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setTimeout(45_000, () => socket.destroy());
    socket.on("data", chunk => { transferred += chunk.length; if (transferred > maxBytes) for (const open of sockets) open.destroy(); });
  };
  const server = createServer(async (req, res) => {
    if (!authenticate(req)) { res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="Mewa browser"' }); res.end(); return; }
    try {
      if (transferred > maxBytes) throw new Error("budget");
      const url = browserPublicUrl(req.url ?? "");
      if (url.protocol !== "http:") throw new Error("scheme");
      const address = await resolveBrowserAddress(url, resolver);
      const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: url.host };
      delete headers["proxy-authorization"]; delete headers["proxy-connection"]; delete headers.connection;
      delete headers.upgrade;
      const upstream = request({ hostname: address.address, family: address.family, port: Number(url.port) || 80,
        method: req.method, path: `${url.pathname}${url.search}`, headers, agent: false, timeout: 30_000 }, response => {
        res.writeHead(response.statusCode ?? 502, response.headers); response.pipe(res);
      });
      upstream.on("socket", track);
      upstream.on("timeout", () => upstream.destroy());
      upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.on("aborted", () => upstream.destroy()); res.on("close", () => upstream.destroy()); req.pipe(upstream);
    } catch { res.writeHead(403); res.end("Mewa browser network policy blocked this request."); }
  });
  server.on("connection", track);
  server.on("upgrade", (_req, socket) => socket.destroy());
  server.on("connect", (req, client, head) => {
    void (async () => {
      if (!authenticate(req)) { client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Mewa browser"\r\n\r\n'); return; }
      try {
        if (transferred > maxBytes || !req.url || !req.url.endsWith(":443")) throw new Error("connect");
        const url = browserPublicUrl(`https://${req.url}/`);
        const address = await resolveBrowserAddress(url, resolver);
        if (client.destroyed) return;
        const upstream = connect({ host: address.address, family: address.family, port: 443 }); track(upstream);
        upstream.once("connect", () => {
          if (client.destroyed) { upstream.destroy(); return; }
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          client.pipe(upstream); upstream.pipe(client);
        });
        upstream.on("error", () => client.destroy()); client.on("close", () => upstream.destroy());
        upstream.on("close", () => client.destroy());
      } catch { client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); }
    })();
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Proxy did not bind");
  return {
    proxy: { server: `http://127.0.0.1:${address.port}`, username, password, bypass: "<-loopback>" },
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}
