import { createRemoteJWKSet, customFetch } from "jose";

/** All server-side Google traffic, including JWT keys, shares this transport. */
export function createGoogleTransport(env: NodeJS.ProcessEnv = process.env, request: typeof fetch = (...args) => fetch(...args)) {
  const endpoint = env.MEWA_GOOGLE_PROXY_URL?.trim();
  const secret = env.MEWA_GOOGLE_PROXY_SECRET?.trim();
  if (Boolean(endpoint) !== Boolean(secret)) throw new Error("Google proxy URL and secret must be configured together");
  if (endpoint) {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || secret!.length < 32)
      throw new Error("Google proxy requires HTTPS and a secret of at least 32 characters");
  }
  return async (url: string | URL, init: RequestInit = {}): Promise<Response> => {
    if (!endpoint) return request(url, { ...init, redirect: "error" });
    if (init.body != null && typeof init.body !== "string" && !(init.body instanceof URLSearchParams))
      throw new Error("Unsupported Google request body");
    const headers = new Headers(init.headers);
    // jose adds its own User-Agent. It is not an upstream credential/header.
    headers.delete("user-agent");
    // No retries or direct-network fallback: writes may have reached Google.
    return request(endpoint, {
      method: "POST", redirect: "error", signal: init.signal,
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ url: String(url), method: init.method || "GET",
        headers: Object.fromEntries(headers), body: init.body?.toString() }),
    });
  };
}

export function createGoogleSigningKey(env: NodeJS.ProcessEnv, transport?: typeof fetch) {
  const request = createGoogleTransport(env, transport);
  return createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"), {
    timeoutDuration: 10_000,
    [customFetch]: (url, init) => request(url, init),
  });
}
