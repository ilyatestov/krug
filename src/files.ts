import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Router, type Response } from 'express';
import multer from 'multer';
import { requireAdmin, requireUser, type AuthenticatedRequest } from './auth.ts';
import { getDataDir, schedulePersistenceFlush } from './backup.ts';
import { cacheDelete, cacheGet, cacheSet } from './cache.ts';
import { deleteFileInDb, syncFile } from './db/repository.ts';
import { logAction } from './logging.ts';
import { deleteEncryptedObject, getEncryptedObject, getStorageDriver, putEncryptedObject } from './storage.ts';
import { db, getChatMessages, getUserChatIds, isChatMember, nowIso } from './store.ts';
import { dispatchWebhook } from './webhooks.ts';

export const filesRouter = Router();

function resolveMaxFileSize(): number {
  const parsed = Number(process.env['KRUG_MAX_FILE_SIZE']);
  if (Number.isFinite(parsed) && parsed >= 1024) {
    return parsed;
  }
  return 20 * 1024 * 1024;
}

const MAX_FILE_SIZE = resolveMaxFileSize();
const keyCacheByPath = new Map<string, Buffer>();

let warnedMissingProdKey = false;

export function validateProductionEncryptionConfig(): void {
  if (process.env['KRUG_FILE_ENCRYPTION_KEY']) {
    return;
  }
  if (process.env['KRUG_REQUIRE_ENCRYPTION_KEY'] === '1') {
    throw new Error('KRUG_FILE_ENCRYPTION_KEY обязателен при KRUG_REQUIRE_ENCRYPTION_KEY=1');
  }
  if (process.env['NODE_ENV'] === 'production' && !warnedMissingProdKey) {
    warnedMissingProdKey = true;
    console.warn(
      '[krug][security] KRUG_FILE_ENCRYPTION_KEY не задан при NODE_ENV=production; используется локальный ключ data/encryption.key'
    );
  }
}

export function getEncryptionKeyPath(): string {
  return path.join(getDataDir(), 'encryption.key');
}

export function getFileEncryptionKey(): Buffer {
  const raw = process.env['KRUG_FILE_ENCRYPTION_KEY'];
  if (raw) {
    return crypto.createHash('sha256').update(raw).digest();
  }
  validateProductionEncryptionConfig();

  const keyPath = getEncryptionKeyPath();
  const cached = keyCacheByPath.get(keyPath);
  if (cached) return cached;

  try {
    if (fs.existsSync(keyPath)) {
      const content = fs.readFileSync(keyPath, 'utf-8').trim();
      if (/^[0-9a-fA-F]{64}$/.test(content)) {
        const buf = Buffer.from(content, 'hex');
        keyCacheByPath.set(keyPath, buf);
        return buf;
      }
      const rawBuf = fs.readFileSync(keyPath);
      if (rawBuf.length === 32) {
        keyCacheByPath.set(keyPath, rawBuf);
        return rawBuf;
      }
    }
  } catch {
    // Fallback to generating a fresh key below
  }

  const generated = crypto.randomBytes(32);
  try {
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, generated.toString('hex'), { encoding: 'utf-8', mode: 0o600 });
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {
      // Windows fallback no-op
    }
  } catch {
    // Non-fatal fallback on read-only filesystem
  }
  keyCacheByPath.set(keyPath, generated);
  return generated;
}

const ALLOWED_EXTENSIONS = new Set([
  '.txt', '.md', '.csv', '.json', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp',
  '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm',
  '.zip', '.gz', '.tar', '.rar', '.7z',
]);

const COMPRESSIBLE_EXTENSIONS = new Set(['.txt', '.md', '.csv', '.json', '.doc', '.pdf']);

const INLINE_PREVIEW_SAFE = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp',
  '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm', '.pdf', '.txt',
]);

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE },
});

function wrapMulter(mw: ReturnType<typeof uploadMiddleware.single> | ReturnType<typeof uploadMiddleware.array>) {
  return (req: AuthenticatedRequest, res: Response, next: (err?: unknown) => void) => {
    mw(req, res, (err: unknown) => {
      if (err) {
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ detail: 'Файл превышает максимально допустимый размер' });
          return;
        }
        res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка загрузки файла' });
        return;
      }
      next();
    });
  };
}

function safeFilename(filename: string): string {
  const base = path.basename(filename || 'file');
  const cleaned = base.replace(/[^A-Za-z0-9_. -]/g, '_').slice(0, 128).trim();
  return cleaned || 'file';
}

export function scanFile(data: Buffer): 'clean' | 'infected' {
  const sig = Buffer.from('EICAR-STANDARD-ANTIVIRUS-TEST-FILE');
  if (data.subarray(0, 4096).includes(sig)) {
    return 'infected';
  }
  return 'clean';
}

export function validateFileMagicBytes(ext: string, data: Buffer): void {
  if (data.length === 0) {
    throw new Error('Пустой файл не допускается');
  }
  const hasElfHeader =
    data.length >= 4 && data[0] === 0x7f && data[1] === 0x45 && data[2] === 0x4c && data[3] === 0x46;
  const hasPeHeader = data.length >= 2 && data[0] === 0x4d && data[1] === 0x5a;
  if (hasElfHeader || hasPeHeader) {
    throw new Error('Исполняемые файлы заблокированы');
  }

  switch (ext) {
    case '.png': {
      const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      if (data.length < 8 || !data.subarray(0, 8).equals(pngSig)) {
        throw new Error('Содержимое файла не соответствует формату PNG');
      }
      break;
    }
    case '.jpg':
    case '.jpeg': {
      if (data.length < 3 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) {
        throw new Error('Содержимое файла не соответствует формату JPEG');
      }
      break;
    }
    case '.gif': {
      const hdr = data.subarray(0, 6).toString('ascii');
      if (hdr !== 'GIF87a' && hdr !== 'GIF89a') {
        throw new Error('Содержимое файла не соответствует формату GIF');
      }
      break;
    }
    case '.webp': {
      if (
        data.length < 12 ||
        data.subarray(0, 4).toString('ascii') !== 'RIFF' ||
        data.subarray(8, 12).toString('ascii') !== 'WEBP'
      ) {
        throw new Error('Содержимое файла не соответствует формату WebP');
      }
      break;
    }
    case '.pdf': {
      if (data.length < 5 || data.subarray(0, 5).toString('ascii') !== '%PDF-') {
        throw new Error('Содержимое файла не соответствует формату PDF');
      }
      break;
    }
    case '.zip': {
      const sig = data.subarray(0, 4);
      const validZip =
        data.length >= 4 &&
        sig[0] === 0x50 &&
        sig[1] === 0x4b &&
        ((sig[2] === 0x03 && sig[3] === 0x04) ||
          (sig[2] === 0x05 && sig[3] === 0x06) ||
          (sig[2] === 0x07 && sig[3] === 0x08));
      if (!validZip) {
        throw new Error('Содержимое файла не соответствует формату ZIP');
      }
      break;
    }
    default:
      break;
  }
}

function isChatMemberOrAdmin(chatId: number, userId: number): boolean {
  if (db.users.get(userId)?.role === 'admin') return true;
  return isChatMember(chatId, userId);
}

function encryptBuffer(plain: Buffer): { encrypted: Buffer; iv: Buffer; authTag: Buffer } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getFileEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { encrypted, iv, authTag: cipher.getAuthTag() };
}

function decryptBuffer(encrypted: Buffer, iv: Buffer, authTag: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', getFileEncryptionKey(), iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

async function storeUploadedBuffer(
  userId: number,
  originalName: string,
  mimeType: string,
  data: Buffer,
  chatId: number | null,
  ttlSeconds: number | null = null
) {
  const safeName = safeFilename(originalName);
  const ext = path.extname(safeName).toLowerCase();
  if (ext && !ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`Тип файла ${ext} не разрешен`);
  }
  if (data.length > MAX_FILE_SIZE) {
    throw new Error('Файл превышает максимально допустимый размер');
  }
  validateFileMagicBytes(ext, data);
  if (scanFile(data) === 'infected') {
    logAction(userId, 'infected_file_blocked', safeName);
    throw new Error('Файл заблокирован проверкой');
  }

  const checksum = crypto.createHash('sha256').update(data).digest('hex');
  const shouldCompress = COMPRESSIBLE_EXTENSIONS.has(ext) && data.length > 64;
  const payloadToEncrypt = shouldCompress ? zlib.gzipSync(data) : data;
  const { encrypted, iv, authTag } = encryptBuffer(payloadToEncrypt);

  const id = ++db.seq.file;
  const storageKey = `file_${id}_${checksum.slice(0, 12)}.enc`;
  const driver = getStorageDriver();
  if (driver !== 'memory') {
    await putEncryptedObject(storageKey, encrypted);
  }

  const record = {
    id,
    uploader_id: userId,
    chat_id: chatId,
    filename: safeName,
    mime_type: mimeType || 'application/octet-stream',
    size: data.length,
    stored_size: encrypted.length,
    compressed: shouldCompress,
    encrypted: true,
    iv,
    auth_tag: authTag,
    checksum,
    scan_status: 'clean',
    data: driver === 'memory' ? encrypted : Buffer.alloc(0),
    created_at: nowIso(),
    expires_at: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null,
  };
  db.files.set(id, record);
  syncFile(record, driver === 'memory' ? null : storageKey);
  schedulePersistenceFlush(true);
  const info = {
    id: record.id,
    filename: record.filename,
    mime_type: record.mime_type,
    size: record.size,
    stored_size: record.stored_size,
    compressed: record.compressed,
    encrypted: record.encrypted,
    checksum: record.checksum,
    chat_id: record.chat_id,
    storage_driver: driver,
  };
  dispatchWebhook('file_uploaded', info);
  return info;
}

export function pruneExpiredFiles(): number {
  const now = Date.now();
  let removed = 0;
  for (const [id, file] of db.files.entries()) {
    if (file.expires_at !== null && file.expires_at <= now) {
      db.files.delete(id);
      deleteFileInDb(id);
      void deleteEncryptedObject(`file_${id}_${file.checksum.slice(0, 12)}.enc`).catch(() => {});
      cacheDelete(`filedata:${id}`);
      removed += 1;
    }
  }
  if (removed > 0) {
    schedulePersistenceFlush();
  }
  return removed;
}

filesRouter.post('/upload', requireUser, wrapMulter(uploadMiddleware.single('upload')), async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const chatId = req.query.chat_id !== undefined ? Number(req.query.chat_id) : (req.body?.chat_id !== undefined ? Number(req.body.chat_id) : null);
  const ttl = req.query.ttl_seconds !== undefined ? Number(req.query.ttl_seconds) : (req.body?.ttl_seconds !== undefined ? Number(req.body.ttl_seconds) : null);
  if (chatId !== null && !isChatMemberOrAdmin(chatId, userId)) {
    res.status(403).json({ detail: 'Доступ запрещен' });
    return;
  }

  try {
    if (req.file) {
      const info = await storeUploadedBuffer(userId, req.file.originalname, req.file.mimetype, req.file.buffer, chatId, ttl);
      logAction(userId, 'file_uploaded', `file_id=${info.id} name=${info.filename}`, req.ip || '');
      res.json(info);
      return;
    }
    if (req.body?.filename && req.body?.content_base64) {
      const buf = Buffer.from(String(req.body.content_base64), 'base64');
      const info = await storeUploadedBuffer(userId, String(req.body.filename), String(req.body.mime_type || 'application/octet-stream'), buf, chatId, ttl);
      logAction(userId, 'file_uploaded', `file_id=${info.id} name=${info.filename}`, req.ip || '');
      res.json(info);
      return;
    }
    res.status(400).json({ detail: 'Файл не передан' });
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка загрузки файла' });
  }
});

filesRouter.post('/upload/multiple', requireUser, wrapMulter(uploadMiddleware.array('uploads', 10)), async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const chatId = req.query.chat_id !== undefined ? Number(req.query.chat_id) : null;
  const ttl = req.query.ttl_seconds !== undefined ? Number(req.query.ttl_seconds) : (req.body?.ttl_seconds !== undefined ? Number(req.body.ttl_seconds) : null);
  if (chatId !== null && !isChatMemberOrAdmin(chatId, userId)) {
    res.status(403).json({ detail: 'Доступ запрещен' });
    return;
  }
  const uploaded = Array.isArray(req.files) ? req.files : [];
  try {
    const results = await Promise.all(
      uploaded.map((f) => storeUploadedBuffer(userId, f.originalname, f.mimetype, f.buffer, chatId, ttl))
    );
    logAction(userId, 'files_uploaded_multiple', `count=${results.length}`, req.ip || '');
    res.json({ files: results });
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка массовой загрузки' });
  }
});

filesRouter.post('/cleanup', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const removed = pruneExpiredFiles();
  logAction(req.userId!, 'files_cleanup', `removed=${removed}`, req.ip || '');
  res.json({ removed });
});

filesRouter.get('/', requireUser, (req: AuthenticatedRequest, res: Response) => {
  pruneExpiredFiles();
  const userId = req.userId!;
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
  const chatId = req.query.chat_id !== undefined ? Number(req.query.chat_id) : null;

  if (chatId !== null && !isChatMemberOrAdmin(chatId, userId)) {
    res.status(403).json({ detail: 'Доступ запрещен' });
    return;
  }

  const items = Array.from(db.files.values())
    .filter((f) => (chatId !== null ? f.chat_id === chatId : f.uploader_id === userId))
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
  pruneExpiredFiles();
  const fileId = Number(req.params.file_id);
  const userId = req.userId!;
  const file = db.files.get(fileId);
  if (!file) {
    res.status(404).json({ detail: 'Файл не найден' });
    return;
  }

  const isAdmin = db.users.get(userId)?.role === 'admin';
  let allowed =
    file.uploader_id === userId ||
    isAdmin ||
    (file.chat_id !== null && isChatMemberOrAdmin(file.chat_id, userId));

  if (!allowed) {
    for (const cid of getUserChatIds(userId)) {
      if (getChatMessages(cid).some((m) => !m.is_deleted && m.file_id === fileId)) {
        allowed = true;
        break;
      }
    }
  }

  if (!allowed) {
    res.status(403).json({ detail: 'Доступ запрещен' });
    return;
  }

  const etag = `"${file.checksum}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, max-age=300');
  const ifNoneMatch = String(req.headers['if-none-match'] || '').trim();
  if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}` || ifNoneMatch === file.checksum)) {
    res.status(304).end();
    return;
  }

  const cacheKey = `filedata:${fileId}`;
  let plain = cacheGet<Buffer>(cacheKey);
  if (!plain) {
    let encryptedData = file.data;
    if ((!encryptedData || encryptedData.length === 0) && getStorageDriver() !== 'memory') {
      const stored = await getEncryptedObject(`file_${fileId}_${file.checksum.slice(0, 12)}.enc`);
      if (stored) encryptedData = stored;
    }
    if (!encryptedData || encryptedData.length === 0) {
      res.status(404).json({ detail: 'Содержимое файла недоступно' });
      return;
    }
    const decrypted = decryptBuffer(encryptedData, file.iv, file.auth_tag);
    plain = file.compressed ? zlib.gunzipSync(decrypted) : decrypted;
    if (plain.length <= 512 * 1024) {
      cacheSet(cacheKey, plain, 120);
    }
  }

  const preview = Number(req.query.preview || 0) === 1;
  const ext = path.extname(file.filename).toLowerCase();
  const disposition = preview && INLINE_PREVIEW_SAFE.has(ext) ? 'inline' : 'attachment';

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', file.mime_type || 'application/octet-stream');
  res.setHeader('Content-Disposition', `${disposition}; filename="${file.filename}"`);
  res.send(plain);
});

filesRouter.delete('/:file_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const fileId = Number(req.params.file_id);
  const userId = req.userId!;
  const file = db.files.get(fileId);
  if (!file) {
    res.status(404).json({ detail: 'Файл не найден' });
    return;
  }
  const isAdmin = db.users.get(userId)?.role === 'admin';
  if (file.uploader_id !== userId && !isAdmin) {
    res.status(403).json({ detail: 'Доступ запрещен' });
    return;
  }
  db.files.delete(fileId);
  deleteFileInDb(fileId);
  void deleteEncryptedObject(`file_${fileId}_${file.checksum.slice(0, 12)}.enc`).catch(() => {});
  cacheDelete(`filedata:${fileId}`);
  schedulePersistenceFlush(true);
  dispatchWebhook('file_deleted', { id: fileId, filename: file.filename });
  logAction(userId, 'file_deleted', `file_id=${fileId}`, req.ip || '');
  res.json({ message: 'Файл удален' });
});
