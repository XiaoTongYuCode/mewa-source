import test from "node:test";
import assert from "node:assert/strict";
import { createReadinessCheck } from "./readiness.js";

test("readiness times out without amplifying a blocked dependency and recovers after it drains", async () => {
  let release!: (value: boolean) => void, calls = 0;
  const blocked = new Promise<boolean>(resolve => { release = resolve; });
  const check = createReadinessCheck({ probe: () => { calls++; return blocked; }, available: () => true, timeoutMs: 10, reuseMs: 0 });
  assert.deepEqual(await Promise.all([check(), check(), check()]), [false, false, false]);
  assert.equal(calls, 1);
  assert.equal(await check(), false);
  assert.equal(calls, 1);
  release(true);
  assert.equal(await check(), true);
});

test("readiness cannot report success after availability is revoked during the probe", async () => {
  let available = true, resolve!: (value: boolean) => void;
  const pending = new Promise<boolean>(accept => { resolve = accept; });
  const check = createReadinessCheck({ probe: () => pending, available: () => available });
  const result = check(); available = false; resolve(true);
  assert.equal(await result, false);
  assert.equal(await check(), false);
});

test("dependency errors become a failed readiness result without exposing error details", async () => {
  const check = createReadinessCheck({ probe: async () => { throw new Error("credential-bearing driver error"); }, available: () => true });
  assert.equal(await check(), false);
});
