import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { encryptBackupEnvelope, exportStoreSnapshotAsync, restoreLatestBackupIfEmptyAsync, restoreStoreSnapshotAsync } from '../src/backup.ts';
import { encryptBuffer } from '../src/fileService.ts';
import { deleteEncryptedObject, getEncryptedObject, putEncryptedObject } from '../src/storage.ts';
import { db, resetStore, type FileRecord, type UserRecord } from '../src/store.ts';

describe('external file storage in backups', () => {
  const envKeys = [
    'KRUG_FILE_ENCRYPTION_KEY',
    'KRUG_STORAGE_DRIVER',
    'KRUG_STORAGE_DIR',
    'SQL_HOST',
    'SQL_USER',
    'SQL_PASSWORD',
    'SQL_DB_NAME',
    'KRUG_ENABLE_DB_TESTS',
    'KRUG_BACKUP_DIR',
    'KRUG_DATA_DIR',
    'KRUG_AUTO_RESTORE',
  ] as const;
  const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
  const storageDir = mkdtempSync(path.join(tmpdir(), 'krug-backup-objects-'));
  const backupDir = mkdtempSync(path.join(tmpdir(), 'krug-backup-auto-'));
  const dataDir = mkdtempSync(path.join(tmpdir(), 'krug-backup-data-'));

  after(() => {
    resetStore();
    for (const key of envKeys) {
      const value = previousEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(storageDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('includes external objects in full backups and fails closed when an object is missing', async () => {
    resetStore();
    process.env['KRUG_FILE_ENCRYPTION_KEY'] = 'pg-it-backup-restore-key-32-bytes-long!!';
    process.env['KRUG_STORAGE_DRIVER'] = 'fs';
    process.env['KRUG_STORAGE_DIR'] = storageDir;
    for (const key of ['SQL_HOST', 'SQL_USER', 'SQL_PASSWORD', 'SQL_DB_NAME', 'KRUG_ENABLE_DB_TESTS']) {
      delete process.env[key];
    }

    const now = new Date().toISOString();
    const user: UserRecord = {
      id: 900001,
      username: 'backup_external_owner',
      password_hash: 'hash',
      salt: 'salt',
      role: 'admin',
      display_name: null,
      avatar_path: null,
      bio: null,
      email: null,
      phone: null,
      privacy_show_email: 0,
      privacy_show_phone: 0,
      privacy_online_visible: 1,
      theme: 'light',
      notify_enabled: 1,
      notify_push: 1,
      notify_email: 0,
      two_factor_secret: null,
      two_factor_enabled: 0,
      created_at: now,
      last_login_at: null,
      is_active: 1,
    };
    db.users.set(user.id, user);

    const originalFileContent = Buffer.from('original-file-content');
    const checksum = createHash('sha256').update(originalFileContent).digest('hex');
    const encryptedFile = encryptBuffer(originalFileContent, 'v1');
    const encryptedPayload = encryptedFile.encrypted;
    const file: FileRecord = {
      id: 900002,
      uploader_id: user.id,
      chat_id: null,
      filename: 'archive.bin',
      mime_type: 'application/octet-stream',
      size: originalFileContent.length,
      stored_size: encryptedPayload.length,
      compressed: false,
      encrypted: true,
      key_id: encryptedFile.keyId,
      iv: encryptedFile.iv,
      auth_tag: encryptedFile.authTag,
      checksum,
      scan_status: 'clean',
      data: Buffer.alloc(0),
      created_at: now,
      expires_at: null,
    };
    db.files.set(file.id, file);
    const storageKey = `file_${file.id}_${checksum.slice(0, 12)}.enc`;
    await putEncryptedObject(storageKey, encryptedPayload);

    const fullBackup = await exportStoreSnapshotAsync({ includeExternalFileData: true });
    const fullFile = fullBackup.files.find(([id]) => id === file.id)?.[1];
    assert.equal(fullFile?.data_b64, encryptedPayload.toString('base64'));
    assert.equal(fullFile?.external_storage, undefined);

    const externalOnlyBackup = await exportStoreSnapshotAsync({ includeExternalFileData: false });
    const externalOnlyFile = externalOnlyBackup.files.find(([id]) => id === file.id)?.[1];
    assert.equal(externalOnlyFile?.data_b64, '');
    assert.equal(externalOnlyFile?.external_storage, true);

    await restoreStoreSnapshotAsync(externalOnlyBackup);
    assert.equal(db.files.get(file.id)?.data.length, 0);
    assert.deepEqual(await getEncryptedObject(storageKey), encryptedPayload);

    // Startup auto-restore must use the async object-store preflight before changing memory.
    process.env['KRUG_BACKUP_DIR'] = backupDir;
    process.env['KRUG_DATA_DIR'] = dataDir;
    process.env['KRUG_AUTO_RESTORE'] = '1';
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(
      path.join(backupDir, 'krug-backup-auto-restore.json'),
      JSON.stringify(encryptBackupEnvelope(externalOnlyBackup)),
      'utf-8'
    );
    resetStore();
    const autoRestored = await restoreLatestBackupIfEmptyAsync();
    assert.equal(autoRestored.restored, true);
    assert.equal(autoRestored.source, 'krug-backup-auto-restore.json');
    assert.equal(db.users.has(user.id), true);
    assert.equal(db.files.get(file.id)?.data.length, 0);
    assert.deepEqual(await getEncryptedObject(storageKey), encryptedPayload);

    const sentinel: UserRecord = { ...user, id: 900003, username: 'must_survive_failed_restore' };
    db.users.set(sentinel.id, sentinel);
    await deleteEncryptedObject(storageKey);

    await assert.rejects(
      exportStoreSnapshotAsync({ includeExternalFileData: true }),
      /Не удалось включить содержимое файла/
    );
    await assert.rejects(
      restoreStoreSnapshotAsync(externalOnlyBackup),
      /Внешнее содержимое файла/
    );
    assert.equal(db.users.has(sentinel.id), true);
  });
});
