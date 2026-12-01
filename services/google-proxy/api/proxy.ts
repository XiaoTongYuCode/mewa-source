import type { IncomingMessage, ServerResponse } from "node:http";
import { proxyGoogle } from "../lib/proxy.js";

export default async function handler(req: IncomingMessage & { body?: unknown }, res: ServerResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") { res.statusCode = 405; res.end(); return; }
  // Vercel parses JSON bodies before invoking Node functions.
  const body = typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {});
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  const request = new Request("https://mewa.invalid/api/proxy", { method: "POST", body,
    headers: { authorization: req.headers.authorization || "" }, signal: controller.signal });
  const result = await proxyGoogle(request, process.env.MEWA_GOOGLE_PROXY_SECRET);
  res.statusCode = result.status;
  result.headers.forEach((value, name) => res.setHeader(name, value));
  res.end(Buffer.from(await result.arrayBuffer()));
}
