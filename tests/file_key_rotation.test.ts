import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { decryptBuffer, encryptBuffer, rotateFileEncryptionKeys } from '../src/fileService.ts';
import { setDbBackendForTests } from '../src/db/repository.ts';
import { getEncryptedObject, putEncryptedObject } from '../src/storage.ts';
import { db, resetStore, type FileRecord } from '../src/store.ts';

describe('file encryption key rotation', () => {
  const previousEnv = {
    driver: process.env['KRUG_STORAGE_DRIVER'],
    storageDir: process.env['KRUG_STORAGE_DIR'],
    keyring: process.env['KRUG_FILE_ENCRYPTION_KEYS'],
    activeKeyId: process.env['KRUG_FILE_ENCRYPTION_KEY_ID'],
  };
  let storageDir = '';

  beforeEach(() => {
    resetStore();
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-key-rotation-'));
    process.env['KRUG_STORAGE_DRIVER'] = 'fs';
    process.env['KRUG_STORAGE_DIR'] = storageDir;
    process.env['KRUG_FILE_ENCRYPTION_KEYS'] = JSON.stringify({
      v1: 'old-key-material-for-rotation-test',
      v2: 'new-key-material-for-rotation-test',
    });
    process.env['KRUG_FILE_ENCRYPTION_KEY_ID'] = 'v1';
    setDbBackendForTests(null);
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

  it('restores the original external ciphertext when metadata persistence fails', async () => {
    const plaintext = Buffer.from('important user file contents');
    const original = encryptBuffer(plaintext, 'v1');
    const checksum = (await import('node:crypto')).createHash('sha256').update(plaintext).digest('hex');
    const file: FileRecord = {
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
      iv: original.iv,
      auth_tag: original.authTag,
      checksum,
      scan_status: 'clean',
      data: Buffer.alloc(0),
      created_at: new Date().toISOString(),
      expires_at: null,
    };
    const storageKey = `file_${file.id}_${checksum.slice(0, 12)}.enc`;
    await putEncryptedObject(storageKey, original.encrypted);
    db.files.set(file.id, file);

    setDbBackendForTests({
      async transaction<T>(): Promise<T> {
        throw new Error('simulated metadata persistence failure');
      },
      async read<T>(): Promise<T> {
        throw new Error('unexpected read');
      },
    });

    await assert.rejects(() => rotateFileEncryptionKeys('v2'));
    const storedAfterFailure = await getEncryptedObject(storageKey);
    assert.ok(storedAfterFailure);
    assert.deepEqual(storedAfterFailure, original.encrypted);
    assert.equal(file.key_id, 'v1');
    assert.deepEqual(file.iv, original.iv);
    assert.deepEqual(file.auth_tag, original.authTag);
    assert.deepEqual(decryptBuffer(storedAfterFailure, file.iv, file.auth_tag, file.key_id), plaintext);
  });
});
