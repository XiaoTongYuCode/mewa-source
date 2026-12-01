import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAppEntryUrl } from "./server/public-entry.ts";

// Vite's SPA fallback does not serve an index inside public/ by directory URL.
// Match the production landing URL while keeping the authenticated SPA intact.
async function welcomeRoute(req: IncomingMessage, res: ServerResponse, next: () => void) {
  const url = req.url ?? "";
  const path = url.split("?", 1)[0];
  if (path === "/" && ["GET", "HEAD"].includes(req.method ?? "GET") && !isAppEntryUrl(url)) {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Vary", "Cookie");
    let enterApp = false;
    try {
      const response = await fetch("http://127.0.0.1:8787/api/auth/session", {
        headers: { Cookie: req.headers.cookie ?? "" }, signal: AbortSignal.timeout(1500),
      });
      if (response.ok) {
        const session = await response.json();
        enterApp = !!session.user || session.demo === true;
      }
    } catch { /* The standalone frontend can still serve its public homepage. */ }
    if (!enterApp) req.url = `/welcome/index.html${url.slice(path.length)}`;
  }
  if (path === "/welcome") {
    res.writeHead(308, { Location: `/welcome/${url.slice(path.length)}` });
    res.end();
    return;
  }
  if (path === "/welcome/") req.url = `/welcome/index.html${url.slice(path.length)}`;
  next();
}

export default defineConfig({
  plugins: [react(), {
    name: "mewa-public-welcome",
    configureServer(server) { server.middlewares.use(welcomeRoute); },
    configurePreviewServer(server) { server.middlewares.use(welcomeRoute); },
  }],
  build: {
    rollupOptions: { input: { app: "index.html", admin: "admin.html" } },
  },
  server: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:8787", changeOrigin: false },
      "/ws": { target: "ws://127.0.0.1:8787", ws: true },
    },
  },
});
