export type RuntimeRole = "api" | "worker" | "combined";

/** Keep combined for local and serverless compatibility; deployments select roles explicitly. */
export function runtimeRole(value = process.env.MEWA_RUNTIME_ROLE): RuntimeRole {
  if (value === undefined || value === "") return "combined";
  if (value === "api" || value === "worker" || value === "combined") return value;
  throw new Error("MEWA_RUNTIME_ROLE must be api, worker, or combined");
}

export function residentAddress(role: RuntimeRole, env: NodeJS.ProcessEnv = process.env) {
  const value = role === "worker" ? env.MEWA_WORKER_PORT ?? "8788" : env.PORT ?? "8787";
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Error("Mewa listen port must be an integer between 1 and 65535");
  // The worker exposes liveness only, on loopback. It never inherits the API's
  // public HOST/PORT from a shared environment file.
  return { host: role === "worker" ? "127.0.0.1" : env.HOST || "127.0.0.1", port: Number(value) };
}
