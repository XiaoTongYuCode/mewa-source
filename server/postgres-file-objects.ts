import type { Pool } from 'pg';
import { fileDigest, verifyObjectBytes, type ManagedObjectStorage } from './oss-object-storage.js';

export function postgresFileObjects(pool: Pool, storage: ManagedObjectStorage) {
  async function write(scope: string, id: string, data: Buffer, contentType: string) {
    const key = `${storage.prefix}/${scope}/${id}`, digest = fileDigest(data);
    // Reserve before network I/O in its own committed transaction. A failed PUT
    // or lost primary COMMIT acknowledgement can never leave an untracked object.
    const row = await pool.query(`INSERT INTO mewa_file_objects(object_key,store_id,sha256,bytes)
      VALUES($1,$2,$3,$4) ON CONFLICT(object_key) DO UPDATE
      SET reservation_until=now()+interval '1 hour'
      WHERE mewa_file_objects.store_id=excluded.store_id AND mewa_file_objects.sha256=excluded.sha256 AND mewa_file_objects.bytes=excluded.bytes
      RETURNING object_key`, [key, storage.storeId, digest, data.length]);
    if (!row.rowCount) throw new Error('Object identifier conflicts with existing file');
    await storage.client.put(key, data, { headers: { 'Content-Type': contentType, 'x-oss-object-acl': 'private', 'x-oss-server-side-encryption': 'AES256' } });
    verifyObjectBytes((await storage.client.get(key)).content, data.length, digest);
    return key;
  }
  async function read(row: { object_key: string; store_id: string; bytes: number; sha256: string }) {
    if (row.store_id !== storage.storeId || !row.object_key.startsWith(`${storage.prefix}/`)) throw new Error('File belongs to another object store');
    return verifyObjectBytes((await storage.client.get(row.object_key)).content, row.bytes, row.sha256);
  }
  async function reap() {
    const client = await pool.connect(); let removed = 0;
    try {
      await client.query('BEGIN');
      const rows = await client.query(`SELECT object_key FROM mewa_file_objects o WHERE store_id=$1
        AND reservation_until<=clock_timestamp() AND NOT EXISTS(SELECT 1 FROM mewa_files f WHERE f.object_key=o.object_key)
        ORDER BY created_at LIMIT 50 FOR UPDATE OF o SKIP LOCKED`, [storage.storeId]);
      for (const row of rows.rows) {
        if (!row.object_key.startsWith(`${storage.prefix}/`)) continue;
        // Fresh snapshot after the row lock. FK insertion must wait on this lock.
        if ((await client.query('SELECT 1 FROM mewa_files WHERE object_key=$1 LIMIT 1', [row.object_key])).rowCount) continue;
        try { await storage.client.delete(row.object_key); }
        catch (error) { if (!(error && typeof error === 'object' && 'status' in error && error.status === 404)) throw error; }
        await client.query('DELETE FROM mewa_file_objects WHERE object_key=$1', [row.object_key]); removed++;
      }
      await client.query('COMMIT'); return { removed };
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }
  return { write, read, reap };
}
