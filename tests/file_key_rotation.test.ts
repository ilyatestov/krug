import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { decryptBuffer, encryptBuffer, rotateFileEncryptionKeys } from '../src/fileService.ts';
import { setDbBackendForTests } from '../src/db/repository.ts';
import { getEncryptedObject, putEncryptedObject } from '../src/storage.ts';
import { db, resetStore, type FileRecord } from '../src/store.ts';

describe('file encryption key rotation with immutable object keys', () => {
  const previousEnv = {
    driver: process.env['KRUG_STORAGE_DRIVER'],
    storageDir: process.env['KRUG_STORAGE_DIR'],
    keyring: process.env['KRUG_FILE_ENCRYPTION_KEYS'],
    activeKeyId: process.env['KRUG_FILE_ENCRYPTION_KEY_ID'],
  };
  let storageDir = '';
  let file: FileRecord;
  let originalCiphertext: Buffer;
  let originalStorageKey: string;
  const plaintext = Buffer.from('important user file contents');

  beforeEach(async () => {
    resetStore();
    if (storageDir) fs.rmSync(storageDir, { recursive: true, force: true });
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-key-rotation-'));
    process.env['KRUG_STORAGE_DRIVER'] = 'fs';
    process.env['KRUG_STORAGE_DIR'] = storageDir;
    process.env['KRUG_FILE_ENCRYPTION_KEYS'] = JSON.stringify({
      v1: 'old-key-material-for-rotation-test',
      v2: 'new-key-material-for-rotation-test',
      v3: 'third-key-material-for-rotation-test',
    });
    process.env['KRUG_FILE_ENCRYPTION_KEY_ID'] = 'v1';
    setDbBackendForTests(null);

    const original = encryptBuffer(plaintext, 'v1');
    originalCiphertext = original.encrypted;
    const checksum = crypto.createHash('sha256').update(plaintext).digest('hex');
    file = {
      id: 71,
      uploader_id: 5,
      chat_id: null,
      filename: 'important.txt',
      mime_type: 'text/plain',
      size: plaintext.length,
      stored_size: original.encrypted.length,
      compressed: false,
      encrypted: true,
      key_id: original.keyId,
      storage_key: null,
      iv: original.iv,
      auth_tag: original.authTag,
      checksum,
      scan_status: 'clean',
      data: Buffer.alloc(0),
      created_at: new Date().toISOString(),
      expires_at: null,
    };
    originalStorageKey = `file_${file.id}_${checksum.slice(0, 12)}.enc`;
    await putEncryptedObject(originalStorageKey, originalCiphertext);
    db.files.set(file.id, file);
  });

  after(() => {
    setDbBackendForTests(null);
    resetStore();
    fs.rmSync(storageDir, { recursive: true, force: true });
    if (previousEnv.driver === undefined) delete process.env['KRUG_STORAGE_DRIVER'];
    else process.env['KRUG_STORAGE_DRIVER'] = previousEnv.driver;
    if (previousEnv.storageDir === undefined) delete process.env['KRUG_STORAGE_DIR'];
    else process.env['KRUG_STORAGE_DIR'] = previousEnv.storageDir;
    if (previousEnv.keyring === undefined) delete process.env['KRUG_FILE_ENCRYPTION_KEYS'];
    else process.env['KRUG_FILE_ENCRYPTION_KEYS'] = previousEnv.keyring;
    if (previousEnv.activeKeyId === undefined) delete process.env['KRUG_FILE_ENCRYPTION_KEY_ID'];
    else process.env['KRUG_FILE_ENCRYPTION_KEY_ID'] = previousEnv.activeKeyId;
  });

  it('keeps the active legacy object intact when metadata persistence fails', async () => {
    setDbBackendForTests({
      async transaction<T>(): Promise<T> {
        throw new Error('simulated metadata persistence failure');
      },
      async read<T>(): Promise<T> {
        throw new Error('unexpected read');
      },
    });

    await assert.rejects(() => rotateFileEncryptionKeys('v2'));
    const stored = await getEncryptedObject(originalStorageKey);
    assert.deepEqual(stored, originalCiphertext);
    assert.equal(file.key_id, 'v1');
    assert.equal(file.storage_key, null);
    assert.deepEqual(decryptBuffer(stored!, file.iv, file.auth_tag, file.key_id), plaintext);
  });

  it('deletes the object when the database row was already deleted by the caller', async () => {
    const { removeFileRecord } = await import('../src/fileService.ts');
    assert.ok(await getEncryptedObject(originalStorageKey));
    removeFileRecord(file.id, file, true);
    assert.equal(await getEncryptedObject(originalStorageKey), null);
  });

  it('keeps both object versions readable when COMMIT succeeds but its acknowledgement is lost', async () => {
    const committed: { current: FileRecord | null } = { current: null };
    const tx = {
      async updateFileIfUnchanged(
        candidate: FileRecord,
        _expected: { storageKey: string | null; keyId: string; ivB64: string; authTagB64: string; checksum: string },
        storageKey: string | null
      ) {
        committed.current = { ...candidate, storage_key: storageKey };
        return true;
      },
    };
    setDbBackendForTests({
      async transaction<T>(fn: (context: any) => Promise<T>): Promise<T> {
        await fn(tx);
        // Model PostgreSQL durably committing before the connection fails.
        throw new Error('connection lost after COMMIT');
      },
      async read<T>(): Promise<T> {
        throw new Error('unexpected read');
      },
    });

    await assert.rejects(() => rotateFileEncryptionKeys('v2'));
    const persisted = committed.current;
    assert.ok(persisted?.storage_key);
    assert.notEqual(persisted.storage_key, originalStorageKey);
    const oldObject = await getEncryptedObject(originalStorageKey);
    const committedObject = await getEncryptedObject(persisted.storage_key);
    assert.deepEqual(oldObject, originalCiphertext);
    assert.ok(committedObject);
    assert.deepEqual(
      decryptBuffer(committedObject!, persisted.iv, persisted.auth_tag, persisted.key_id),
      plaintext
    );
  });

  it('uses independent immutable objects for concurrent rotations', async () => {
    const candidates: FileRecord[] = [];
    let active = {
      storageKey: file.storage_key,
      keyId: file.key_id,
      ivB64: file.iv.toString('base64'),
      authTagB64: file.auth_tag.toString('base64'),
      checksum: file.checksum,
    };
    const tx = {
      async updateFileIfUnchanged(
        candidate: FileRecord,
        expected: { storageKey: string | null; keyId: string; ivB64: string; authTagB64: string; checksum: string },
        storageKey: string | null
      ) {
        if (
          active.storageKey !== expected.storageKey ||
          active.keyId !== expected.keyId ||
          active.ivB64 !== expected.ivB64 ||
          active.authTagB64 !== expected.authTagB64 ||
          active.checksum !== expected.checksum
        ) return false;
        active = {
          storageKey,
          keyId: candidate.key_id,
          ivB64: candidate.iv.toString('base64'),
          authTagB64: candidate.auth_tag.toString('base64'),
          checksum: candidate.checksum,
        };
        candidates.push({ ...candidate, storage_key: storageKey });
        return true;
      },
    };
    setDbBackendForTests({
      async transaction<T>(fn: (context: any) => Promise<T>): Promise<T> {
        return fn(tx);
      },
      async read<T>(): Promise<T> {
        throw new Error('unexpected read');
      },
    });

    await Promise.all([
      rotateFileEncryptionKeys('v2'),
      rotateFileEncryptionKeys('v3'),
    ]);

    assert.equal(candidates.length, 1, 'only one concurrent rotation may win the source-version compare-and-swap');
    assert.ok(candidates[0].storage_key);
    assert.deepEqual(await getEncryptedObject(originalStorageKey), originalCiphertext);
    assert.equal(fs.readdirSync(storageDir).length, 2, 'the losing candidate object must be removed');

    const candidate = candidates[0];
    const object = await getEncryptedObject(candidate.storage_key!);
    assert.ok(object);
    assert.deepEqual(
      decryptBuffer(object!, candidate.iv, candidate.auth_tag, candidate.key_id),
      plaintext
    );
  });
});
