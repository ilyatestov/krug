import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { isDatabaseConfigured, pool } from '../src/db/index.ts';
import { runPendingMigrations } from '../src/db/migrate.ts';
import { deleteFileAsync, enqueueFileStorageGcAsync, persistFileRotationAsync, processFileStorageGcBatchAsync } from '../src/db/repository.ts';
import type { FileRecord } from '../src/store.ts';

const enabled = process.env['KRUG_RUN_POSTGRES_INTEGRATION_TESTS'] === '1' && isDatabaseConfigured();

describe('PostgreSQL file rotation compare-and-swap', { skip: !enabled }, () => {
  const previousDbTests = process.env['KRUG_ENABLE_DB_TESTS'];
  let userId: number | null = null;
  let fileId: number | null = null;
  const gcKeys: string[] = [];

  after(async () => {
    if (gcKeys.length > 0) await pool.query('DELETE FROM public.file_storage_gc WHERE storage_key = ANY($1::text[])', [gcKeys]);
    if (fileId !== null) await pool.query('DELETE FROM public.files WHERE id = $1', [fileId]);
    if (userId !== null) await pool.query('DELETE FROM public.users WHERE id = $1', [userId]);
    if (previousDbTests === undefined) delete process.env['KRUG_ENABLE_DB_TESTS'];
    else process.env['KRUG_ENABLE_DB_TESTS'] = previousDbTests;
    await pool.end();
  });

  it('allows exactly one of two concurrent rotations from the same source version', async () => {
    process.env['KRUG_ENABLE_DB_TESTS'] = '1';
    await runPendingMigrations();

    const suffix = randomUUID().replace(/-/g, '');
    const userResult = await pool.query(
      'INSERT INTO public.users (username, password_hash, salt) VALUES ($1, $2, $3) RETURNING id',
      [`rotation_cas_${suffix}`, 'integration-test-hash', 'integration-test-salt']
    );
    userId = Number(userResult.rows[0].id);

    const now = new Date().toISOString();
    const initialIv = Buffer.alloc(12, 1);
    const initialTag = Buffer.alloc(16, 1);
    const fileResult = await pool.query(
      `INSERT INTO public.files
        (uploader_id, filename, mime_type, size, stored_size, compressed, encrypted,
         key_id, iv_b64, auth_tag_b64, checksum, scan_status, storage_key, data_b64, created_at)
       VALUES ($1, $2, $3, $4, $5, false, true, 'v1', $6, $7, $8, 'clean', NULL, NULL, $9)
       RETURNING id`,
      [
        userId,
        'rotation-cas.txt',
        'text/plain',
        32,
        32,
        initialIv.toString('base64'),
        initialTag.toString('base64'),
        'a'.repeat(64),
        now,
      ]
    );
    fileId = Number(fileResult.rows[0].id);

    const source: FileRecord = {
      id: fileId,
      uploader_id: userId,
      chat_id: null,
      filename: 'rotation-cas.txt',
      mime_type: 'text/plain',
      size: 32,
      stored_size: 32,
      compressed: false,
      encrypted: true,
      key_id: 'v1',
      storage_key: null,
      iv: initialIv,
      auth_tag: initialTag,
      checksum: 'a'.repeat(64),
      scan_status: 'clean',
      data: Buffer.alloc(0),
      created_at: now,
      expires_at: null,
    };
    const expected = {
      storageKey: null,
      keyId: 'v1',
      ivB64: initialIv.toString('base64'),
      authTagB64: initialTag.toString('base64'),
      checksum: source.checksum,
    };
    const candidateV2: FileRecord = {
      ...source,
      key_id: 'v2',
      storage_key: 'rotation-v2-immutable.enc',
      iv: Buffer.alloc(12, 2),
      auth_tag: Buffer.alloc(16, 2),
      stored_size: 48,
    };
    const candidateV3: FileRecord = {
      ...source,
      key_id: 'v3',
      storage_key: 'rotation-v3-immutable.enc',
      iv: Buffer.alloc(12, 3),
      auth_tag: Buffer.alloc(16, 3),
      stored_size: 56,
    };

    const results = await Promise.all([
      persistFileRotationAsync(candidateV2, expected, candidateV2.storage_key!),
      persistFileRotationAsync(candidateV3, expected, candidateV3.storage_key!),
    ]);
    assert.equal(results.filter(Boolean).length, 1, 'one compare-and-swap must win and the stale writer must lose');

    const persisted = await pool.query(
      'SELECT key_id, storage_key, iv_b64, auth_tag_b64 FROM public.files WHERE id = $1',
      [fileId]
    );
    const row = persisted.rows[0];
    assert.ok(row);
    const winner = results[0] ? candidateV2 : candidateV3;
    assert.equal(row.key_id, winner.key_id);
    assert.equal(row.storage_key, winner.storage_key);
    assert.equal(row.iv_b64, winner.iv.toString('base64'));
    assert.equal(row.auth_tag_b64, winner.auth_tag.toString('base64'));

    // Only the winning CAS may enqueue the previous immutable object.
    const previousObjectKey = `file_${fileId}_${'a'.repeat(12)}.enc`;
    gcKeys.push(previousObjectKey, winner.storage_key!);
    const queuedOldObject = await pool.query(
      'SELECT storage_key, not_before FROM public.file_storage_gc WHERE storage_key = $1',
      [previousObjectKey]
    );
    assert.equal(queuedOldObject.rowCount, 1, 'successful CAS must enqueue the old object');
    assert.ok(
      new Date(queuedOldObject.rows[0]?.not_before).getTime() >= Date.now() + 9 * 60 * 1000,
      'superseded objects must remain queued for the full grace period'
    );
    const dueOldObject = await pool.query(
      'UPDATE public.file_storage_gc SET not_before = now() - interval \'1 second\' WHERE storage_key = $1',
      [previousObjectKey]
    );
    assert.equal(dueOldObject.rowCount, 1);
    const deletedObjects: string[] = [];
    const gcResult = await processFileStorageGcBatchAsync(async (key) => { deletedObjects.push(key); }, 5);
    assert.deepEqual(deletedObjects, [previousObjectKey]);
    assert.equal(gcResult.deleted, 1);

    // A losing CAS candidate was never active. Queue it before best-effort
    // immediate deletion so transient object-store failures remain recoverable.
    const loser = results[0] ? candidateV3 : candidateV2;
    const losingCandidateKey = loser.storage_key!;
    gcKeys.push(losingCandidateKey);
    await enqueueFileStorageGcAsync(losingCandidateKey);
    const queuedLosingCandidate = await pool.query(
      'SELECT storage_key, not_before FROM public.file_storage_gc WHERE storage_key = $1',
      [losingCandidateKey]
    );
    assert.equal(queuedLosingCandidate.rowCount, 1, 'a losing CAS candidate must enter durable GC');
    assert.ok(
      new Date(queuedLosingCandidate.rows[0]?.not_before).getTime() >= Date.now() + 9 * 60 * 1000,
      'losing candidates must observe the standard grace period'
    );
    await pool.query(
      'UPDATE public.file_storage_gc SET not_before = now() - interval \'1 second\', next_attempt_at = now() - interval \'1 second\' WHERE storage_key = $1',
      [losingCandidateKey]
    );
    const losingCandidateDeletes: string[] = [];
    const losingCandidateGc = await processFileStorageGcBatchAsync(async (key) => {
      losingCandidateDeletes.push(key);
    }, 5);
    assert.deepEqual(losingCandidateDeletes, [losingCandidateKey]);
    assert.equal(losingCandidateGc.deleted, 1);

    // A queued key that is still referenced by an active row must never be deleted.
    await pool.query(
      'INSERT INTO public.file_storage_gc (storage_key, not_before, next_attempt_at) VALUES ($1, now() - interval \'1 second\', now() - interval \'1 second\')',
      [winner.storage_key]
    );
    const protectedDeletes: string[] = [];
    const protectedResult = await processFileStorageGcBatchAsync(async (key) => { protectedDeletes.push(key); }, 5);
    assert.deepEqual(protectedDeletes, []);
    assert.equal(protectedResult.active, 1);

    // Legacy rows with NULL storage_key still reference their derived object key.
    await pool.query('UPDATE public.files SET storage_key = NULL WHERE id = $1', [fileId]);
    await pool.query(
      'INSERT INTO public.file_storage_gc (storage_key, not_before, next_attempt_at) VALUES ($1, now() - interval \'1 second\', now() - interval \'1 second\')',
      [previousObjectKey]
    );
    const legacyProtectedDeletes: string[] = [];
    const legacyProtectedResult = await processFileStorageGcBatchAsync(async (key) => { legacyProtectedDeletes.push(key); }, 1);
    assert.deepEqual(legacyProtectedDeletes, []);
    assert.equal(legacyProtectedResult.active, 1);
    await pool.query('UPDATE public.files SET storage_key = $2 WHERE id = $1', [fileId, winner.storage_key]);

    // Failed object-store deletes remain queued with a retry schedule.
    const retryKey = `rotation-retry-${suffix}.enc`;
    gcKeys.push(retryKey);
    await pool.query(
      'INSERT INTO public.file_storage_gc (storage_key, not_before, next_attempt_at) VALUES ($1, now() - interval \'1 second\', now() - interval \'1 second\')',
      [retryKey]
    );
    const failedAttempt = await processFileStorageGcBatchAsync(async () => {
      throw new Error('simulated object-store outage');
    }, 1);
    assert.equal(failedAttempt.retried, 1);
    const retryState = await pool.query(
      'SELECT attempts, last_error, next_attempt_at FROM public.file_storage_gc WHERE storage_key = $1',
      [retryKey]
    );
    assert.equal(Number(retryState.rows[0]?.attempts), 1);
    assert.match(String(retryState.rows[0]?.last_error), /simulated object-store outage/);
    await pool.query(
      'UPDATE public.file_storage_gc SET next_attempt_at = now() - interval \'1 second\' WHERE storage_key = $1',
      [retryKey]
    );
    const successfulRetry: string[] = [];
    const retriedResult = await processFileStorageGcBatchAsync(async (key) => { successfulRetry.push(key); }, 1);
    assert.deepEqual(successfulRetry, [retryKey]);
    assert.equal(retriedResult.deleted, 1);

    // Two replicas racing for one due item must perform the object deletion once.
    const concurrentKey = `rotation-concurrent-${suffix}.enc`;
    gcKeys.push(concurrentKey);
    await pool.query(
      'INSERT INTO public.file_storage_gc (storage_key, not_before, next_attempt_at) VALUES ($1, now() - interval \'1 second\', now() - interval \'1 second\')',
      [concurrentKey]
    );
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    let releaseDelete!: () => void;
    const holdDelete = new Promise<void>((resolve) => { releaseDelete = resolve; });
    let deleteCalls = 0;
    const firstWorker = processFileStorageGcBatchAsync(async () => {
      deleteCalls += 1;
      signalStarted();
      await holdDelete;
    }, 1);
    await started;
    const secondWorker = processFileStorageGcBatchAsync(async () => { deleteCalls += 1; }, 1);
    releaseDelete();
    const [firstWorkerResult, secondWorkerResult] = await Promise.all([firstWorker, secondWorker]);
    assert.equal(deleteCalls, 1, 'only one worker may delete a claimed object');
    assert.equal(firstWorkerResult.deleted + secondWorkerResult.deleted, 1);

    // A deleted/recreated row can reuse the same numeric ID and old encryption
    // metadata. The checksum comparison prevents a stale rotation from winning
    // against a different file generation (an ABA-style race).
    await pool.query(
      `UPDATE public.files
       SET key_id = 'v1', storage_key = NULL, iv_b64 = $2, auth_tag_b64 = $3, checksum = $4
       WHERE id = $1`,
      [fileId, initialIv.toString('base64'), initialTag.toString('base64'), 'b'.repeat(64)]
    );
    const staleGenerationWrite = await persistFileRotationAsync(
      candidateV2,
      expected,
      candidateV2.storage_key!
    );
    assert.equal(staleGenerationWrite, false);
    const afterStaleWrite = await pool.query(
      'SELECT checksum, key_id, storage_key FROM public.files WHERE id = $1',
      [fileId]
    );
    assert.equal(afterStaleWrite.rows[0]?.checksum, 'b'.repeat(64));
    assert.equal(afterStaleWrite.rows[0]?.key_id, 'v1');
    assert.equal(afterStaleWrite.rows[0]?.storage_key, null);

    // Deletion must return the storage reference from the row actually removed,
    // not a potentially stale process-local record captured before rotation.
    await pool.query(
      'UPDATE public.files SET storage_key = $2 WHERE id = $1',
      [fileId, 'rotation-current-object.enc']
    );
    gcKeys.push('rotation-current-object.enc');
    const deletedStorageRef = await deleteFileAsync(fileId);
    assert.deepEqual(deletedStorageRef, {
      storageKey: 'rotation-current-object.enc',
      checksum: 'b'.repeat(64),
    });
    const queuedDelete = await pool.query(
      'SELECT storage_key, not_before FROM public.file_storage_gc WHERE storage_key = $1',
      ['rotation-current-object.enc']
    );
    assert.equal(queuedDelete.rowCount, 1, 'metadata deletion must enqueue the actual removed object');
    assert.ok(new Date(queuedDelete.rows[0]?.not_before).getTime() >= Date.now() + 9 * 60 * 1000);
    const deletedRow = await pool.query('SELECT id FROM public.files WHERE id = $1', [fileId]);
    assert.equal(deletedRow.rowCount, 0);
    fileId = null;
  });
});
