import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
await build({
  absWorkingDir: root,
  entryPoints: ["server/postgres-state-worker.ts"],
  outfile: "server/postgres-state-worker.mjs",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  external: ["pg", "ali-oss", "@alicloud/credentials"],
  sourcemap: false,
  logLevel: "info",
});
