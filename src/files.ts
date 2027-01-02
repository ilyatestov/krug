import crypto from 'node:crypto';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { Router, type Response } from 'express';
import { getClientIp, requireAdmin, requireUser, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { cacheGet, cacheSet } from './cache.ts';
import {
  getActiveEncryptionKeyId,
  getEncryptionKeyPath,
  getFileEncryptionKey,
  getFileEncryptionKeyById,
  validateProductionEncryptionConfig,
} from './cryptoKeys.ts';
import {
  DatabasePersistenceError,
  authorizeFileDownloadFromDb,
  deleteFileAsync,
  deleteFileWithAccessAsync,
  fetchFileFromDb,
  getFileStorageUsageFromDb,
  getChatFileStorageUsageWithAccessFromDb,
  listFilesFromDb,
  listChatFilesWithAccessFromDb,
  hasActiveUserAvatarFileFromDb,
  isChatMemberOrAdminFromDb,
  isSystemAdminFromDb,
  listChatIdsReferencingFileFromDb,
  listChatIdsWithAvatarFileFromDb,
} from './db/repository.ts';
import { logAction } from './logging.ts';
import {
  getEncryptedObject,
  getEncryptedObjectReadStream,
  getStorageDriver,
} from './storage.ts';
import {
  db,
  getChatAvatarOwnerIds,
  getChatFileIds,
  getChatMessages,
  getFileReferencingChatIds,
  getUserFileIds,
  hasActiveUserAvatarFile,
  isChatMember,
  type FileRecord,
} from './store.ts';
import { dispatchWebhook } from './webhooks.ts';
import {
  buildSafeContentDisposition,
  cleanupTempFile,
  FileQuotaError,
  INLINE_PREVIEW_SAFE,
  MAX_AVATAR_SIZE,
  parseOptionalQueryNumber,
  resolveSafeMimeType,
  scanFile,
  uploadAvatarMiddleware,
  uploadMiddleware,
  validateFileMagicBytes,
  wrapMulter,
} from './fileValidation.ts';
import {
  decryptBuffer,
  deleteFileRecordByAvatarPath,
  deleteFileRecordByAvatarPathAsync,
  getChatStorageUsageBytes,
  getFileStorageGcRuntimeStats,
  getMaxChatStorageBytes,
  getMaxUserStorageBytes,
  getUserStorageUsageBytes,
  handleAvatarUploadFromRequest,
  pruneExpiredFiles,
  pruneExpiredFilesAsync,
  pruneExpiredFilesIfDue,
  pruneExpiredFilesIfDueAsync,
  removeFileRecord,
  rotateFileEncryptionKeys,
  startFileRetentionScheduler,
  stopFileRetentionScheduler,
  storeAvatarImageBuffer,
  storeAvatarImageFile,
  storeUploadedBuffer,
  storeUploadedFilePath,
} from './fileService.ts';

export const filesRouter = Router();

export {
  validateProductionEncryptionConfig,
  getEncryptionKeyPath,
  getActiveEncryptionKeyId,
  getFileEncryptionKeyById,
  getFileEncryptionKey,
  FileQuotaError,
  MAX_AVATAR_SIZE,
  resolveSafeMimeType,
  buildSafeContentDisposition,
  uploadAvatarMiddleware,
  cleanupTempFile,
  scanFile,
  validateFileMagicBytes,
  getMaxUserStorageBytes,
  getMaxChatStorageBytes,
  getUserStorageUsageBytes,
  getChatStorageUsageBytes,
  getFileStorageGcRuntimeStats,
  storeAvatarImageBuffer,
  storeAvatarImageFile,
  handleAvatarUploadFromRequest,
  deleteFileRecordByAvatarPath,
  deleteFileRecordByAvatarPathAsync,
  rotateFileEncryptionKeys,
  pruneExpiredFiles,
  pruneExpiredFilesAsync,
  pruneExpiredFilesIfDue,
  pruneExpiredFilesIfDueAsync,
  startFileRetentionScheduler,
  stopFileRetentionScheduler,
};

function isChatMemberOrAdmin(chatId: number, userId: number): boolean {
  if (db.users.get(userId)?.role === 'admin') return true;
  return isChatMember(chatId, userId);
}

async function isChatMemberOrAdminAsync(chatId: number, userId: number): Promise<boolean> {
  const databaseResult = await isChatMemberOrAdminFromDb(chatId, userId);
  return databaseResult ?? isChatMemberOrAdmin(chatId, userId);
}

async function isSystemAdminAsync(userId: number): Promise<boolean> {
  const databaseResult = await isSystemAdminFromDb(userId);
  return databaseResult ?? db.users.get(userId)?.role === 'admin';
}

filesRouter.post('/upload', requireUser, wrapMulter(uploadMiddleware.single('upload')), async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  let chatId: number | null = null;
  let ttl: number | null = null;
  try {
    chatId = parseOptionalQueryNumber(req.query.chat_id ?? req.body?.chat_id, 'chat_id', true);
    ttl = parseOptionalQueryNumber(req.query.ttl_seconds ?? req.body?.ttl_seconds, 'ttl_seconds', false);
  } catch (err) {
    cleanupTempFile(req.file?.path);
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Некорректные параметры загрузки' });
    return;
  }
  try {
    if (chatId !== null && !(await isChatMemberOrAdminAsync(chatId, userId))) {
      cleanupTempFile(req.file?.path);
      res.status(403).json({ detail: 'Доступ запрещен' });
      return;
    }
    if (req.file) {
      const info = await storeUploadedFilePath(
        userId,
        req.file.originalname,
        req.file.mimetype,
        req.file.path,
        req.file.size,
        chatId,
        ttl
      );
      logAction(userId, 'file_uploaded', `file_id=${info.id} name=${info.filename}`, getClientIp(req));
      res.json(info);
      return;
    }
    if (req.body?.filename && req.body?.content_base64) {
      const buf = Buffer.from(String(req.body.content_base64), 'base64');
      const info = await storeUploadedBuffer(userId, String(req.body.filename), String(req.body.mime_type || 'application/octet-stream'), buf, chatId, ttl);
      logAction(userId, 'file_uploaded', `file_id=${info.id} name=${info.filename}`, getClientIp(req));
      res.json(info);
      return;
    }
    res.status(400).json({ detail: 'Файл не передан' });
  } catch (err) {
    const status =
      err instanceof DatabasePersistenceError || err instanceof FileQuotaError ? err.statusCode : 400;
    res.status(status).json({ detail: err instanceof Error ? err.message : 'Ошибка загрузки файла' });
  } finally {
    cleanupTempFile(req.file?.path);
  }
});

filesRouter.post('/upload/multiple', requireUser, wrapMulter(uploadMiddleware.array('uploads', 10)), async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const uploaded = Array.isArray(req.files) ? req.files : [];
  let chatId: number | null = null;
  let ttl: number | null = null;
  try {
    chatId = parseOptionalQueryNumber(req.query.chat_id ?? req.body?.chat_id, 'chat_id', true);
    ttl = parseOptionalQueryNumber(req.query.ttl_seconds ?? req.body?.ttl_seconds, 'ttl_seconds', false);
  } catch (err) {
    for (const f of uploaded) cleanupTempFile(f.path);
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Некорректные параметры загрузки' });
    return;
  }
  try {
    if (chatId !== null && !(await isChatMemberOrAdminAsync(chatId, userId))) {
      for (const f of uploaded) cleanupTempFile(f.path);
      res.status(403).json({ detail: 'Доступ запрещен' });
      return;
    }
    const results = [];
    for (const f of uploaded) {
      results.push(await storeUploadedFilePath(userId, f.originalname, f.mimetype, f.path, f.size, chatId, ttl));
    }
    logAction(userId, 'files_uploaded_multiple', `count=${results.length}`, getClientIp(req));
    res.json({ files: results });
  } catch (err) {
    const status =
      err instanceof DatabasePersistenceError || err instanceof FileQuotaError ? err.statusCode : 400;
    res.status(status).json({ detail: err instanceof Error ? err.message : 'Ошибка массовой загрузки' });
  } finally {
    for (const f of uploaded) cleanupTempFile(f.path);
  }
});

filesRouter.post('/cleanup', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const removed = await pruneExpiredFilesAsync();
    logAction(req.userId!, 'files_cleanup', `removed=${removed}`, getClientIp(req));
    res.json({ removed });
  } catch (error) {
    res.status(error instanceof DatabasePersistenceError ? error.statusCode : 503)
      .json({ detail: 'Не удалось очистить истекшие файлы' });
  }
});

filesRouter.post('/rotate-keys', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const targetKeyId = req.body?.target_key_id ? String(req.body.target_key_id) : getActiveEncryptionKeyId();
    const result = await rotateFileEncryptionKeys(targetKeyId);
    logAction(req.userId!, 'files_keys_rotated', `key_id=${result.target_key_id} rotated=${result.rotated}`, getClientIp(req));
    res.json(result);
  } catch (err) {
    const status = err instanceof DatabasePersistenceError ? err.statusCode : 400;
    res.status(status).json({ detail: err instanceof Error ? err.message : 'Ошибка ротации ключей' });
  }
});

filesRouter.get('/quota', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  // Retention cleanup is handled by the maintenance scheduler or explicit admin action.
  // Read endpoints must not launch a global DELETE that can contend with ACL transactions.
  const userId = req.userId!;
  let chatId: number | null = null;
  try {
    chatId = parseOptionalQueryNumber(req.query.chat_id, 'chat_id', true);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Некорректный chat_id' });
    return;
  }
  let databaseChatUsage: number | null = null;
  try {
    if (chatId !== null) {
      databaseChatUsage = await getChatFileStorageUsageWithAccessFromDb(chatId, userId);
      // Preserve the in-memory/custom-backend path; PostgreSQL performs the
      // membership check and aggregate read under one transaction.
      if (databaseChatUsage === null && !(await isChatMemberOrAdminAsync(chatId, userId))) {
        res.status(403).json({ detail: 'Доступ запрещен' });
        return;
      }
    }
  } catch (error) {
    res.status(error instanceof DatabasePersistenceError ? error.statusCode : 503)
      .json({ detail: 'Не удалось проверить права доступа к файлу' });
    return;
  }
  try {
    const databaseUserUsage = await getFileStorageUsageFromDb({ userId });
    res.json({
      user_used_bytes: databaseUserUsage ?? getUserStorageUsageBytes(userId),
      user_quota_bytes: getMaxUserStorageBytes(),
      chat_id: chatId,
      chat_used_bytes: chatId !== null
        ? (databaseChatUsage ?? getChatStorageUsageBytes(chatId))
        : null,
      chat_quota_bytes: chatId !== null ? getMaxChatStorageBytes() : null,
    });
  } catch (error) {
    res.status(error instanceof DatabasePersistenceError ? error.statusCode : 503)
      .json({ detail: 'Не удалось рассчитать использование хранилища' });
  }
});

filesRouter.get('/', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  // Retention cleanup belongs to the maintenance scheduler or explicit admin
  // action. A user-facing read must not start a global DELETE that can contend
  // with transactional file authorization and unrelated file operations.
  const now = Date.now();
  const userId = req.userId!;
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
  let chatId: number | null = null;
  try {
    chatId = parseOptionalQueryNumber(req.query.chat_id, 'chat_id', true);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Некорректный chat_id' });
    return;
  }

  let matchedFiles: FileRecord[];
  try {
    const databaseFiles = chatId !== null
      ? await listChatFilesWithAccessFromDb(chatId, userId, limit)
      : await listFilesFromDb({ userId, limit });
    // The PostgreSQL helper authorizes and reads under one transaction. Keep
    // the legacy/custom backend preflight only when no authoritative DB exists.
    if (chatId !== null && databaseFiles === null && !(await isChatMemberOrAdminAsync(chatId, userId))) {
      res.status(403).json({ detail: 'Доступ запрещен' });
      return;
    }
    if (databaseFiles !== null) {
      matchedFiles = databaseFiles;
    } else {
      const candidateIds = chatId !== null ? getChatFileIds(chatId) : getUserFileIds(userId);
      matchedFiles = [];
      for (const fid of candidateIds) {
        const f = db.files.get(fid);
        if (f && (f.expires_at === null || f.expires_at > now)) matchedFiles.push(f);
      }
    }
  } catch (error) {
    res.status(error instanceof DatabasePersistenceError ? error.statusCode : 503)
      .json({ detail: 'Не удалось получить список файлов' });
    return;
  }
  const items = matchedFiles
    .sort((a, b) => b.id - a.id)
    .slice(0, limit)
    .map((f) => ({
      id: f.id,
      filename: f.filename,
      mime_type: f.mime_type,
      size: f.size,
      stored_size: f.stored_size,
      compressed: f.compressed,
      encrypted: f.encrypted,
      created_at: f.created_at,
    }));

  res.json(items);
});

filesRouter.get('/:file_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  // Retention cleanup runs in the background maintenance pass. Do not run a
  // global expired-file DELETE before download authorization: it can contend
  // with unrelated file/reference locks and turn an otherwise valid ACL
  // decision into a 503. Expiry is checked from the transactional file
  // metadata snapshot below.
  const fileId = Number(req.params.file_id);
  const userId = req.userId!;
  let transactionalFile: FileRecord | null | undefined;
  try {
    // In authoritative PostgreSQL mode, this is the first and only metadata
    // read: authorization and the returned file snapshot share one transaction.
    transactionalFile = await authorizeFileDownloadFromDb(fileId, userId);
  } catch (error) {
    if (error instanceof DatabasePersistenceError) {
      res.status(error.statusCode).json({ detail: error.message });
      return;
    }
    res.status(503).json({ detail: 'Не удалось проверить права доступа к файлу' });
    return;
  }

  let file: FileRecord | null;
  if (transactionalFile !== undefined) {
    file = transactionalFile;
  } else {
    // Legacy in-memory/custom test backends do not expose PostgreSQL locks.
    try {
      const databaseFile = await fetchFileFromDb(fileId);
      file = databaseFile === undefined ? (db.files.get(fileId) ?? null) : databaseFile;
    } catch (error) {
      res.status(error instanceof DatabasePersistenceError ? error.statusCode : 503)
        .json({ detail: 'Не удалось получить файл из базы данных' });
      return;
    }
  }
  if (!file) {
    res.status(404).json({ detail: 'Файл не найден' });
    return;
  }

  let allowed = transactionalFile !== undefined;
  if (!allowed) {
    try {
      // PostgreSQL authorization and file metadata are captured under one
      // transaction when available; legacy backends use the checks below.
      let hasChatAssociation = file.chat_id !== null;
      if (await isSystemAdminAsync(userId)) allowed = true;
      if (!allowed && file.chat_id !== null) {
        allowed = await isChatMemberOrAdminAsync(file.chat_id, userId);
      }
      if (!allowed) {
        const databaseChatIds = await listChatIdsReferencingFileFromDb(fileId);
        const referencingChatIds = databaseChatIds ?? Array.from(getFileReferencingChatIds(fileId) ?? []);
        hasChatAssociation ||= referencingChatIds.length > 0;
        for (const cid of referencingChatIds) {
          const hasAccess = databaseChatIds !== null
            ? await isChatMemberOrAdminAsync(cid, userId)
            : isChatMember(cid, userId);
          if (hasAccess && (databaseChatIds !== null ||
              getChatMessages(cid).some((message) => !message.is_deleted && message.file_id === fileId))) {
            allowed = true;
            break;
          }
        }
      }
      if (!allowed) {
        const databaseChatAvatarOwners = await listChatIdsWithAvatarFileFromDb(fileId);
        const chatAvatarOwners = databaseChatAvatarOwners ?? Array.from(getChatAvatarOwnerIds(fileId) ?? []);
        hasChatAssociation ||= chatAvatarOwners.length > 0;
        for (const cid of chatAvatarOwners) {
          if (await isChatMemberOrAdminAsync(cid, userId)) {
            allowed = true;
            break;
          }
        }
      }
      if (!allowed && !hasChatAssociation) {
        const databaseAvatarAccess = await hasActiveUserAvatarFileFromDb(fileId);
        allowed = databaseAvatarAccess ?? hasActiveUserAvatarFile(fileId);
      }
      if (!allowed && !hasChatAssociation && file.uploader_id === userId) {
        allowed = true;
      }
    } catch (error) {
      res.status(error instanceof DatabasePersistenceError ? error.statusCode : 503)
        .json({ detail: 'Не удалось проверить права доступа к файлу' });
      return;
    }
  }

  if (!allowed) {
    res.status(403).json({ detail: 'Доступ запрещен' });
    return;
  }
  // Evaluate expiry against the metadata returned by the transactional
  // authorization snapshot, not the earlier existence lookup.
  if (file.expires_at !== null && file.expires_at <= Date.now()) {
    let deletedStorageRef: { storageKey: string | null; checksum: string } | null = null;
    try {
      deletedStorageRef = await deleteFileAsync(fileId);
    } catch (error) {
      res.status(error instanceof DatabasePersistenceError ? error.statusCode : 503)
        .json({ detail: 'Не удалось удалить истекший файл' });
      return;
    }
    removeFileRecord(fileId, file, true, deletedStorageRef ?? undefined);
    res.status(404).json({ detail: 'Файл не найден' });
    return;
  }

  const etag = `"${file.checksum}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  const ifNoneMatch = String(req.headers['if-none-match'] || '').trim();
  if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}` || ifNoneMatch === file.checksum)) {
    res.status(304).end();
    return;
  }

  const preview = Number(req.query.preview || 0) === 1;
  const ext = path.extname(file.filename).toLowerCase();
  const disposition = preview && INLINE_PREVIEW_SAFE.has(ext) ? 'inline' : 'attachment';
  const safeContentType = resolveSafeMimeType(ext, file.mime_type);
  const safeDispositionHeader = buildSafeContentDisposition(disposition, file.filename);
  const legacyStorageKey = `file_${fileId}_${file.checksum.slice(0, 12)}.enc`;
  const storageKey = file.storage_key || legacyStorageKey;

  const cacheKey = `filedata:${fileId}`;
  let plain = cacheGet<Buffer>(cacheKey);
  if (!plain) {
    if (getStorageDriver() === 'fs' && (!file.data || file.data.length === 0) && file.size > 512 * 1024) {
      const readStream = getEncryptedObjectReadStream(storageKey) ||
        (storageKey !== legacyStorageKey ? getEncryptedObjectReadStream(legacyStorageKey) : null);
      if (!readStream) {
        res.status(404).json({ detail: 'Содержимое файла недоступно' });
        return;
      }
      const decipher = crypto.createDecipheriv('aes-256-gcm', getFileEncryptionKeyById(file.key_id || 'v1'), file.iv);
      decipher.setAuthTag(file.auth_tag);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', safeContentType);
      res.setHeader('Content-Disposition', safeDispositionHeader);
      try {
        if (file.compressed) {
          await pipeline(readStream, decipher, zlib.createGunzip(), res);
        } else {
          await pipeline(readStream, decipher, res);
        }
      } catch {
        if (!res.headersSent) {
          res.status(500).json({ detail: 'Ошибка потокового чтения файла' });
        } else {
          res.end();
        }
      }
      return;
    }

    let encryptedData = file.data;
    if ((!encryptedData || encryptedData.length === 0) && getStorageDriver() !== 'memory') {
      const stored = await getEncryptedObject(storageKey) ||
        (storageKey !== legacyStorageKey ? await getEncryptedObject(legacyStorageKey) : null);
      if (stored) encryptedData = stored;
    }
    if (!encryptedData || encryptedData.length === 0) {
      res.status(404).json({ detail: 'Содержимое файла недоступно' });
      return;
    }
    const decrypted = decryptBuffer(encryptedData, file.iv, file.auth_tag, file.key_id);
    plain = file.compressed ? zlib.gunzipSync(decrypted) : decrypted;
    if (plain.length <= 512 * 1024) {
      cacheSet(cacheKey, plain, 120);
    }
  }

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', safeContentType);
  res.setHeader('Content-Disposition', safeDispositionHeader);
  res.send(plain);
});

filesRouter.delete('/:file_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const fileId = Number(req.params.file_id);
  const userId = req.userId!;
  let file: FileRecord | null;
  try {
    const databaseFile = await fetchFileFromDb(fileId);
    file = databaseFile === undefined ? (db.files.get(fileId) ?? null) : databaseFile;
  } catch (error) {
    res.status(error instanceof DatabasePersistenceError ? error.statusCode : 503)
      .json({ detail: 'Не удалось получить файл из базы данных' });
    return;
  }
  if (!file) {
    res.status(404).json({ detail: 'Файл не найден' });
    return;
  }
  let deletedStorageRef: { storageKey: string | null; checksum: string } | null = null;
  try {
    // PostgreSQL performs the final ACL and association checks under the same
    // transaction as deletion. Legacy memory/custom test backends retain the
    // existing preflight path because they do not expose PostgreSQL row locks.
    const transactionalDelete = await deleteFileWithAccessAsync(fileId, userId);
    if (transactionalDelete !== undefined) {
      deletedStorageRef = transactionalDelete;
    } else {
      const isAdmin = await isSystemAdminAsync(userId);
      if (!isAdmin && file.uploader_id !== userId) {
        res.status(403).json({ detail: 'Доступ запрещен' });
        return;
      }

      const [databaseChatIds, databaseChatAvatarIds] = await Promise.all([
        listChatIdsReferencingFileFromDb(fileId),
        listChatIdsWithAvatarFileFromDb(fileId),
      ]);
      const referencingChatIds = databaseChatIds ?? Array.from(getFileReferencingChatIds(fileId) ?? []);
      const chatAvatarIds = databaseChatAvatarIds ?? Array.from(getChatAvatarOwnerIds(fileId) ?? []);
      if (!isAdmin && chatAvatarIds.length > 0) {
        res.status(403).json({ detail: 'Удаление аватара чата доступно через настройки чата' });
        return;
      }
      const associatedChatIds = new Set<number>([
        ...(file.chat_id !== null ? [file.chat_id] : []),
        ...referencingChatIds,
        ...chatAvatarIds,
      ]);
      if (!isAdmin) {
        for (const associatedChatId of associatedChatIds) {
          if (!(await isChatMemberOrAdminAsync(associatedChatId, userId))) {
            res.status(403).json({ detail: 'Доступ запрещен' });
            return;
          }
        }
      }
      deletedStorageRef = await deleteFileAsync(fileId);
    }
  } catch (error) {
    if (error instanceof DatabasePersistenceError) {
      res.status(error.statusCode).json({ detail: error.message });
      return;
    }
    res.status(503).json({ detail: 'Не удалось проверить права доступа к файлу' });
    return;
  }
  removeFileRecord(fileId, file, true, deletedStorageRef ?? undefined);
  schedulePersistenceFlush(true);
  dispatchWebhook('file_deleted', { id: fileId, filename: file.filename });
  logAction(userId, 'file_deleted', `file_id=${fileId}`, getClientIp(req));
  res.json({ message: 'Файл удален' });
});
