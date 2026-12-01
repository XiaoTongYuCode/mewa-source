import type { CoordinatorFailure } from "./postgres-app.js";

/** Do not wait on a broken coordinator's drain or reuse its in-memory state. */
export function restartUnavailableCoordinator(reason: CoordinatorFailure) {
  console.error("Mewa resident exiting for supervisor recovery", { reason });
  // Give the current HTTP error handler one turn to return its bounded 503.
  // Exiting also closes the PG session and releases its advisory lock.
  setImmediate(() => process.exit(1));
}
