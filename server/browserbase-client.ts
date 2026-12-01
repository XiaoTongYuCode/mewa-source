import { BrowserPolicyError } from "./browser-egress.js";

export interface RemoteBrowserSession { id: string; connectUrl: string; expiresAt: string; keepAlive: boolean }
export interface RemoteDownload { id: string; sessionId: string; filename: string; size: number }

/** Fixed provider origin. Neither model arguments nor env can redirect credentials. */
export function createBrowserbaseClient(env: NodeJS.ProcessEnv, transport: typeof fetch = fetch) {
  const key = env.BROWSERBASE_API_KEY?.trim();
  const projectId = env.BROWSERBASE_PROJECT_ID?.trim();
  async function request(path: string, init: RequestInit = {}, signal?: AbortSignal) {
    if (!key || !projectId) throw new BrowserPolicyError("BROWSERBASE_NOT_CONFIGURED", "尚未配置 Browserbase API Key 和 Project ID。");
    const response = await transport(`https://api.browserbase.com/v1/${path}`, {
      ...init, redirect: "error", headers: { "X-BB-API-Key": key, ...init.headers },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new BrowserPolicyError(response.status === 402 || response.status === 403 ? "BROWSERBASE_PLAN_OR_PERMISSION" : "BROWSERBASE_FAILED",
        response.status === 402 || response.status === 403 ? "Browserbase 权限或可用额度不支持此操作，请检查项目配置与套餐额度。" : "Browserbase 服务暂时不可用，请稍后重试。");
    }
    return response;
  }
  const pathId = (value: string) => encodeURIComponent(value);
  return {
    configured: !!key && !!projectId,
    async create(timeout: number, metadataId: string, signal?: AbortSignal): Promise<RemoteBrowserSession> {
      const region = env.MEWA_BROWSERBASE_REGION || "ap-southeast-1";
      if (!["us-west-2", "us-east-1", "eu-central-1", "ap-southeast-1"].includes(region)) throw new BrowserPolicyError("INVALID_CONFIG", "Browserbase 区域配置无效。");
      const session = await (await request("sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        projectId, keepAlive: false, timeout, region, proxies: false,
        browserSettings: { viewport: { width: 1280, height: 800 }, solveCaptchas: false, recordSession: false, logSession: false },
        userMetadata: { mewaSessionId: metadataId },
      }) }, signal)).json() as RemoteBrowserSession;
      if (!session.id || !session.connectUrl || !Number.isFinite(Date.parse(session.expiresAt))) throw new BrowserPolicyError("BROWSERBASE_FAILED", "Browserbase 返回了无效会话。");
      return session;
    },
    async release(sessionId: string) {
      await (await request(`sessions/${pathId(sessionId)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectId, status: "REQUEST_RELEASE" }) })).body?.cancel();
    },
    async downloads(sessionId: string, signal?: AbortSignal): Promise<RemoteDownload[]> {
      const data = await (await request(`downloads?${new URLSearchParams({ sessionId, limit: "100" })}`, {}, signal)).json() as { downloads: RemoteDownload[]; total: number };
      if (!Array.isArray(data.downloads) || data.total > 100) throw new BrowserPolicyError("DOWNLOAD_LIMIT", "当前浏览器的下载数量超过限制，请关闭并重新打开。");
      return data.downloads.filter(file => file.sessionId === sessionId);
    },
    async download(downloadId: string, maxBytes: number, signal?: AbortSignal) {
      const response = await request(`downloads/${pathId(downloadId)}`, { headers: { Accept: "application/octet-stream" } }, signal);
      const reader = response.body?.getReader();
      if (!reader) throw new BrowserPolicyError("DOWNLOAD_FAILED", "文件下载未完成。");
      const chunks: Buffer[] = []; let bytes = 0;
      try {
        for (;;) {
          const next = await reader.read(); if (next.done) break;
          bytes += next.value.length;
          if (bytes > maxBytes) throw new BrowserPolicyError("DOWNLOAD_TOO_LARGE", "下载文件超过 10 MiB 限制。");
          chunks.push(Buffer.from(next.value));
        }
        return Buffer.concat(chunks);
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    },
    async deleteDownload(downloadId: string) { await (await request(`downloads/${pathId(downloadId)}`, { method: "DELETE" })).body?.cancel(); },
  };
}

export function browserbaseConnectUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "wss:" || url.username || url.password || url.port || !/^connect(?:\.[a-z0-9-]+)?\.browserbase\.com$/.test(url.hostname))
    throw new BrowserPolicyError("BROWSERBASE_FAILED", "Browserbase 返回了无效连接地址。");
  return url.href;
}
export type BrowserbaseClient = ReturnType<typeof createBrowserbaseClient>;
