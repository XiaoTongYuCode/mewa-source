// Isolated worker entry point: no import of app, seed, or JSON persistence.
import { createBillingService } from "./billing.js";
import { Pool } from "pg";
import { createCredentialCipher } from "./credential-cipher.js";
import { createAgentTaskQueue } from "./agent-task-queue.js";
import { createReplyProvider } from "./provider.js";
import { createDocumentParser } from "./document-parser.js";

const connectionString = process.env.MEWA_DATABASE_URL;
if (!connectionString) throw new Error("MEWA_DATABASE_URL is required for the worker");
const pool = new Pool({ connectionString, max: 16, connectionTimeoutMillis: 5000, query_timeout: 15000, statement_timeout: 15000, application_name: "mewa-background-worker" });
pool.on("error", () => console.error("Mewa worker database connection error"));
const cipher = createCredentialCipher(process.env.MEWA_CREDENTIAL_KEY);
const billing = createBillingService(pool);
await billing.initialize();
const tasks = createAgentTaskQueue({ pool, connectionString, provider: createReplyProvider(undefined, billing), billing });
const documents = createDocumentParser({ pool, cipher });
await tasks.initialize(); await documents.initialize();
await tasks.startWorkers((id, signal) => documents.process(id, signal));
for (const id of await documents.recoverPending()) await tasks.enqueueDocument(id);
console.log("Mewa background worker ready");
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  if (stopping) return; stopping = true;
  void (async () => { await tasks.close(); await documents.close(); await pool.end(); })().then(() => process.exit(0), () => process.exit(1));
});
