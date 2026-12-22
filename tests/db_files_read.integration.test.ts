import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { isDatabaseConfigured, pool } from '../src/db/index.ts';
import { runPendingMigrations } from '../src/db/migrate.ts';
import {
  fetchFileFromDb,
  getFileStorageUsageFromDb,
  listFilesFromDb,
} from '../src/db/repository.ts';

const enabled = process.env['KRUG_RUN_POSTGRES_INTEGRATION_TESTS'] === '1' && isDatabaseConfigured();

describe('PostgreSQL authoritative file reads', { skip: !enabled }, () => {
  const previousDbTests = process.env['KRUG_ENABLE_DB_TESTS'];
  let userId: number | null = null;
  let fileId: number | null = null;

  after(async () => {
    if (fileId !== null) await pool.query('DELETE FROM public.files WHERE id = $1', [fileId]);
    if (userId !== null) await pool.query('DELETE FROM public.users WHERE id = $1', [userId]);
    if (previousDbTests === undefined) delete process.env['KRUG_ENABLE_DB_TESTS'];
    else process.env['KRUG_ENABLE_DB_TESTS'] = previousDbTests;
    await pool.end();
  });

  it('reads file metadata, lists, and quota usage without relying on process-local indexes', async () => {
    process.env['KRUG_ENABLE_DB_TESTS'] = '1';
    await runPendingMigrations();

    const suffix = randomUUID().replace(/-/g, '');
    const userResult = await pool.query(
      'INSERT INTO public.users (username, password_hash, salt) VALUES ($1, $2, $3) RETURNING id',
      [`file_read_${suffix}`, 'integration-test-hash', 'integration-test-salt']
    );
    userId = Number(userResult.rows[0].id);

    const now = new Date().toISOString();
    const iv = Buffer.alloc(12, 4).toString('base64');
    const authTag = Buffer.alloc(16, 5).toString('base64');
    const fileResult = await pool.query(
      `INSERT INTO public.files
        (uploader_id, filename, mime_type, size, stored_size, compressed, encrypted,
         key_id, iv_b64, auth_tag_b64, checksum, scan_status, storage_key, data_b64, created_at)
       VALUES ($1, 'cross-replica.txt', 'text/plain', 123, 80, false, true,
         'v1', $2, $3, $4, 'clean', 'cross-replica-test.enc', NULL, $5)
       RETURNING id`,
      [userId, iv, authTag, 'c'.repeat(64), now]
    );
    fileId = Number(fileResult.rows[0].id);

    // No corresponding entry is inserted into the process-local db.files map.
    const file = await fetchFileFromDb(fileId);
    assert.ok(file);
    assert.equal(file.id, fileId);
    assert.equal(file.uploader_id, userId);
    assert.equal(file.filename, 'cross-replica.txt');
    assert.equal(file.size, 123);
    assert.equal(file.storage_key, 'cross-replica-test.enc');
    assert.deepEqual(file.iv, Buffer.alloc(12, 4));
    assert.deepEqual(file.auth_tag, Buffer.alloc(16, 5));

    const listed = await listFilesFromDb({ userId, limit: 10 });
    assert.ok(listed);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, fileId);

    assert.equal(await getFileStorageUsageFromDb({ userId }), 123);
  });
});
