import type { Pool } from "pg";

export async function initializeBrowserSchema(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mewa-browser-schema',0))");
    await client.query(`CREATE TABLE IF NOT EXISTS mewa_browser_sessions (
      id uuid PRIMARY KEY,owner_id text NOT NULL,agent_id text NOT NULL,instance_id uuid NOT NULL,
      status text NOT NULL DEFAULT 'active',url text NOT NULL,paused boolean NOT NULL DEFAULT false,
      persist boolean NOT NULL DEFAULT false,state_cipher text,lease_until timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now());
      CREATE INDEX IF NOT EXISTS mewa_browser_sessions_owner ON mewa_browser_sessions(owner_id,created_at DESC);
      ALTER TABLE mewa_browser_sessions ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'local';
      ALTER TABLE mewa_browser_sessions ADD COLUMN IF NOT EXISTS remote_id text;
      ALTER TABLE mewa_browser_sessions ADD COLUMN IF NOT EXISTS transport_cipher text;
      ALTER TABLE mewa_browser_sessions ADD COLUMN IF NOT EXISTS refs_cipher text;
      ALTER TABLE mewa_browser_sessions ADD COLUMN IF NOT EXISTS preview bytea;
      ALTER TABLE mewa_browser_sessions ADD COLUMN IF NOT EXISTS touched_at timestamptz NOT NULL DEFAULT now();
      CREATE TABLE IF NOT EXISTS mewa_browser_downloads (
      id uuid PRIMARY KEY,session_id uuid NOT NULL REFERENCES mewa_browser_sessions(id),owner_id text NOT NULL,
      agent_id text NOT NULL,filename text NOT NULL,content bytea NOT NULL,created_at timestamptz NOT NULL DEFAULT now());`);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
