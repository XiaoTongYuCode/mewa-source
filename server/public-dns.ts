import { lookup, Resolver } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";

export type PublicDnsAddress = { address: string; family: number };
export type PublicDnsResolver = (hostname: string) => Promise<PublicDnsAddress[]>;
const DEADLINE_MS = 4000;
const MAX_BODY = 64 * 1024;

interface PublicDnsOptions {
  mode?: string;
  servers?: string;
  /** Trusted test dependency; never supplied by an HTTP request or Agent. */
  dohQuery?: (hostname: string, type: 1 | 28, signal: AbortSignal) => Promise<unknown>;
}

function dnsError() { return new Error("Public DNS lookup failed; no fallback was attempted."); }

/** Cloudflare's fixed public endpoint: system DNS and environment proxies are not consulted.
 * TLS still verifies cloudflare-dns.com. Redirects, alternate endpoints and certificates
 * supplied by the caller are not accepted. Address policy remains the consumer's job. */
async function cloudflareQuery(hostname: string, type: 1 | 28, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "1.1.1.1", servername: "cloudflare-dns.com", port: 443,
      method: "GET", path: `/dns-query?${new URLSearchParams({ name: hostname, type: String(type) })}`,
      headers: { host: "cloudflare-dns.com", accept: "application/dns-json" },
      agent: false, signal, timeout: DEADLINE_MS, rejectUnauthorized: true,
    }, response => {
      if (response.statusCode !== 200 || !/^application\/dns-json(?:;|$)/i.test(response.headers["content-type"] ?? "")) {
        response.destroy(); reject(dnsError()); return;
      }
      const chunks: Buffer[] = []; let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_BODY) { response.destroy(dnsError()); return; }
        chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(dnsError()); }
      });
    });
    req.on("timeout", () => req.destroy(dnsError())); req.on("error", reject); req.end();
  });
}

function answerAddresses(value: unknown, type: 1 | 28): PublicDnsAddress[] {
  if (!value || typeof value !== "object") throw dnsError();
  const body = value as { Status?: unknown; TC?: unknown; Answer?: unknown };
  if (body.Status !== 0 || body.TC === true) throw dnsError();
  if (body.Answer === undefined) return [];
  if (!Array.isArray(body.Answer) || body.Answer.length > 64) throw dnsError();
  const addresses: PublicDnsAddress[] = [];
  for (const value of body.Answer) {
    if (!value || typeof value !== "object") throw dnsError();
    const record = value as { type?: unknown; data?: unknown };
    if (record.type === 5) continue; // CNAME chains must terminate in an address in this response.
    if (record.type !== type || typeof record.data !== "string" || isIP(record.data) !== (type === 1 ? 4 : 6)) throw dnsError();
    addresses.push({ address: record.data, family: type === 1 ? 4 : 6 });
  }
  return addresses;
}

/** Resolver selection is explicit admin configuration. Failures never switch transport,
 * address families or proxy route; callers must validate every returned address. */
export function createPublicDnsResolver(options: PublicDnsOptions = {}): PublicDnsResolver {
  const mode = options.mode?.trim() || "system";
  if (!["system", "cloudflare-doh"].includes(mode)) throw new Error("Invalid MEWA_BROWSER_DNS_MODE.");
  const servers = options.servers?.split(",").map(value => value.trim());
  if (servers && (!servers.length || servers.length > 4 || servers.some(value => !isIP(value)))) throw new Error("MEWA_BROWSER_DNS_SERVERS must contain 1–4 literal DNS server IPs.");
  if (mode !== "system" && servers) throw new Error("MEWA_BROWSER_DNS_SERVERS cannot be combined with cloudflare-doh mode.");
  return async hostname => {
    // An exact DNS hostname only: no URLs, ports, control characters or DNS search suffixes.
    if (hostname.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/i.test(hostname)) throw dnsError();
    const controller = new AbortController();
    let rejectTimeout: (reason: Error) => void = () => {};
    const timeout = new Promise<never>((_resolve, reject) => { rejectTimeout = reject; });
    let resolver: Resolver | undefined;
    const timer = setTimeout(() => { controller.abort(); resolver?.cancel(); rejectTimeout(dnsError()); }, DEADLINE_MS);
    try {
      const result = (async () => {
        if (mode === "cloudflare-doh") {
          const query = options.dohQuery ?? cloudflareQuery;
          const [v4, v6] = await Promise.all([query(hostname, 1, controller.signal), query(hostname, 28, controller.signal)]);
          return [...answerAddresses(v4, 1), ...answerAddresses(v6, 28)];
        }
        if (!servers) return lookup(hostname, { all: true, verbatim: true });
        resolver = new Resolver({ timeout: DEADLINE_MS, tries: 1 }); resolver.setServers(servers);
        const resolveFamily = async (family: 4 | 6): Promise<PublicDnsAddress[]> => {
          try { return (await (family === 4 ? resolver!.resolve4(hostname) : resolver!.resolve6(hostname))).map(address => ({ address, family })); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "ENODATA") return []; throw error; }
        };
        return (await Promise.all([resolveFamily(4), resolveFamily(6)])).flat();
      })();
      return await Promise.race([result, timeout]);
    } finally { clearTimeout(timer); controller.abort(); resolver?.cancel(); }
  };
}
