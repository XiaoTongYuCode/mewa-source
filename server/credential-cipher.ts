import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { CredentialCipher } from "./agent-platform-types.js";

export function createCredentialCipher(encoded: string | undefined): CredentialCipher {
  const key = Buffer.from(encoded ?? "", "base64");
  if (key.length !== 32 || key.toString("base64") !== encoded) throw new Error("MEWA_CREDENTIAL_KEY must be a base64-encoded 32-byte key");
  return {
    seal(value, purpose) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(Buffer.from(purpose));
      const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
      return ["v1", nonce.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
    },
    open<T>(value: string, purpose: string): T {
      const [version, nonce, tag, body, extra] = value.split(".");
      if (version !== "v1" || !nonce || !tag || !body || extra) throw new Error("Invalid encrypted credential");
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(nonce, "base64url"));
      decipher.setAAD(Buffer.from(purpose));
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8")) as T;
    },
  };
}
