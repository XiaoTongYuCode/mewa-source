// Disposable loopback-only QA server: injected email/SMS transports never contact providers.
// Run with: node --import tsx scripts/qa-auth-preview.ts
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { createMewaServer } from "../server/app.js";
const directory = mkdtempSync(join(tmpdir(), "mewa-auth-ui-"));
process.env.NODE_ENV = "production";
delete process.env.MEWA_DEMO_MODE;
const server = createMewaServer({
  dataFile: join(directory, "db.json"), distDir: resolve("dist"), provider: {},
  auth: { cookieName: "mewa_qa_session", secret: randomBytes(32).toString("hex"), sendCode: async (email, code) => {
    writeFileSync(join(directory, "test-mail.json"), JSON.stringify({ email, code }), { mode: 0o600 });
  }, sendSmsCode: async (phone, code) => {
    writeFileSync(join(directory, "test-sms.json"), JSON.stringify({ phone, code }), { mode: 0o600 });
  } },
});
server.httpServer.listen(4180, "127.0.0.1", () => console.log(`Disposable auth preview: http://localhost:4180/\nTest-only mailbox: ${join(directory, "test-mail.json")}`));
let stopping = false;
const stop = async () => { if (stopping) return; stopping = true; await server.close(); rmSync(directory, { recursive: true, force: true }); process.exit(0); };
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
