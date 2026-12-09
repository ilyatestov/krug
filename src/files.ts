import crypto from 'node:crypto';
import path from 'node:path';
import { Router, type Response } from 'express';
import multer from 'multer';
import { requireUser, type AuthenticatedRequest } from './auth.ts';
import { logAction } from './logging.ts';
import { db, nowIso } from './store.ts';

export const filesRouter = Router();

const MAX_FILE_SIZE = Number(process.env.KRUG_MAX_FILE_SIZE || 20 * 1024 * 1024);

const ALLOWED_EXTENSIONS = new Set([
  '.txt', '.md', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp',
  '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm',
  '.zip', '.gz', '.tar', '.rar', '.7z',
]);

const INLINE_PREVIEW_SAFE = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp',
  '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm', '.pdf', '.txt',
]);

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE },
});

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

function isChatMemberOrAdmin(chatId: number, userId: number): boolean {
  if (db.users.get(userId)?.role === 'admin') return true;
  return db.chatMembers.some((m) => m.chat_id === chatId && m.user_id === userId);
}

function storeUploadedBuffer(
  userId: number,
  originalName: string,
  mimeType: string,
  data: Buffer,
  chatId: number | null
) {
  const safeName = safeFilename(originalName);
  const ext = path.extname(safeName).toLowerCase();
  if (ext && !ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`Тип файла ${ext} не разрешен`);
  }
  if (data.length > MAX_FILE_SIZE) {
    throw new Error('Файл превышает максимально допустимый размер');
  }
  if (scanFile(data) === 'infected') {
    logAction(userId, 'infected_file_blocked', safeName);
    throw new Error('Файл заблокирован проверкой');
  }

  const checksum = crypto.createHash('sha256').update(data).digest('hex');
  const id = ++db.seq.file;
  const record = {
    id,
    uploader_id: userId,
    chat_id: chatId,
    filename: safeName,
    mime_type: mimeType || 'application/octet-stream',
    size: data.length,
    checksum,
    scan_status: 'clean',
    data,
    created_at: nowIso(),
  };
  db.files.set(id, record);
  return {
    id: record.id,
    filename: record.filename,
    mime_type: record.mime_type,
    size: record.size,
    checksum: record.checksum,
    chat_id: record.chat_id,
  };
}

filesRouter.post('/upload', requireUser, uploadMiddleware.single('upload'), (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const chatId = req.query.chat_id !== undefined ? Number(req.query.chat_id) : (req.body?.chat_id !== undefined ? Number(req.body.chat_id) : null);
  if (chatId !== null && !isChatMemberOrAdmin(chatId, userId)) {
    res.status(403).json({ detail: 'Доступ запрещен' });
    return;
  }

  try {
    if (req.file) {
      const info = storeUploadedBuffer(userId, req.file.originalname, req.file.mimetype, req.file.buffer, chatId);
      logAction(userId, 'file_uploaded', `file_id=${info.id} name=${info.filename}`, req.ip || '');
      res.json(info);
      return;
    }
    if (req.body?.filename && req.body?.content_base64) {
      const buf = Buffer.from(String(req.body.content_base64), 'base64');
      const info = storeUploadedBuffer(userId, String(req.body.filename), String(req.body.mime_type || 'application/octet-stream'), buf, chatId);
      logAction(userId, 'file_uploaded', `file_id=${info.id} name=${info.filename}`, req.ip || '');
      res.json(info);
      return;
    }
    res.status(400).json({ detail: 'Файл не передан' });
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка загрузки файла' });
  }
});

filesRouter.post('/upload/multiple', requireUser, uploadMiddleware.array('uploads', 10), (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const chatId = req.query.chat_id !== undefined ? Number(req.query.chat_id) : null;
  if (chatId !== null && !isChatMemberOrAdmin(chatId, userId)) {
    res.status(403).json({ detail: 'Доступ запрещен' });
    return;
  }
  const uploaded = Array.isArray(req.files) ? req.files : [];
  try {
    const results = uploaded.map((f) =>
      storeUploadedBuffer(userId, f.originalname, f.mimetype, f.buffer, chatId)
    );
    res.json({ files: results });
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка массовой загрузки' });
  }
});

filesRouter.get('/', requireUser, (req: AuthenticatedRequest, res: Response) => {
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
      created_at: f.created_at,
    }));

  res.json(items);
});

filesRouter.get('/:file_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const fileId = Number(req.params.file_id);
  const userId = req.userId!;
  const file = db.files.get(fileId);
  if (!file) {
    res.status(404).json({ detail: 'Файл не найден' });
    return;
  }

  const isAdmin = db.users.get(userId)?.role === 'admin';
  const allowed =
    file.uploader_id === userId ||
    isAdmin ||
    (file.chat_id !== null && isChatMemberOrAdmin(file.chat_id, userId));

  if (!allowed) {
    res.status(403).json({ detail: 'Доступ запрещен' });
    return;
  }

  const preview = Number(req.query.preview || 0) === 1;
  const ext = path.extname(file.filename).toLowerCase();
  const disposition = preview && INLINE_PREVIEW_SAFE.has(ext) ? 'inline' : 'attachment';

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', file.mime_type || 'application/octet-stream');
  res.setHeader('Content-Disposition', `${disposition}; filename="${file.filename}"`);
  res.send(file.data);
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
  logAction(userId, 'file_deleted', `file_id=${fileId}`, req.ip || '');
  res.json({ message: 'Файл удален' });
});
