import { getDeadline, waitUntil } from "@vercel/functions";
import { createAgentPlatform } from "./agent-platform.js";
import { createMewaServerWithPostgres } from "./postgres-app.js";
import { createManagedRunner } from "./managed-runner.js";

/** Vercel Functions may freeze or terminate between requests; never start permanent workers. */
export async function createVercelRuntime() {
  process.env.MEWA_SERVERLESS = "true";
  process.env.MEWA_MANAGED_STATE = "true";
  process.env.MEWA_AGENT_EMBEDDED_WORKER = "false";
  if (!process.env.MEWA_DATABASE_URL?.trim()) throw new Error("MEWA_DATABASE_URL is required for a Vercel deployment");
  if (process.env.MEWA_DEMO_MODE === "true") throw new Error("Vercel deployments must use authenticated PostgreSQL storage");
  if (process.env.MEWA_BROWSER_ENABLED === "true" && process.env.MEWA_BROWSER_PROVIDER !== "browserbase") throw new Error("Vercel browser execution requires MEWA_BROWSER_PROVIDER=browserbase");
  if (process.env.MEWA_DOCLING_URL) {
    const worker = new URL(process.env.MEWA_DOCLING_URL);
    if (worker.protocol !== "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(worker.hostname))
      throw new Error("Vercel requires a reachable external HTTPS Docling service");
  }
  if (process.env.MEWA_GOOGLE_REDIRECT_URI) {
    const callback = new URL(process.env.MEWA_GOOGLE_REDIRECT_URI);
    if (callback.protocol !== "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(callback.hostname))
      throw new Error("Vercel requires a registered public HTTPS Google OAuth callback");
  }
  const platform = await createAgentPlatform();
  let server: Awaited<ReturnType<typeof createMewaServerWithPostgres>>;
  try { server = await createMewaServerWithPostgres({ platform }); }
  catch (error) { await platform?.close(); throw error; }

  // Leave time to commit and release the PostgreSQL coordinator lease before
  // Vercel terminates the invocation. getDeadline is undefined in local tests.
  const invocationDeadline = () => Math.min(Date.now() + 270_000, (getDeadline()?.getTime() ?? Date.now() + 300_000) - 15_000);
  const run = createManagedRunner(server, platform);
  server.attachBackgroundRunner({ waitUntil, run, deadline: invocationDeadline });
  return {
    server,
    async maintenance() {
      const deadline = invocationDeadline();
      await server.runBackground(deadline);
    },
  };
}

// Shared only within one warm Function instance. PostgreSQL coordinates every
// instance and every deployment, including this instance's bounded worker.
export const vercelRuntime = createVercelRuntime();
