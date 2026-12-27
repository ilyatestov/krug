import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { cacheDelete } from './cache.ts';
import { getActiveEncryptionKeyId, getFileEncryptionKeyById } from './cryptoKeys.ts';
import { allocateFileIdAsync, areAuthoritativePostgresReadsEnabled, deleteExpiredFilesFromDb, deleteFileAsync, deleteFileIfUnreferencedFromDb, isDbPersistenceActive, persistFileRotationAsync, persistFileWithQuotaAsync, processFileStorageGcBatchAsync, enqueueFileStorageGcAsync } from './db/repository.ts';
import { getCustomDbBackendForTests } from './db/repoTypes.ts';
import { logAction } from './logging.ts';
import {
  createEncryptedObjectWriteStream,
  deleteEncryptedObject,
  getEncryptedObject,
  getStorageDriver,
  putEncryptedObject,
  resolveStorageObjectPath,
} from './storage.ts';
import {
  db,
  getChatFileIds,
  getUserFileIds,
  indexFileRecord,
  isAvatarFileReferenced,
  nowIso,
  unindexFileRecord,
  type FileRecord,
} from './store.ts';
import { dispatchWebhook } from './webhooks.ts';
import {
  ALLOWED_EXTENSIONS,
  assertAvatarExtensionAndSize,
  COMPRESSIBLE_EXTENSIONS,
  FileQuotaError,
  MAX_FILE_SIZE,
  readHeaderSlice,
  resolveQuotaBytes,
  resolveSafeMimeType,
  safeFilename,
  scanFile,
  validateFileMagicBytes,
} from './fileValidation.ts';

let retentionTimer: NodeJS.Timeout | null = null;
let lastRetentionSweepAt = 0;
let maintenancePassInFlight = false;
const fileStorageGcRuntimeStats = {
  deleted_total: 0,
  active_total: 0,
  retried_total: 0,
  scheduler_errors_total: 0,
};

export function getFileStorageGcRuntimeStats() {
  return { ...fileStorageGcRuntimeStats };
}

async function runFileMaintenancePass(): Promise<void> {
  if (maintenancePassInFlight) return;
  maintenancePassInFlight = true;
  try {
    const [retention, gc] = await Promise.allSettled([
      pruneExpiredFilesAsync(),
      processFileStorageGcBatchAsync(deleteEncryptedObject, 20),
    ]);
    if (retention.status === 'rejected') {
      fileStorageGcRuntimeStats.scheduler_errors_total += 1;
      console.error('[file-maintenance] retention sweep failed', {
        error_name: retention.reason instanceof Error ? retention.reason.name : 'UnknownError',
      });
    }
    if (gc.status === 'rejected') {
      fileStorageGcRuntimeStats.scheduler_errors_total += 1;
      console.error('[file-maintenance] storage GC batch failed', {
        error_name: gc.reason instanceof Error ? gc.reason.name : 'UnknownError',
      });
    } else {
      fileStorageGcRuntimeStats.deleted_total += gc.value.deleted;
      fileStorageGcRuntimeStats.active_total += gc.value.active;
      fileStorageGcRuntimeStats.retried_total += gc.value.retried;
      if (gc.value.retried > 0) {
        console.warn('[file-maintenance] storage GC objects scheduled for retry', {
          retried: gc.value.retried,
          deleted: gc.value.deleted,
          active: gc.value.active,
        });
      }
    }
  } finally {
    maintenancePassInFlight = false;
  }
}

export function getMaxUserStorageBytes(): number {
  return resolveQuotaBytes('KRUG_MAX_USER_STORAGE_BYTES', 100 * 1024 * 1024);
}

export function getMaxChatStorageBytes(): number {
  return resolveQuotaBytes('KRUG_MAX_CHAT_STORAGE_BYTES', 250 * 1024 * 1024);
}

export function getUserStorageUsageBytes(userId: number): number {
  let total = 0;
  const now = Date.now();
  for (const fid of getUserFileIds(userId)) {
    const f = db.files.get(fid);
    if (f && (f.expires_at === null || f.expires_at > now)) {
      total += f.size;
    }
  }
  return total;
}

export function getChatStorageUsageBytes(chatId: number): number {
  let total = 0;
  const now = Date.now();
  for (const fid of getChatFileIds(chatId)) {
    const f = db.files.get(fid);
    if (f && (f.expires_at === null || f.expires_at > now)) {
      total += f.size;
    }
  }
  return total;
}

export function encryptBuffer(plain: Buffer, keyId?: string): { encrypted: Buffer; iv: Buffer; authTag: Buffer; keyId: string } {
  const activeKeyId = (keyId || getActiveEncryptionKeyId()).trim() || 'v1';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getFileEncryptionKeyById(activeKeyId), iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { encrypted, iv, authTag: cipher.getAuthTag(), keyId: activeKeyId };
}

export function decryptBuffer(encrypted: Buffer, iv: Buffer, authTag: Buffer, keyId?: string): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', getFileEncryptionKeyById(keyId || 'v1'), iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

function precheckUploadConstraints(userId: number, originalName: string, size: number, chatId: number | null) {
  const safeName = safeFilename(originalName);
  const ext = path.extname(safeName).toLowerCase();
  if (!ext || !ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`Тип файла ${ext || '(без расширения)'} не разрешен`);
  }
  if (size <= 0) {
    throw new Error('Пустой файл не допускается');
  }
  if (size > MAX_FILE_SIZE) {
    throw new FileQuotaError('Файл превышает максимально допустимый размер');
  }

  // PostgreSQL mode performs quota validation atomically with the file insert.
  // Keep the process-local precheck only for standalone and legacy custom test backends.
  if (!isDbPersistenceActive() || getCustomDbBackendForTests()) {
    pruneExpiredFiles();
    const userQuota = getMaxUserStorageBytes();
    if (userQuota > 0 && getUserStorageUsageBytes(userId) + size > userQuota) {
      logAction(userId, 'user_storage_quota_exceeded', `quota=${userQuota} incoming=${size}`);
      throw new FileQuotaError('Превышена квота хранилища пользователя');
    }
    if (chatId !== null) {
      const chatQuota = getMaxChatStorageBytes();
      if (chatQuota > 0 && getChatStorageUsageBytes(chatId) + size > chatQuota) {
        logAction(userId, 'chat_storage_quota_exceeded', `chat_id=${chatId} quota=${chatQuota} incoming=${size}`);
        throw new FileQuotaError('Превышена квота хранилища чата');
      }
    }
  }
  return { safeName, ext };
}

async function finalizeFileRecord(
  id: number,
  userId: number,
  chatId: number | null,
  safeName: string,
  mimeType: string,
  size: number,
  storedSize: number,
  compressed: boolean,
  keyId: string,
  iv: Buffer,
  authTag: Buffer,
  checksum: string,
  encryptedBuffer: Buffer | null,
  storageKey: string | null,
  ttlSeconds: number | null
) {
  const driver = getStorageDriver();
  const ext = path.extname(safeName).toLowerCase();
  const safeMime = resolveSafeMimeType(ext, mimeType);
  const record: FileRecord = {
    id,
    uploader_id: userId,
    chat_id: chatId,
    filename: safeName,
    mime_type: safeMime,
    size,
    stored_size: storedSize,
    compressed,
    encrypted: true,
    key_id: keyId,
    iv,
    auth_tag: authTag,
    checksum,
    scan_status: 'clean',
    data: driver === 'memory' && encryptedBuffer ? encryptedBuffer : Buffer.alloc(0),
    storage_key: driver === 'memory' ? null : storageKey,
    created_at: nowIso(),
    expires_at: ttlSeconds !== null ? Date.now() + ttlSeconds * 1000 : null,
  };
  let quotaResult: Awaited<ReturnType<typeof persistFileWithQuotaAsync>>;
  try {
    quotaResult = await persistFileWithQuotaAsync(
      record,
      userId,
      driver === 'memory' ? null : storageKey,
      getMaxUserStorageBytes(),
      getMaxChatStorageBytes()
    );
  } catch (err) {
    // The transaction may have committed even if its acknowledgement was lost.
    // Queue delayed cleanup, but never delete directly: the GC worker checks
    // PostgreSQL for an active reference before removing the object.
    if (driver !== 'memory' && storageKey) {
      await enqueueFileStorageGcAsync(storageKey).catch((cleanupError) => {
        console.error('Failed to enqueue upload object after persistence error:', cleanupError);
      });
    }
    throw err;
  }

  if (quotaResult !== 'inserted') {
    if (driver !== 'memory' && storageKey) {
      try {
        await deleteEncryptedObject(storageKey);
      } catch (deleteError) {
        // The quota transaction definitively rejected the row. Preserve the
        // existing fast cleanup path, with durable GC as its retry fallback.
        await enqueueFileStorageGcAsync(storageKey).catch((queueError) => {
          console.error('Failed to enqueue quota-rejected upload object for GC:', {
            deleteError,
            queueError,
          });
        });
      }
    }
    if (quotaResult === 'user_quota') {
      logAction(userId, 'user_storage_quota_exceeded', `quota=${getMaxUserStorageBytes()} incoming=${size}`);
      throw new FileQuotaError('Превышена квота хранилища пользователя');
    }
    logAction(userId, 'chat_storage_quota_exceeded', `chat_id=${chatId} quota=${getMaxChatStorageBytes()} incoming=${size}`);
    throw new FileQuotaError('Превышена квота хранилища чата');
  }
  db.files.set(id, record);
  indexFileRecord(record);
  schedulePersistenceFlush(true);
  const info = {
    id: record.id,
    filename: record.filename,
    mime_type: record.mime_type,
    size: record.size,
    stored_size: record.stored_size,
    compressed: record.compressed,
    encrypted: record.encrypted,
    key_id: record.key_id,
    checksum: record.checksum,
    chat_id: record.chat_id,
    storage_driver: driver,
  };
  dispatchWebhook('file_uploaded', info);
  return info;
}

export async function storeUploadedBuffer(
  userId: number,
  originalName: string,
  mimeType: string,
  data: Buffer,
  chatId: number | null,
  ttlSeconds: number | null = null
) {
  const { safeName, ext } = precheckUploadConstraints(userId, originalName, data.length, chatId);
  validateFileMagicBytes(ext, data);
  if (scanFile(data) === 'infected') {
    logAction(userId, 'infected_file_blocked', safeName);
    throw new Error('Файл заблокирован проверкой');
  }

  const checksum = crypto.createHash('sha256').update(data).digest('hex');
  const shouldCompress = COMPRESSIBLE_EXTENSIONS.has(ext) && data.length > 64;
  const payloadToEncrypt = shouldCompress ? zlib.gzipSync(data) : data;
  const { encrypted, iv, authTag, keyId } = encryptBuffer(payloadToEncrypt);

  const id = await allocateFileIdAsync();
  const storageKey = `file_${id}_${checksum.slice(0, 12)}.enc`;
  const driver = getStorageDriver();
  if (driver !== 'memory') {
    await putEncryptedObject(storageKey, encrypted);
  }

  return finalizeFileRecord(
    id,
    userId,
    chatId,
    safeName,
    mimeType,
    data.length,
    encrypted.length,
    shouldCompress,
    keyId,
    iv,
    authTag,
    checksum,
    encrypted,
    storageKey,
    ttlSeconds
  );
}

export async function storeUploadedFilePath(
  userId: number,
  originalName: string,
  mimeType: string,
  tempPath: string,
  fileSize: number,
  chatId: number | null,
  ttlSeconds: number | null = null
) {
  const { safeName, ext } = precheckUploadConstraints(userId, originalName, fileSize, chatId);
  const header = readHeaderSlice(tempPath, 4096);
  validateFileMagicBytes(ext, header);
  if (scanFile(header) === 'infected') {
    logAction(userId, 'infected_file_blocked', safeName);
    throw new Error('Файл заблокирован проверкой');
  }

  const driver = getStorageDriver();
  const shouldCompress = COMPRESSIBLE_EXTENSIONS.has(ext) && fileSize > 64;
  const id = await allocateFileIdAsync();
  const keyId = getActiveEncryptionKeyId();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getFileEncryptionKeyById(keyId), iv);
  const sha = crypto.createHash('sha256');
  let storedSize = 0;

  const hashPass = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      sha.update(chunk);
      cb(null, chunk);
    },
  });

  if (driver === 'fs') {
    const tempStorageKey = `tmp_enc_${id}_${crypto.randomBytes(6).toString('hex')}.enc`;
    const countPass = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        storedSize += chunk.length;
        cb(null, chunk);
      },
    });
    const outStream = createEncryptedObjectWriteStream(tempStorageKey);
    if (shouldCompress) {
      await pipeline(fs.createReadStream(tempPath), hashPass, zlib.createGzip(), cipher, countPass, outStream);
    } else {
      await pipeline(fs.createReadStream(tempPath), hashPass, cipher, countPass, outStream);
    }
    const checksum = sha.digest('hex');
    const authTag = cipher.getAuthTag();
    const finalStorageKey = `file_${id}_${checksum.slice(0, 12)}.enc`;

    // Atomic disk rename avoids buffering the encrypted payload into memory
    fs.renameSync(resolveStorageObjectPath(tempStorageKey), resolveStorageObjectPath(finalStorageKey));

    return finalizeFileRecord(
      id,
      userId,
      chatId,
      safeName,
      mimeType,
      fileSize,
      storedSize,
      shouldCompress,
      keyId,
      iv,
      authTag,
      checksum,
      null,
      finalStorageKey,
      ttlSeconds
    );
  }

  const encryptedChunks: Buffer[] = [];
  const collectStream = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      storedSize += chunk.length;
      encryptedChunks.push(chunk);
      cb();
    },
  });
  if (shouldCompress) {
    await pipeline(fs.createReadStream(tempPath), hashPass, zlib.createGzip(), cipher, collectStream);
  } else {
    await pipeline(fs.createReadStream(tempPath), hashPass, cipher, collectStream);
  }

  const checksum = sha.digest('hex');
  const authTag = cipher.getAuthTag();
  const encrypted = Buffer.concat(encryptedChunks);
  const storageKey = `file_${id}_${checksum.slice(0, 12)}.enc`;
  if (driver !== 'memory') {
    await putEncryptedObject(storageKey, encrypted);
  }

  return finalizeFileRecord(
    id,
    userId,
    chatId,
    safeName,
    mimeType,
    fileSize,
    encrypted.length,
    shouldCompress,
    keyId,
    iv,
    authTag,
    checksum,
    encrypted,
    storageKey,
    ttlSeconds
  );
}

export async function storeAvatarImageBuffer(
  userId: number,
  originalName: string,
  mimeType: string,
  data: Buffer,
  chatId: number | null = null
) {
  assertAvatarExtensionAndSize(originalName, data.length);
  const info = await storeUploadedBuffer(userId, originalName, mimeType || 'image/png', data, chatId, null);
  return { ...info, avatar_path: `/files/${info.id}?preview=1` };
}

export async function storeAvatarImageFile(
  userId: number,
  originalName: string,
  mimeType: string,
  tempPath: string,
  fileSize: number,
  chatId: number | null = null
) {
  assertAvatarExtensionAndSize(originalName, fileSize);
  const info = await storeUploadedFilePath(userId, originalName, mimeType || 'image/png', tempPath, fileSize, chatId, null);
  return { ...info, avatar_path: `/files/${info.id}?preview=1` };
}

export async function handleAvatarUploadFromRequest(
  req: AuthenticatedRequest,
  userId: number,
  chatId: number | null = null
): Promise<{ avatar_path: string; id: number } | null> {
  if (req.file) {
    return storeAvatarImageFile(
      userId,
      req.file.originalname,
      req.file.mimetype,
      req.file.path,
      req.file.size,
      chatId
    );
  }
  if (req.body?.filename && req.body?.content_base64) {
    const buf = Buffer.from(String(req.body.content_base64), 'base64');
    return storeAvatarImageBuffer(
      userId,
      String(req.body.filename),
      String(req.body.mime_type || 'image/png'),
      buf,
      chatId
    );
  }
  return null;
}

export function removeFileRecord(
  oldId: number,
  oldFile: FileRecord,
  skipDbDelete = false,
  deletedStorageRef?: { storageKey: string | null; checksum: string }
): void {
  db.files.delete(oldId);
  unindexFileRecord(oldFile);
  const storageKey = deletedStorageRef
    ? (deletedStorageRef.storageKey || `file_${oldId}_${deletedStorageRef.checksum.slice(0, 12)}.enc`)
    : (oldFile.storage_key || `file_${oldId}_${oldFile.checksum.slice(0, 12)}.enc`);
  if (skipDbDelete) {
    // The caller has already durably deleted the metadata row.
    void deleteEncryptedObject(storageKey).catch(() => {});
  } else {
    // Delete the object referenced by the row actually removed. A concurrent
    // key rotation may have changed storage_key since this replica cached it.
    // If the DB outcome is ambiguous or fails, retain the object rather than
    // leaving a live row pointing at missing ciphertext.
    void deleteFileAsync(oldId).then((deletedRef) => {
      const currentStorageKey = deletedRef
        ? (deletedRef.storageKey || `file_${oldId}_${deletedRef.checksum.slice(0, 12)}.enc`)
        : storageKey;
      return deleteEncryptedObject(currentStorageKey);
    }).catch(() => {});
  }
  cacheDelete(`filedata:${oldId}`);
}

export async function deleteFileRecordByAvatarPathAsync(avatarPath: string | null | undefined): Promise<boolean> {
  if (!avatarPath) return false;
  const match = /^\/files\/(\d+)(?:\?.*)?$/.exec(String(avatarPath));
  const fileId = Number(match?.[1]);
  if (!Number.isInteger(fileId) || fileId <= 0) return false;

  if (areAuthoritativePostgresReadsEnabled()) {
    // PostgreSQL owns the reference decision and metadata deletion. Never
    // consult local avatar indexes as a fallback if this transaction fails.
    const deletedRef = await deleteFileIfUnreferencedFromDb(fileId);
    if (!deletedRef) return false;
    const localFile = db.files.get(fileId);
    if (localFile) {
      removeFileRecord(fileId, localFile, true, deletedRef);
    } else {
      db.files.delete(fileId);
      cacheDelete(`filedata:${fileId}`);
    }
    return true;
  }

  deleteFileRecordByAvatarPath(avatarPath);
  return true;
}

export function deleteFileRecordByAvatarPath(avatarPath: string | null | undefined): void {
  if (!avatarPath) return;
  const match = /^\/files\/(\d+)/.exec(String(avatarPath));
  if (!match) return;
  const oldId = Number(match[1]);
  if (!Number.isInteger(oldId) || oldId <= 0) return;

  if (isAvatarFileReferenced(oldId)) return;

  const oldFile = db.files.get(oldId);
  if (!oldFile) return;
  removeFileRecord(oldId, oldFile);
}

export async function rotateFileEncryptionKeys(targetKeyId = getActiveEncryptionKeyId()): Promise<{
  rotated: number;
  skipped: number;
  target_key_id: string;
}> {
  const nextKeyId = targetKeyId.trim() || 'v1';
  getFileEncryptionKeyById(nextKeyId);
  let rotated = 0;
  let skipped = 0;

  for (const [id, file] of db.files.entries()) {
    // Capture the exact source version before any await. A concurrent local
    // rotation may update the shared FileRecord while this operation is reading
    // the object or preparing the replacement ciphertext.
    const source: FileRecord = {
      ...file,
      iv: Buffer.from(file.iv),
      auth_tag: Buffer.from(file.auth_tag),
      data: Buffer.from(file.data),
      storage_key: file.storage_key ?? null,
    };
    const currentKeyId = source.key_id || 'v1';
    if (currentKeyId === nextKeyId) {
      skipped += 1;
      continue;
    }

    const legacyStorageKey = `file_${id}_${source.checksum.slice(0, 12)}.enc`;
    const currentStorageKey = source.storage_key || legacyStorageKey;
    const driver = getStorageDriver();
    let encryptedData = source.data;
    if ((!encryptedData || encryptedData.length === 0) && driver !== 'memory') {
      encryptedData = (await getEncryptedObject(currentStorageKey)) || Buffer.alloc(0);
      if (encryptedData.length === 0 && currentStorageKey !== legacyStorageKey) {
        encryptedData = (await getEncryptedObject(legacyStorageKey)) || Buffer.alloc(0);
      }
    }
    if (!encryptedData || encryptedData.length === 0) {
      skipped += 1;
      continue;
    }

    const innerPlain = decryptBuffer(encryptedData, source.iv, source.auth_tag, currentKeyId);
    const reEncrypted = encryptBuffer(innerPlain, nextKeyId);
    const nextStorageKey = driver === 'memory'
      ? null
      : `file_${id}_${source.checksum.slice(0, 12)}_${crypto.randomUUID()}.enc`;
    const candidate: FileRecord = {
      ...source,
      iv: reEncrypted.iv,
      auth_tag: reEncrypted.authTag,
      key_id: reEncrypted.keyId,
      stored_size: reEncrypted.encrypted.length,
      storage_key: nextStorageKey,
      data: driver === 'memory' ? reEncrypted.encrypted : Buffer.alloc(0),
    };

    // Write a new immutable object first. The database compare-and-swap below
    // is the only operation allowed to make it active.
    if (driver !== 'memory' && nextStorageKey) {
      await putEncryptedObject(nextStorageKey, reEncrypted.encrypted);
    }
    const committed = await persistFileRotationAsync(
      candidate,
      {
        storageKey: source.storage_key ?? null,
        keyId: currentKeyId,
        ivB64: source.iv.toString('base64'),
        authTagB64: source.auth_tag.toString('base64'),
        checksum: source.checksum,
      },
      nextStorageKey
    );
    if (!committed) {
      // A different rotation won the compare-and-swap. This candidate was
      // never active, so its unique object can be discarded safely.
      if (nextStorageKey) {
        // Persist a delayed cleanup before the best-effort delete. If object
        // storage is temporarily unavailable, the GC worker will retry later.
        await enqueueFileStorageGcAsync(nextStorageKey).catch((error) => {
          console.error('Failed to enqueue losing file rotation candidate for GC:', error);
        });
        await deleteEncryptedObject(nextStorageKey).catch(() => {});
      }
      skipped += 1;
      continue;
    }

    Object.assign(file, candidate);
    cacheDelete(`filedata:${id}`);
    rotated += 1;
  }

  if (rotated > 0) schedulePersistenceFlush(true);
  return { rotated, skipped, target_key_id: nextKeyId };
}

export function pruneExpiredFiles(): number {
  const now = Date.now();
  lastRetentionSweepAt = now;
  let removed = 0;
  for (const [id, file] of db.files.entries()) {
    if (file.expires_at !== null && file.expires_at <= now) {
      removeFileRecord(id, file);
      removed += 1;
    }
  }
  if (removed > 0) {
    schedulePersistenceFlush();
  }
  return removed;
}

export function pruneExpiredFilesIfDue(cooldownMs = 15_000): number {
  if (Date.now() - lastRetentionSweepAt < cooldownMs) {
    return 0;
  }
  return pruneExpiredFiles();
}

export async function pruneExpiredFilesAsync(): Promise<number> {
  const expiredFromDb = await deleteExpiredFilesFromDb(new Date());
  if (expiredFromDb !== null) {
    lastRetentionSweepAt = Date.now();
    for (const file of expiredFromDb) {
      // The metadata rows were already deleted atomically by PostgreSQL.
      // Remove only local indexes/cache and the corresponding storage object.
      removeFileRecord(file.id, file, true);
    }
    return expiredFromDb.length;
  }
  return pruneExpiredFiles();
}

export async function pruneExpiredFilesIfDueAsync(cooldownMs = 15_000): Promise<number> {
  if (Date.now() - lastRetentionSweepAt < cooldownMs) {
    return 0;
  }
  return pruneExpiredFilesAsync();
}

export function startFileRetentionScheduler(intervalMs?: number): NodeJS.Timeout {
  if (retentionTimer) return retentionTimer;
  const envMs = Number(process.env['KRUG_FILE_RETENTION_INTERVAL_MS']);
  const resolvedMs =
    intervalMs !== undefined && intervalMs >= 50
      ? intervalMs
      : Number.isFinite(envMs) && envMs >= 1000
        ? envMs
        : 5 * 60 * 1000;
  retentionTimer = setInterval(() => {
    // Retention and delayed object GC are independent durable jobs. Both are
    // safe to run on every replica; PostgreSQL coordinates the GC workers.
    void runFileMaintenancePass();
  }, resolvedMs);
  retentionTimer.unref();
  return retentionTimer;
}

export function stopFileRetentionScheduler(): void {
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
}
