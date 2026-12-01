import test from "node:test";
import assert from "node:assert/strict";
import { handleCron } from "../api/cron.js";

test("Vercel maintenance rejects unauthorized requests before initializing a database", async () => {
  const previous = process.env.CRON_SECRET;
  try {
    delete process.env.CRON_SECRET;
    assert.equal((await handleCron(new Request("https://mewa.example/api/cron"))).status, 401);
    process.env.CRON_SECRET = "fixture-only-32-character-cron-secret";
    for (const authorization of ["", "Bearer wrong", `Bearer ${"x".repeat(process.env.CRON_SECRET.length)}`]) {
      const response = await handleCron(new Request("https://mewa.example/api/cron", { headers: { authorization } }));
      assert.equal(response.status, 401);
    }
    assert.equal((await handleCron(new Request("https://mewa.example/api/cron", {
      method: "POST", headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    }))).status, 405);
  } finally {
    if (previous === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previous;
  }
});
