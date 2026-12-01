import assert from "node:assert/strict";
import test from "node:test";
import { residentAddress, runtimeRole } from "./runtime-role.js";

test("runtime roles reject misspellings and preserve explicit combined compatibility", () => {
  for (const role of ["api", "worker", "combined"] as const) assert.equal(runtimeRole(role), role);
  assert.equal(runtimeRole(""), "combined");
  for (const role of ["API", "api ", "background", "false"]) assert.throws(() => runtimeRole(role), /MEWA_RUNTIME_ROLE/);
});

test("worker health listener cannot inherit the public API host or port", () => {
  assert.deepEqual(residentAddress("worker", { HOST: "0.0.0.0", PORT: "8787" }), { host: "127.0.0.1", port: 8788 });
  assert.deepEqual(residentAddress("worker", { HOST: "0.0.0.0", PORT: "8787", MEWA_WORKER_PORT: "8790" }), { host: "127.0.0.1", port: 8790 });
  assert.deepEqual(residentAddress("api", { HOST: "::1", PORT: "8888" }), { host: "::1", port: 8888 });
  for (const PORT of ["0", "65536", "Infinity", "8080.5", ""]) assert.throws(() => residentAddress("api", { PORT }), /listen port/);
});
