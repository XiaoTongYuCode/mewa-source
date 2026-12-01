// Full application worker: schedules, replies, wakeups, browser/task jobs and
// commerce maintenance. The older agent-worker.ts runs only the task queue.
process.env.MEWA_RUNTIME_ROLE = "worker";
await import("./index.js");
export {};
