import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { isDatabaseConfigured, pool } from '../src/db/index.ts';
import { runPendingMigrations } from '../src/db/migrate.ts';
import { pruneExpiredFilesAsync } from '../src/fileService.ts';
import { allocateFileIdAsync, enqueueFileStorageGcAsync, persistFileWithQuotaAsync, processFileStorageGcBatchAsync } from '../src/db/repository.ts';
import type { FileRecord } from '../src/storeTypes.ts';
import {
  fetchFileFromDb,
  getFileStorageUsageFromDb,
  getFileStorageGcStatsFromDb,
  listFilesFromDb,
} from '../src/db/repository.ts';

const enabled = process.env['KRUG_RUN_POSTGRES_INTEGRATION_TESTS'] === '1' && isDatabaseConfigured();

describe('PostgreSQL authoritative file reads', { skip: !enabled }, () => {
  const previousDbTests = process.env['KRUG_ENABLE_DB_TESTS'];
  let userId: number | null = null;
  let fileId: number | null = null;
  let quotaUserId: number | null = null;
  let chatUserId: number | null = null;
  let quotaChatId: number | null = null;
  const quotaFileIds: number[] = [];
  const expiryFileIds: number[] = [];
  const gcKeys: string[] = [];

  after(async () => {
    if (fileId !== null) await pool.query('DELETE FROM public.files WHERE id = $1', [fileId]);
    if (quotaFileIds.length > 0) await pool.query('DELETE FROM public.files WHERE id = ANY($1::int[])', [quotaFileIds]);
    if (gcKeys.length > 0) await pool.query('DELETE FROM public.file_storage_gc WHERE storage_key = ANY($1::text[])', [gcKeys]);
    if (expiryFileIds.length > 0) await pool.query('DELETE FROM public.files WHERE id = ANY($1::int[])', [expiryFileIds]);
    if (quotaChatId !== null) await pool.query('DELETE FROM public.chats WHERE id = $1', [quotaChatId]);
    if (chatUserId !== null) await pool.query('DELETE FROM public.users WHERE id = $1', [chatUserId]);
    if (quotaUserId !== null) await pool.query('DELETE FROM public.users WHERE id = $1', [quotaUserId]);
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

  it('returns aggregate durable file GC queue health metrics', async () => {
    process.env['KRUG_ENABLE_DB_TESTS'] = '1';
    const stats = await getFileStorageGcStatsFromDb();
    assert.ok(stats);
    for (const key of ['queue_depth', 'due', 'retrying', 'with_errors', 'max_attempts', 'oldest_age_seconds'] as const) {
      assert.ok(Number.isInteger(stats[key]) && stats[key] >= 0, `invalid GC metric: ${key}`);
    }
    assert.ok(stats.due <= stats.queue_depth);
    assert.ok(stats.retrying <= stats.queue_depth);
    assert.ok(stats.with_errors <= stats.queue_depth);
  });
  it('deletes expired file metadata from PostgreSQL instead of pruning only the local cache', async () => {
    process.env['KRUG_ENABLE_DB_TESTS'] = '1';
    assert.ok(userId, 'the authoritative file read test must create the fixture user');

    const suffix = randomUUID().replace(/-/g, '');
    const expired = await pool.query(
      `INSERT INTO public.files
        (uploader_id, filename, mime_type, size, stored_size, compressed, encrypted,
         key_id, iv_b64, auth_tag_b64, checksum, scan_status, storage_key, data_b64,
         created_at, expires_at)
       VALUES ($1, $2, 'text/plain', 17, 17, false, true,
         'v1', $3, $4, $5, 'clean', NULL, $6, NOW() - INTERVAL '2 days', NOW() - INTERVAL '1 day')
       RETURNING id`,
      [userId, `expired_${suffix}.txt`, Buffer.alloc(12, 6).toString('base64'),
        Buffer.alloc(16, 7).toString('base64'), 'e'.repeat(64), Buffer.from('expired').toString('base64')]
    );
    const expiredId = Number(expired.rows[0].id);
    expiryFileIds.push(expiredId);

    const removed = await pruneExpiredFilesAsync();
    assert.ok(removed >= 1);
    const persisted = await pool.query('SELECT id FROM public.files WHERE id = $1', [expiredId]);
    assert.equal(persisted.rowCount, 0);
    assert.equal(await fetchFileFromDb(expiredId), null);

    // Expiry deletion and the durable object-cleanup item must commit atomically.
    const expiredStorageKey = `file_${expiredId}_${'e'.repeat(12)}.enc`;
    gcKeys.push(expiredStorageKey);
    const queued = await pool.query(
      'SELECT not_before FROM public.file_storage_gc WHERE storage_key = $1',
      [expiredStorageKey]
    );
    assert.equal(queued.rowCount, 1);
    assert.ok(new Date(queued.rows[0]?.not_before).getTime() >= Date.now() + 9 * 60 * 1000);
    await pool.query(
      'UPDATE public.file_storage_gc SET not_before = now() - interval \'1 second\', next_attempt_at = now() - interval \'1 second\' WHERE storage_key = $1',
      [expiredStorageKey]
    );
    const deletedObjects: string[] = [];
    const gcResult = await processFileStorageGcBatchAsync(async (key) => { deletedObjects.push(key); }, 5);
    assert.deepEqual(deletedObjects, [expiredStorageKey]);
    assert.equal(gcResult.deleted, 1);
  });

  it('serializes concurrent uploads against the same PostgreSQL user quota', async () => {
    process.env['KRUG_ENABLE_DB_TESTS'] = '1';
    await runPendingMigrations();

    const suffix = randomUUID().replace(/-/g, '');
    const userResult = await pool.query(
      'INSERT INTO public.users (username, password_hash, salt) VALUES ($1, $2, $3) RETURNING id',
      [`file_quota_${suffix}`, 'integration-test-hash', 'integration-test-salt']
    );
    quotaUserId = Number(userResult.rows[0].id);

    const makeFile = async (label: string): Promise<FileRecord> => {
      const id = await allocateFileIdAsync();
      quotaFileIds.push(id);
      return {
        id,
        uploader_id: quotaUserId!,
        chat_id: null,
        filename: `${label}.txt`,
        mime_type: 'text/plain',
        size: 60,
        stored_size: 60,
        compressed: false,
        encrypted: true,
        key_id: 'v1',
        storage_key: `upload-candidate-${id}.enc`,
        iv: Buffer.alloc(12, 1),
        auth_tag: Buffer.alloc(16, 2),
        checksum: id.toString(16).padStart(64, '0'),
        scan_status: 'clean',
        data: Buffer.from(label),
        created_at: new Date().toISOString(),
        expires_at: null,
      };
    };

    const [first, second] = await Promise.all([makeFile('quota-first'), makeFile('quota-second')]);
    const results = await Promise.all([
      persistFileWithQuotaAsync(first, first.uploader_id, first.storage_key, 100, 0),
      persistFileWithQuotaAsync(second, second.uploader_id, second.storage_key, 100, 0),
    ]);

    assert.equal(results.filter((result) => result === 'inserted').length, 1);
    assert.equal(results.filter((result) => result === 'user_quota').length, 1);
    const persisted = await pool.query('SELECT COALESCE(SUM(size), 0)::int AS total FROM public.files WHERE uploader_id = $1', [quotaUserId]);
    assert.equal(Number(persisted.rows[0].total), 60);

    // Model both upload cleanup cases: the quota loser is unreferenced and
    // should be deleted; the committed winner remains protected by its DB row.
    const rejectedFile = results[0] === 'user_quota' ? first : second;
    const acceptedFile = results[0] === 'inserted' ? first : second;
    const rejectedObjectKey = rejectedFile.storage_key!;
    const acceptedObjectKey = acceptedFile.storage_key!;
    gcKeys.push(rejectedObjectKey, acceptedObjectKey);
    await enqueueFileStorageGcAsync(rejectedObjectKey);
    await enqueueFileStorageGcAsync(acceptedObjectKey);
    await pool.query(
      'UPDATE public.file_storage_gc SET not_before = now() - interval \'1 second\', next_attempt_at = now() - interval \'1 second\' WHERE storage_key = ANY($1::text[])',
      [[rejectedObjectKey, acceptedObjectKey]]
    );
    const cleanupDeletes: string[] = [];
    const cleanupResult = await processFileStorageGcBatchAsync(async (key) => {
      cleanupDeletes.push(key);
    }, 100);
    assert.ok(cleanupDeletes.includes(rejectedObjectKey), 'the unreferenced quota loser must be collected');
    assert.ok(!cleanupDeletes.includes(acceptedObjectKey), 'a committed upload must never be deleted');
    assert.ok(cleanupResult.deleted >= 1);
    assert.ok(cleanupResult.active >= 1, 'a possibly committed upload must be protected by its active metadata row');
  });

  it('serializes concurrent uploads against the same PostgreSQL chat quota', async () => {
    process.env['KRUG_ENABLE_DB_TESTS'] = '1';
    assert.ok(quotaUserId, 'user quota test must create the primary fixture user');

    const suffix = randomUUID().replace(/-/g, '');
    const secondUser = await pool.query(
      'INSERT INTO public.users (username, password_hash, salt) VALUES ($1, $2, $3) RETURNING id',
      [`file_chat_quota_${suffix}`, 'integration-test-hash', 'integration-test-salt']
    );
    chatUserId = Number(secondUser.rows[0].id);

    const chatResult = await pool.query(
      "INSERT INTO public.chats (kind, title, created_by) VALUES ('group', $1, $2) RETURNING id",
      [`file_quota_chat_${suffix}`, quotaUserId]
    );
    quotaChatId = Number(chatResult.rows[0].id);
    await pool.query(
      "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member')",
      [quotaChatId, quotaUserId, chatUserId]
    );

    const makeFile = async (uploaderId: number, label: string): Promise<FileRecord> => {
      const id = await allocateFileIdAsync();
      quotaFileIds.push(id);
      return {
        id,
        uploader_id: uploaderId,
        chat_id: quotaChatId,
        filename: `${label}.txt`,
        mime_type: 'text/plain',
        size: 60,
        stored_size: 60,
        compressed: false,
        encrypted: true,
        key_id: 'v1',
        storage_key: null,
        iv: Buffer.alloc(12, 3),
        auth_tag: Buffer.alloc(16, 4),
        checksum: id.toString(16).padStart(64, '0'),
        scan_status: 'clean',
        data: Buffer.from(label),
        created_at: new Date().toISOString(),
        expires_at: null,
      };
    };

    const [first, second] = await Promise.all([
      makeFile(quotaUserId, 'chat-quota-first'),
      makeFile(chatUserId, 'chat-quota-second'),
    ]);
    const results = await Promise.all([
      persistFileWithQuotaAsync(first, first.uploader_id, null, 0, 100),
      persistFileWithQuotaAsync(second, second.uploader_id, null, 0, 100),
    ]);

    assert.equal(results.filter((result) => result === 'inserted').length, 1);
    assert.equal(results.filter((result) => result === 'chat_quota').length, 1);
    const persisted = await pool.query('SELECT COALESCE(SUM(size), 0)::int AS total FROM public.files WHERE chat_id = $1', [quotaChatId]);
    assert.equal(Number(persisted.rows[0].total), 60);
  });

  it('rejects a chat upload when membership revocation wins the membership lock race', async () => {
    process.env['KRUG_ENABLE_DB_TESTS'] = '1';
    assert.ok(quotaUserId && chatUserId && quotaChatId, 'chat quota fixture must exist');

    const candidate = await allocateFileIdAsync();
    quotaFileIds.push(candidate);
    const file: FileRecord = {
      id: candidate,
      uploader_id: chatUserId,
      chat_id: quotaChatId,
      filename: 'revoked-before-upload.txt',
      mime_type: 'text/plain',
      size: 12,
      stored_size: 12,
      compressed: false,
      encrypted: true,
      key_id: 'v1',
      storage_key: null,
      iv: Buffer.alloc(12, 11),
      auth_tag: Buffer.alloc(16, 12),
      checksum: candidate.toString(16).padStart(64, '0'),
      scan_status: 'clean',
      data: Buffer.from('revoked'),
      created_at: new Date().toISOString(),
      expires_at: null,
    };

    const revoker = await pool.connect();
    try {
      await revoker.query('BEGIN');
      await revoker.query(
        'SELECT id FROM public.chat_members WHERE chat_id = $1 AND user_id = $2 FOR UPDATE',
        [quotaChatId, chatUserId]
      );

      const upload = persistFileWithQuotaAsync(file, chatUserId, null, 0, 0);
      const deadline = Date.now() + 5000;
      let waiting = false;
      while (Date.now() < deadline) {
        const activity = await pool.query(
          `SELECT wait_event_type, query FROM pg_stat_activity
           WHERE datname = current_database()
             AND query LIKE '%file-upload-acl-lock%'
             AND wait_event_type = 'Lock'`
        );
        if (activity.rowCount && activity.rowCount > 0) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(waiting, 'upload authorization query never reached the held membership lock');

      await revoker.query(
        'DELETE FROM public.chat_members WHERE chat_id = $1 AND user_id = $2',
        [quotaChatId, chatUserId]
      );
      await revoker.query('COMMIT');
      await assert.rejects(upload, (error: any) => error?.statusCode === 403);
      const persisted = await pool.query('SELECT id FROM public.files WHERE id = $1', [candidate]);
      assert.equal(persisted.rowCount, 0, 'revoked member upload must not persist a file');
    } catch (error) {
      await revoker.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      revoker.release();
    }
  });

});
