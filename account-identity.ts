/** Shared by the login form and API. All mainland numbers have one storage key. */
export type LoginAccount = { kind: "email" | "phone"; value: string };

export function parseLoginAccount(input: unknown): LoginAccount | null {
  if (typeof input !== "string" || input.length > 254) return null;
  const value = input.trim();
  if (value.includes("@")) {
    return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(value)
      ? { kind: "email", value: value.toLowerCase() } : null;
  }
  if (!/^[+0-9 ()-]+$/.test(value)) return null;
  const digits = value.replace(/[ ()-]/g, "").replace(/^(?:\+86|0086)/, "");
  return /^1[3-9]\d{9}$/.test(digits) ? { kind: "phone", value: `+86${digits}` } : null;
}
