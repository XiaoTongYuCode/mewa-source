import type { PoolClient } from "pg";
import { databaseTables, type DatabaseRowDelta, type EncodedRow } from "./database-projection.js";

type Table = typeof databaseTables[keyof typeof databaseTables];

function keyColumns(table: Table) {
  // All primary-key columns are NOT NULL text. Equality permits a hash anti join;
  // null-safe equality previously caused repeated scans of large evidence bodies.
  return table.keys.map(key => `${key} text`).join(",");
}

function sameKey(table: Table) {
  return table.keys.map(key => `current.${key}=incoming.${key}`).join(" AND ");
}

async function upsertRows(client: PoolClient, table: Table, encodedRows: readonly string[]) {
  if (!encodedRows.length) return;
  const fields = [...table.fields];
  const changed = fields.filter(field => !(table.keys as readonly string[]).includes(field));
  await client.query(`INSERT INTO ${table.name} AS current (${fields.join(",")})
    SELECT ${fields.join(",")} FROM jsonb_to_recordset($1::jsonb) AS incoming(${table.columns})
    ON CONFLICT (${table.keys.join(",")}) DO UPDATE SET ${changed.map(field => `${field}=excluded.${field}`).join(",")}
    WHERE (${changed.map(field => `current.${field}`).join(",")}) IS DISTINCT FROM (${changed.map(field => `excluded.${field}`).join(",")})`, [`[${encodedRows.join(",")}]`]);
}

/** The caller owns the transaction and must already have accepted the base revision. */
export async function applyRowDelta(client: PoolClient, table: Table, delta: DatabaseRowDelta) {
  // Finish deletes before inserts, including an account login-key change reusing
  // the same unique account ID. Do not rely on data-CTE execution order.
  if (delta.deletes.length) await client.query(`DELETE FROM ${table.name} current
    USING jsonb_to_recordset($1::jsonb) AS incoming(${keyColumns(table)})
    WHERE ${sameKey(table)}`, [JSON.stringify(delta.deletes)]);
  await upsertRows(client, table, delta.upserts);
}

/** Import/restart fallback: missing-row detection carries keys only, never payloads. */
export async function reconcileRows(client: PoolClient, table: Table, rows: ReadonlyMap<string, EncodedRow>) {
  const values = [...rows.values()];
  await client.query(`DELETE FROM ${table.name} current WHERE NOT EXISTS (
    SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS incoming(${keyColumns(table)}) WHERE ${sameKey(table)})`, [JSON.stringify(values.map(row => row.key))]);
  await upsertRows(client, table, values.map(row => row.json));
}
