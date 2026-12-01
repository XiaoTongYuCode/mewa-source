/** Accept only a time zone understood by Intl, never a client-supplied clock. */
export function validTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 80) return undefined;
  try { return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone; }
  catch { return undefined; }
}

export function browserTimeZone(): string | undefined {
  try { return validTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone); }
  catch { return undefined; }
}
