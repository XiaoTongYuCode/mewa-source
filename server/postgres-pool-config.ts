/** Per-process ceilings; changing these requires recalculating the whole deployment budget. */
export function postgresPoolSize(env: NodeJS.ProcessEnv, key: string, fallback: number, minimum = 1) {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum || value > 32) throw new Error(`${key} must be an integer between ${minimum} and 32`);
  return value;
}
