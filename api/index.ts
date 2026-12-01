import { vercelRuntime } from "../server/vercel-runtime.js";

const { server } = await vercelRuntime;

// Vercel's native WebSocket runtime needs the actual HTTP server export, rather
// than a request-only Express wrapper. The platform handles listen()/upgrades.
export default server.httpServer;
