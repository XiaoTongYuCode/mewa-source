import { timingSafeEqual } from "node:crypto";

export async function handleCron(request: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET;
  const supplied = request.headers.get("authorization") ?? "";
  const expected = secret ? `Bearer ${secret}` : "";
  if (request.method !== "GET") return Response.json({ error: "Method not allowed" }, { status: 405, headers: { Allow: "GET" } });
  if (!secret || secret.length < 32 || Buffer.byteLength(supplied) !== Buffer.byteLength(expected)
    || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected)))
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  // Do not open DB connections or run migrations for unauthenticated traffic.
  const { vercelRuntime } = await import("../server/vercel-runtime.js");
  const runtime = await vercelRuntime;
  await runtime.maintenance();
  return Response.json({ ok: true }, { headers: { "Cache-Control": "private, no-store" } });
}

export default { fetch: handleCron };
