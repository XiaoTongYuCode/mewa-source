import { Pool } from "pg";
import { createBillingService, isPlan } from "../server/billing.js";

const [ownerId, plan, expiresAt, ...reason] = process.argv.slice(2);
if (!ownerId || !isPlan(plan) || !expiresAt || !reason.length)
  throw new Error(
    "Usage: npm run billing:grant -- <account-id> <free|plus|pro> <ISO-expiry|none> <audit reason>",
  );
if (!process.env.MEWA_DATABASE_URL)
  throw new Error("MEWA_DATABASE_URL is required");
const pool = new Pool({
  connectionString: process.env.MEWA_DATABASE_URL,
  max: 2,
});
try {
  const owner = await pool.query(
    "SELECT id FROM mewa_principals WHERE id=$1 AND kind='human'",
    [ownerId],
  );
  if (!owner.rowCount)
    throw new Error("Human account not found in this database");
  const billing = createBillingService(pool);
  await billing.initialize();
  await billing.grant(
    ownerId,
    plan,
    expiresAt === "none" ? null : expiresAt,
    reason.join(" "),
  );
  console.log(JSON.stringify({ ownerId, ...(await billing.account(ownerId)) }));
} finally {
  await pool.end();
}
