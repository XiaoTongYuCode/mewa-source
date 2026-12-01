import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createPostgresDatabaseStore, validateDatabase } from "../server/database-store.js";
import { createPostgresFileStoreFactory, type ImportedPostgresFile } from "../server/postgres-files.js";
import type { AttachmentMetadata } from "../server/attachments.js";

const source = process.argv[2];
if (!source || process.argv.length !== 3) throw new Error("Usage: node --env-file-if-exists=.env --import tsx scripts/import-database.ts <legacy-state-file>");
const sourcePath = resolve(source);
const database: unknown = JSON.parse(await readFile(sourcePath, "utf8"));
validateDatabase(database);
const store = await createPostgresDatabaseStore({ connectionString: process.env.MEWA_DATABASE_URL });
let files: Awaited<ReturnType<typeof createPostgresFileStoreFactory>> | undefined;
let release: (() => Promise<void>) | undefined;
try {
  release = await store.acquireLease();
  if (await store.load()) throw new Error("PostgreSQL application data already exists; import refuses to replace it");
  const imported: ImportedPostgresFile[] = [];
  for (const scope of ["attachments", "avatars"] as const) {
    const directory = `${sourcePath}.${scope}`;
    let names: string[];
    try { names = await readdir(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    for (const name of names) {
      const match = /^([a-f0-9]{32})\.json$/.exec(name);
      if (!match) continue;
      const metadata = JSON.parse(await readFile(resolve(directory, name), "utf8")) as AttachmentMetadata;
      if (metadata.id !== match[1]) throw new Error("A legacy file identifier does not match its metadata filename");
      imported.push({ scope, metadata, data: await readFile(resolve(directory, `${match[1]}.bin`)) });
    }
  }
  files = await createPostgresFileStoreFactory({ connectionString: process.env.MEWA_DATABASE_URL });
  await store.importDatabase(database, imported);
  console.log(`Imported ${database.principals.length} principals, ${database.conversations.length} conversations, ${database.messages.length} messages, ${Object.keys(database.agentWorkspaces ?? {}).length} workspaces and ${imported.length} files into PostgreSQL. All source files were preserved.`);
} finally { await release?.(); await files?.close(); await store.close(); }
