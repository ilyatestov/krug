import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { Router, type Response } from 'express';
import multer from 'multer';
import { requireAdmin, requireUser, type AuthenticatedRequest } from './auth.ts';
import { getDataDir, schedulePersistenceFlush } from './backup.ts';
import { cacheDelete, cacheGet, cacheSet } from './cache.ts';
import { deleteFileInDb, syncFile } from './db/repository.ts';
import { logAction } from './logging.ts';
import {
  createEncryptedObjectWriteStream,
  deleteEncryptedObject,
  getEncryptedObject,
  getEncryptedObjectReadStream,
  getStorageDriver,
  putEncryptedObject,
  resolveStorageObjectPath,
} from './storage.ts';
import {
  db,
  getChatFileIds,
  getChatMessages,
  getUserChatIds,
  getUserFileIds,
  indexFileRecord,
  isChatMember,
  nowIso,
  unindexFileRecord,
  type FileRecord,
} from './store.ts';
import { dispatchWebhook } from './webhooks.ts';

export const filesRouter = Router();

function resolveMaxFileSize(): number {
  const parsed = Number(process.env['KRUG_MAX_FILE_SIZE']);
  if (Number.isFinite(parsed) && parsed >= 1024) {
    return parsed;
  }
  return 20 * 1024 * 1024;
}

function resolveQuotaBytes(envKey: string, defaultBytes: number): number {
  const raw = process.env[envKey];
  if (raw === undefined || raw.trim() === '') return defaultBytes;
  if (raw.trim() === '0') return 0; // 0 disables quota limit
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 1024) {
    return parsed;
  }
  return defaultBytes;
}

export function getMaxUserStorageBytes(): number {
  return resolveQuotaBytes('KRUG_MAX_USER_STORAGE_BYTES', 100 * 1024 * 1024);
}

export function getMaxChatStorageBytes(): number {
  return resolveQuotaBytes('KRUG_MAX_CHAT_STORAGE_BYTES', 250 * 1024 * 1024);
}

export class FileQuotaError extends Error {
  statusCode = 413;
  constructor(message: string) {
    super(message);
    this.name = 'FileQuotaError';
  }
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

const MAX_FILE_SIZE = resolveMaxFileSize();
const keyCacheByPath = new Map<string, Buffer>();
let retentionTimer: NodeJS.Timeout | null = null;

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

export function getActiveEncryptionKeyId(): string {
  const raw = String(process.env['KRUG_FILE_ENCRYPTION_KEY_ID'] || '').trim();
  return raw || 'v1';
}

function parseConfiguredKeyRing(): Map<string, string> {
  const map = new Map<string, string>();
  const raw = String(process.env['KRUG_FILE_ENCRYPTION_KEYS'] || '').trim();
  if (!raw) return map;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        if (k.trim() && typeof v === 'string' && v) {
          map.set(k.trim(), v);
        }
      }
      return map;
    } catch {
      return map;
    }
  }
  for (const part of raw.split(',')) {
    const idx = part.indexOf(':');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k && v) map.set(k, v);
    }
  }
  return map;
}

export function getFileEncryptionKeyById(keyId?: string): Buffer {
  const targetId = (keyId || getActiveEncryptionKeyId()).trim() || 'v1';
  const keyring = parseConfiguredKeyRing();
  const ringSecret = keyring.get(targetId);
  if (ringSecret) {
    return crypto.createHash('sha256').update(ringSecret).digest();
  }

  const raw = process.env['KRUG_FILE_ENCRYPTION_KEY'];
  if (raw && (targetId === getActiveEncryptionKeyId() || targetId === 'v1')) {
    return crypto.createHash('sha256').update(raw).digest();
  }
  if (keyring.size > 0 && targetId !== 'v1') {
    throw new Error(`Ключ шифрования "${targetId}" не найден в KRUG_FILE_ENCRYPTION_KEYS`);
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

export function getFileEncryptionKey(): Buffer {
  return getFileEncryptionKeyById(getActiveEncryptionKeyId());
}

const ALLOWED_EXTENSIONS = new Set([
  '.txt', '.md', '.csv', '.json', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp',
  '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm',
  '.zip', '.gz', '.tar', '.rar', '.7z',
]);

const ALLOWED_AVATAR_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
export const MAX_AVATAR_SIZE = 5 * 1024 * 1024;

const COMPRESSIBLE_EXTENSIONS = new Set(['.txt', '.md', '.csv', '.json', '.doc', '.pdf']);

const INLINE_PREVIEW_SAFE = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp',
  '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm', '.pdf', '.txt',
]);

const TEMP_UPLOAD_DIR = path.join(os.tmpdir(), 'krug-uploads');

const uploadDiskStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    try {
      fs.mkdirSync(TEMP_UPLOAD_DIR, { recursive: true });
      cb(null, TEMP_UPLOAD_DIR);
    } catch (err) {
      cb(err instanceof Error ? err : new Error('Temp upload directory failed'), TEMP_UPLOAD_DIR);
    }
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').replace(/[^A-Za-z0-9.]/g, '').slice(0, 12);
    cb(null, `up_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`);
  },
});

const uploadMiddleware = multer({
  storage: uploadDiskStorage,
  limits: { fileSize: MAX_FILE_SIZE },
});

const avatarUploadMulter = multer({
  storage: uploadDiskStorage,
  limits: { fileSize: MAX_AVATAR_SIZE },
});

const avatarMulterFields = avatarUploadMulter.fields([
  { name: 'avatar', maxCount: 1 },
  { name: 'upload', maxCount: 1 },
]);

export const uploadAvatarMiddleware = (req: AuthenticatedRequest, res: Response, next: (err?: unknown) => void) => {
  avatarMulterFields(req, res, (err: unknown) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ detail: 'Файл превышает максимально допустимый размер' });
        return;
      }
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка загрузки файла' });
      return;
    }
    const filesMap = (req.files && typeof req.files === 'object' ? req.files : {}) as Record<string, Express.Multer.File[]>;
    if (!req.file) {
      req.file = filesMap.avatar?.[0] || filesMap.upload?.[0];
    }
    next();
  });
};

export function cleanupTempFile(filePath: string | undefined): void {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors
  }
}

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

function encryptBuffer(plain: Buffer, keyId?: string): { encrypted: Buffer; iv: Buffer; authTag: Buffer; keyId: string } {
  const activeKeyId = (keyId || getActiveEncryptionKeyId()).trim() || 'v1';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getFileEncryptionKeyById(activeKeyId), iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { encrypted, iv, authTag: cipher.getAuthTag(), keyId: activeKeyId };
}

function decryptBuffer(encrypted: Buffer, iv: Buffer, authTag: Buffer, keyId?: string): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', getFileEncryptionKeyById(keyId || 'v1'), iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

function precheckUploadConstraints(userId: number, originalName: string, size: number, chatId: number | null) {
  const safeName = safeFilename(originalName);
  const ext = path.extname(safeName).toLowerCase();
  if (ext && !ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`Тип файла ${ext} не разрешен`);
  }
  if (size <= 0) {
    throw new Error('Пустой файл не допускается');
  }
  if (size > MAX_FILE_SIZE) {
    throw new FileQuotaError('Файл превышает максимально допустимый размер');
  }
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
  return { safeName, ext };
}

function finalizeFileRecord(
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
  const record: FileRecord = {
    id,
    uploader_id: userId,
    chat_id: chatId,
    filename: safeName,
    mime_type: mimeType || 'application/octet-stream',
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
    created_at: nowIso(),
    expires_at: ttlSeconds !== null ? Date.now() + ttlSeconds * 1000 : null,
  };
  db.files.set(id, record);
  indexFileRecord(record);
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
    key_id: record.key_id,
    checksum: record.checksum,
    chat_id: record.chat_id,
    storage_driver: driver,
  };
  dispatchWebhook('file_uploaded', info);
  return info;
}

async function storeUploadedBuffer(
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

  const id = ++db.seq.file;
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

function readHeaderSlice(filePath: string, maxBytes = 4096): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

async function storeUploadedFilePath(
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
  const id = ++db.seq.file;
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

function assertAvatarExtensionAndSize(originalName: string, size: number): void {
  const safeName = safeFilename(originalName);
  const ext = path.extname(safeName).toLowerCase();
  if (!ALLOWED_AVATAR_EXTENSIONS.has(ext)) {
    throw new Error('Для аватара допускаются только изображения PNG, JPG, GIF или WebP');
  }
  if (size <= 0) {
    throw new Error('Пустой файл не допускается');
  }
  if (size > MAX_AVATAR_SIZE) {
    throw new FileQuotaError('Размер аватара не должен превышать 5 МБ');
  }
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

export function deleteFileRecordByAvatarPath(avatarPath: string | null | undefined): void {
  if (!avatarPath) return;
  const match = /^\/files\/(\d+)/.exec(String(avatarPath));
  if (!match) return;
  const oldId = Number(match[1]);
  if (!Number.isInteger(oldId) || oldId <= 0) return;

  const prefix = `/files/${oldId}`;
  const isReferencedByUser = Array.from(db.users.values()).some(
    (u) => u.avatar_path && (u.avatar_path === prefix || u.avatar_path.startsWith(`${prefix}?`))
  );
  const isReferencedByChat = Array.from(db.chats.values()).some(
    (c) => c.avatar_path && (c.avatar_path === prefix || c.avatar_path.startsWith(`${prefix}?`))
  );
  if (isReferencedByUser || isReferencedByChat) return;

  const oldFile = db.files.get(oldId);
  if (!oldFile) return;
  db.files.delete(oldId);
  unindexFileRecord(oldFile);
  deleteFileInDb(oldId);
  void deleteEncryptedObject(`file_${oldId}_${oldFile.checksum.slice(0, 12)}.enc`).catch(() => {});
  cacheDelete(`filedata:${oldId}`);
}

export async function rotateFileEncryptionKeys(targetKeyId = getActiveEncryptionKeyId()): Promise<{
  rotated: number;
  skipped: number;
  target_key_id: string;
}> {
  const nextKeyId = targetKeyId.trim() || 'v1';
  // Ensure target key exists before rotating any files
  getFileEncryptionKeyById(nextKeyId);
  let rotated = 0;
  let skipped = 0;

  for (const [id, file] of db.files.entries()) {
    const currentKeyId = file.key_id || 'v1';
    if (currentKeyId === nextKeyId) {
      skipped += 1;
      continue;
    }
    const storageKey = `file_${id}_${file.checksum.slice(0, 12)}.enc`;
    const driver = getStorageDriver();
    let encryptedData = file.data;
    if ((!encryptedData || encryptedData.length === 0) && driver !== 'memory') {
      const stored = await getEncryptedObject(storageKey);
      if (stored) encryptedData = stored;
    }
    if (!encryptedData || encryptedData.length === 0) {
      skipped += 1;
      continue;
    }
    const innerPlain = decryptBuffer(encryptedData, file.iv, file.auth_tag, currentKeyId);
    const reEncrypted = encryptBuffer(innerPlain, nextKeyId);
    file.iv = reEncrypted.iv;
    file.auth_tag = reEncrypted.authTag;
    file.key_id = reEncrypted.keyId;
    file.stored_size = reEncrypted.encrypted.length;
    if (driver === 'memory') {
      file.data = reEncrypted.encrypted;
    } else {
      await putEncryptedObject(storageKey, reEncrypted.encrypted);
    }
    syncFile(file, driver === 'memory' ? null : storageKey);
    cacheDelete(`filedata:${id}`);
    rotated += 1;
  }

  if (rotated > 0) {
    schedulePersistenceFlush(true);
  }
  return { rotated, skipped, target_key_id: nextKeyId };
}

export function pruneExpiredFiles(): number {
  const now = Date.now();
  let removed = 0;
  for (const [id, file] of db.files.entries()) {
    if (file.expires_at !== null && file.expires_at <= now) {
      db.files.delete(id);
      unindexFileRecord(file);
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
    try {
      pruneExpiredFiles();
    } catch {
      // Non-fatal background retention pass
    }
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

function parseOptionalQueryNumber(raw: unknown, label: string, positiveInt = false): number | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || (positiveInt && (!Number.isInteger(n) || n <= 0))) {
    throw new Error(`Некорректный параметр ${label}`);
  }
  return n;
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
  if (chatId !== null && !isChatMemberOrAdmin(chatId, userId)) {
    cleanupTempFile(req.file?.path);
    res.status(403).json({ detail: 'Доступ запрещен' });
    return;
  }

  try {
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
    const status = err instanceof FileQuotaError ? err.statusCode : 400;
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
  if (chatId !== null && !isChatMemberOrAdmin(chatId, userId)) {
    for (const f of uploaded) cleanupTempFile(f.path);
    res.status(403).json({ detail: 'Доступ запрещен' });
    return;
  }
  try {
    const results = [];
    for (const f of uploaded) {
      results.push(await storeUploadedFilePath(userId, f.originalname, f.mimetype, f.path, f.size, chatId, ttl));
    }
    logAction(userId, 'files_uploaded_multiple', `count=${results.length}`, req.ip || '');
    res.json({ files: results });
  } catch (err) {
    const status = err instanceof FileQuotaError ? err.statusCode : 400;
    res.status(status).json({ detail: err instanceof Error ? err.message : 'Ошибка массовой загрузки' });
  } finally {
    for (const f of uploaded) cleanupTempFile(f.path);
  }
});

filesRouter.post('/cleanup', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const removed = pruneExpiredFiles();
  logAction(req.userId!, 'files_cleanup', `removed=${removed}`, req.ip || '');
  res.json({ removed });
});

filesRouter.post('/rotate-keys', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const targetKeyId = req.body?.target_key_id ? String(req.body.target_key_id) : getActiveEncryptionKeyId();
    const result = await rotateFileEncryptionKeys(targetKeyId);
    logAction(req.userId!, 'files_keys_rotated', `key_id=${result.target_key_id} rotated=${result.rotated}`, req.ip || '');
    res.json(result);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка ротации ключей' });
  }
});

filesRouter.get('/quota', requireUser, (req: AuthenticatedRequest, res: Response) => {
  pruneExpiredFiles();
  const userId = req.userId!;
  let chatId: number | null = null;
  try {
    chatId = parseOptionalQueryNumber(req.query.chat_id, 'chat_id', true);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Некорректный chat_id' });
    return;
  }
  if (chatId !== null && !isChatMemberOrAdmin(chatId, userId)) {
    res.status(403).json({ detail: 'Доступ запрещен' });
    return;
  }
  res.json({
    user_used_bytes: getUserStorageUsageBytes(userId),
    user_quota_bytes: getMaxUserStorageBytes(),
    chat_id: chatId,
    chat_used_bytes: chatId !== null ? getChatStorageUsageBytes(chatId) : null,
    chat_quota_bytes: chatId !== null ? getMaxChatStorageBytes() : null,
  });
});

filesRouter.get('/', requireUser, (req: AuthenticatedRequest, res: Response) => {
  pruneExpiredFiles();
  const userId = req.userId!;
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
  let chatId: number | null = null;
  try {
    chatId = parseOptionalQueryNumber(req.query.chat_id, 'chat_id', true);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Некорректный chat_id' });
    return;
  }

  if (chatId !== null && !isChatMemberOrAdmin(chatId, userId)) {
    res.status(403).json({ detail: 'Доступ запрещен' });
    return;
  }

  const candidateIds = chatId !== null ? getChatFileIds(chatId) : getUserFileIds(userId);
  const matchedFiles: FileRecord[] = [];
  for (const fid of candidateIds) {
    const f = db.files.get(fid);
    if (f) matchedFiles.push(f);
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
    const expectedAvatarPrefix = `/files/${fileId}`;
    for (const u of db.users.values()) {
      if (
        u.is_active &&
        u.avatar_path &&
        (u.avatar_path === expectedAvatarPrefix || u.avatar_path.startsWith(`${expectedAvatarPrefix}?`))
      ) {
        allowed = true;
        break;
      }
    }
  }

  if (!allowed) {
    const expectedAvatarPrefix = `/files/${fileId}`;
    for (const c of db.chats.values()) {
      if (
        c.avatar_path &&
        (c.avatar_path === expectedAvatarPrefix || c.avatar_path.startsWith(`${expectedAvatarPrefix}?`)) &&
        isChatMemberOrAdmin(c.id, userId)
      ) {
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

  const preview = Number(req.query.preview || 0) === 1;
  const ext = path.extname(file.filename).toLowerCase();
  const disposition = preview && INLINE_PREVIEW_SAFE.has(ext) ? 'inline' : 'attachment';
  const storageKey = `file_${fileId}_${file.checksum.slice(0, 12)}.enc`;

  const cacheKey = `filedata:${fileId}`;
  let plain = cacheGet<Buffer>(cacheKey);
  if (!plain) {
    if (getStorageDriver() === 'fs' && (!file.data || file.data.length === 0) && file.size > 512 * 1024) {
      const readStream = getEncryptedObjectReadStream(storageKey);
      if (!readStream) {
        res.status(404).json({ detail: 'Содержимое файла недоступно' });
        return;
      }
      const decipher = crypto.createDecipheriv('aes-256-gcm', getFileEncryptionKeyById(file.key_id || 'v1'), file.iv);
      decipher.setAuthTag(file.auth_tag);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', file.mime_type || 'application/octet-stream');
      res.setHeader('Content-Disposition', `${disposition}; filename="${file.filename}"`);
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
      const stored = await getEncryptedObject(storageKey);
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
  unindexFileRecord(file);
  deleteFileInDb(fileId);
  void deleteEncryptedObject(`file_${fileId}_${file.checksum.slice(0, 12)}.enc`).catch(() => {});
  cacheDelete(`filedata:${fileId}`);
  schedulePersistenceFlush(true);
  dispatchWebhook('file_deleted', { id: fileId, filename: file.filename });
  logAction(userId, 'file_deleted', `file_id=${fileId}`, req.ip || '');
  res.json({ message: 'Файл удален' });
});
