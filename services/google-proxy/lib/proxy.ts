import { timingSafeEqual } from "node:crypto";

const MAX_BYTES = 2 * 1024 * 1024;
const ALLOWED_HEADERS = new Set(["authorization", "content-type", "if-match", "accept"]);
const headers = { "Cache-Control": "no-store", "Content-Type": "application/json" };
const error = (status: number, code: string) => new Response(JSON.stringify({ error: code }), { status, headers });

export function allowedGoogleTarget(value: unknown, method: string): URL | undefined {
  if (typeof value !== "string" || value.length > 8192) return;
  let url: URL;
  try {
    url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash) return;
    // Disallow escaped path delimiters and traversal before forwarding.
    for (const part of url.pathname.split("/")) {
      const decoded = decodeURIComponent(part);
      if (decoded === "." || decoded === ".." || /[\\/\x00-\x1f]/.test(decoded)) return;
    }
  } catch { return; }
  const path = url.pathname;
  if (url.hostname === "oauth2.googleapis.com" && method === "POST" && ["/token", "/revoke"].includes(path) && !url.search) return url;
  if (url.hostname === "www.googleapis.com") {
    if (method === "GET" && ["/oauth2/v3/certs", "/oauth2/v3/userinfo"].includes(path)) return url;
    if (method === "POST" && path === "/calendar/v3/freeBusy") return url;
    if (/^\/calendar\/v3\/calendars\/[^/]+\/events$/.test(path) && ["GET", "POST"].includes(method)) return url;
    if (/^\/calendar\/v3\/calendars\/[^/]+\/events\/[^/]+$/.test(path) && ["GET", "PATCH"].includes(method)) return url;
  }
  if (url.hostname === "gmail.googleapis.com") {
    if (method === "GET" && /^\/gmail\/v1\/users\/me\/(profile|messages(?:\/[^/]+(?:\/attachments\/[^/]+)?)?)$/.test(path)) return url;
    if (method === "POST" && /^\/gmail\/v1\/users\/me\/drafts(?:\/send)?$/.test(path)) return url;
  }
}

export async function proxyGoogle(request: Request, secret: string | undefined, upstream: typeof fetch = fetch): Promise<Response> {
  if (!secret || secret.length < 32) return error(503, "PROXY_NOT_CONFIGURED");
  const actual = Buffer.from(request.headers.get("authorization") || "");
  const expected = Buffer.from(`Bearer ${secret}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return error(401, "UNAUTHORIZED");
  if (request.method !== "POST") return error(405, "METHOD_NOT_ALLOWED");
  let data: { url?: unknown; method?: unknown; headers?: unknown; body?: unknown };
  try {
    const bytes = await readLimited(request.body);
    data = JSON.parse(bytes.toString("utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return error(400, "INVALID_REQUEST");
  } catch { return error(400, "INVALID_REQUEST"); }
  const method = typeof data.method === "string" ? data.method : "GET";
  const url = allowedGoogleTarget(data.url, method);
  if (!url) return error(400, "TARGET_NOT_ALLOWED");
  if (data.body !== undefined && (typeof data.body !== "string" || method === "GET")) return error(400, "INVALID_BODY");
  const forwarded = new Headers();
  try {
    if (data.headers !== undefined && (!data.headers || typeof data.headers !== "object" || Array.isArray(data.headers))) return error(400, "INVALID_HEADERS");
    for (const [name, value] of Object.entries(data.headers || {})) {
      if (!ALLOWED_HEADERS.has(name.toLowerCase()) || typeof value !== "string") return error(400, "INVALID_HEADERS");
      forwarded.set(name, value);
    }
  } catch { return error(400, "INVALID_HEADERS"); }
  try {
    const response = await upstream(url, { method, headers: forwarded, body: data.body as string | undefined,
      redirect: "error", signal: AbortSignal.any([request.signal, AbortSignal.timeout(22_000)]) });
    const body = await readLimited(response.body);
    const returned = new Headers(headers);
    for (const name of ["content-type", "etag", "retry-after"]) {
      const value = response.headers.get(name);
      if (value) returned.set(name, value);
    }
    return new Response([204, 205, 304].includes(response.status) ? null : new Uint8Array(body), { status: response.status, headers: returned });
  } catch {
    // A mutation may already be applied. Never retry, and never log payloads/tokens.
    return error(502, "GOOGLE_UPSTREAM_UNCONFIRMED");
  }
}

async function readLimited(stream: ReadableStream<Uint8Array> | null): Promise<Buffer> {
  if (!stream) return Buffer.alloc(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = []; let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_BYTES) throw new Error("oversize");
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } catch (e) { await reader.cancel().catch(() => {}); throw e; }
}
