import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Response } from 'express';
import multer from 'multer';
import { type AuthenticatedRequest } from './auth.ts';

function resolveMaxFileSize(): number {
  const parsed = Number(process.env['KRUG_MAX_FILE_SIZE']);
  if (Number.isFinite(parsed) && parsed >= 1024) {
    return parsed;
  }
  return 20 * 1024 * 1024;
}

export function resolveQuotaBytes(envKey: string, defaultBytes: number): number {
  const raw = process.env[envKey];
  if (raw === undefined || raw.trim() === '') return defaultBytes;
  if (raw.trim() === '0') return 0; // 0 disables quota limit
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 1024) {
    return parsed;
  }
  return defaultBytes;
}

export class FileQuotaError extends Error {
  statusCode = 413;
  constructor(message: string) {
    super(message);
    this.name = 'FileQuotaError';
  }
}

export const MAX_FILE_SIZE = resolveMaxFileSize();
export const MAX_AVATAR_SIZE = 5 * 1024 * 1024;

export const ALLOWED_EXTENSIONS = new Set([
  '.txt', '.md', '.csv', '.json', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp',
  '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm',
  '.zip', '.gz', '.tar', '.rar', '.7z',
]);

export const ALLOWED_AVATAR_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

export const COMPRESSIBLE_EXTENSIONS = new Set(['.txt', '.md', '.csv', '.json', '.doc', '.pdf']);

export const INLINE_PREVIEW_SAFE = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp',
  '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm', '.pdf', '.txt',
]);

const SAFE_MIME_BY_EXTENSION = new Map<string, string>([
  ['.txt', 'text/plain; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.pdf', 'application/pdf'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.m4a', 'audio/mp4'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
]);

const DANGEROUS_ACTIVE_MIME_RE =
  /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|(?:text|application)\/(?:javascript|ecmascript|x-javascript))/i;

export function resolveSafeMimeType(ext: string, rawMime: string | undefined): string {
  const normalizedExt = (ext || '').toLowerCase();
  const mapped = SAFE_MIME_BY_EXTENSION.get(normalizedExt);
  if (mapped) return mapped;
  const cleaned = String(rawMime || '').split(';')[0].trim().toLowerCase();
  if (!cleaned || DANGEROUS_ACTIVE_MIME_RE.test(cleaned)) {
    return 'application/octet-stream';
  }
  return cleaned;
}

export function buildSafeContentDisposition(disposition: 'inline' | 'attachment', filename: string): string {
  const safeAscii = (filename || 'file').replace(/["\r\n\\;]/g, '_');
  const encoded = encodeURIComponent(filename || 'file');
  return `${disposition}; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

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

export const uploadMiddleware = multer({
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

export function wrapMulter(mw: ReturnType<typeof uploadMiddleware.single> | ReturnType<typeof uploadMiddleware.array>) {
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

export function safeFilename(filename: string): string {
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

export function assertAvatarExtensionAndSize(originalName: string, size: number): void {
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

export function readHeaderSlice(filePath: string, maxBytes = 4096): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

export function parseOptionalQueryNumber(raw: unknown, label: string, positiveInt = false): number | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || (positiveInt && (!Number.isInteger(n) || n <= 0))) {
    throw new Error(`Некорректный параметр ${label}`);
  }
  return n;
}
