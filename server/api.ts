// Explicit service entry point, unaffected by a shared environment file's role.
process.env.MEWA_RUNTIME_ROLE = "api";
await import("./index.js");
export {};
