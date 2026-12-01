/** A bounded readiness response with at most one dependency probe in flight.
 * A timeout does not start another probe while the original is still draining.
 * Liveness must remain independent of this dependency check. */
export function createReadinessCheck(options: {
  probe(): Promise<boolean>;
  available(): boolean;
  timeoutMs?: number;
  reuseMs?: number;
}) {
  const timeoutMs = options.timeoutMs ?? 1_000;
  const reuseMs = options.reuseMs ?? 250;
  let pending: Promise<boolean> | undefined;
  let last: { at: number; ok: boolean } | undefined;
  return async function readiness(): Promise<boolean> {
    if (!options.available()) return false;
    if (last && Date.now() - last.at < reuseMs) return last.ok;
    if (!pending) {
      pending = Promise.resolve().then(options.probe).catch(() => false).then(ok => {
        last = { at: Date.now(), ok }; return ok;
      }).finally(() => { pending = undefined; });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const ok = await Promise.race([pending, new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      })]);
      return ok && options.available();
    } finally { if (timer) clearTimeout(timer); }
  };
}
