import { createAsyncMewaServerWithPostgres } from "./async-postgres-app.js";

import { createAgentPlatform } from "./agent-platform.js";
import { createManagedRunner } from "./managed-runner.js";
import { restartUnavailableCoordinator } from "./resident-recovery.js";
import { residentAddress, runtimeRole } from "./runtime-role.js";

const role = runtimeRole();
const { port, host } = residentAddress(role);
process.env.MEWA_MANAGED_STATE = "true";
process.env.MEWA_AGENT_EMBEDDED_WORKER = "false";
const platform = await createAgentPlatform();
let server: Awaited<ReturnType<typeof createAsyncMewaServerWithPostgres>>;
try { server = await createAsyncMewaServerWithPostgres({ platform, runtimeRole: role, onUnavailable: restartUnavailableCoordinator }); }
catch (error) { await platform?.close(); throw error; }
if (role !== "api") server.attachBackgroundRunner({
  waitUntil(promise) { void promise.catch(() => console.error("Mewa background maintenance failed")); },
  run: createManagedRunner(server, platform),
});
server.httpServer.listen(port, host, () =>
  console.log(`Mewa ${role} ready at http://${host.includes(":") ? `[${host}]` : host}:${port}`),
);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    server.close().then(
      () => process.exit(0),
      () => {
        console.error("Mewa shutdown could not finish all cleanup stages");
        process.exit(1);
      },
    );
  });
}
