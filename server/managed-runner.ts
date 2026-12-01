import type { AgentPlatform } from "./agent-platform.js";

interface ManagedServer {
  runExclusive<T>(work: () => Promise<T> | T, recover?: boolean): Promise<T>;
  maintenance(deadline: number): Promise<void>;
  waitForIdle(deadline: number): Promise<void>;
}

/** The async coordinator leases individual commands; jobs own independent PG claims. */
export function createManagedRunner(server: ManagedServer, platform?: AgentPlatform) {
  return async (deadline: number) => {
    const settle = () => server.runExclusive(async () => {
      await platform?.drain();
      await server.maintenance(deadline);
      await server.waitForIdle(deadline);
    });
    await settle();
    // Bound automatic continuations within this invocation; all remaining work is durable.
    for (let step = 0; step < 32 && Date.now() + 1000 < deadline; step++) {
      const browsed = await platform?.runBrowserPending(deadline, operation => server.runExclusive(() => platform.authorizeBrowser(operation), false)) ?? 0;
      const tasks = step === 0 ? await platform?.runPending(deadline, false) : undefined;
      await settle();
      if (!browsed && !tasks?.processed) break;
    }
  };
}
