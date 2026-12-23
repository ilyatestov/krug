import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { getClientIp, requireUser, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import {
  DatabasePersistenceError,
  fetchFileFromDb,
  fetchUserByIdFromDb,
  isChatMemberOrAdminFromDb,
  isDbPersistenceActive,
  persistChatAsync,
  persistChatMemberAsync,
  queryChatMessagesFromDb,
} from './db/repository.ts';
import {
  cleanupTempFile,
  deleteFileRecordByAvatarPathAsync,
  FileQuotaError,
  handleAvatarUploadFromRequest,
  uploadAvatarMiddleware,
} from './files.ts';
import { extractAllHttpUrls } from './linkPreview.ts';
import { logAction } from './logging.ts';
import {
  db,
  getChatMember,
  getChatMessages,
  nowIso,
  setChatAvatarPath,
  type ChatMemberRecord,
  type ChatRecord,
  type MessageRecord,
} from './store.ts';
import { broadcastChat } from './ws.ts';
import {
  buildPinBroadcastPayload,
  ensureChatAdminAsync,
  ensureChatMemberAsync,
  findChatByInviteToken,
  getChatPinnedIds,
  invalidateChatCache,
  sanitizeChatPublic,
  setChatPinnedIds,
} from './chatService.ts';

export const chatMediaRouter = Router();

chatMediaRouter.post('/:chat_id/pin', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }
  if (chat.kind !== 'direct' && !(await ensureChatAdminAsync(chatId, userId, res))) {
    return;
  }

  const rawId = req.body?.message_id;
  const action = String(req.body?.action || (req.body?.unpin ? 'unpin' : 'pin')).toLowerCase();

  if (rawId === null || rawId === undefined || rawId === '') {
    const candidate: ChatRecord = { ...chat, updated_at: nowIso() };
    setChatPinnedIds(candidate, []);
    try {
      await persistChatAsync(candidate);
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      throw err;
    }
    Object.assign(chat, candidate);
    invalidateChatCache(chatId);
    const pinPayload = {
      pinned_message_id: null,
      pinned_message_ids: [] as number[],
      pinned_message: null,
      pinned_messages: [],
    };
    broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, ...pinPayload }, 0);
    schedulePersistenceFlush();
    logAction(userId, 'message_unpinned', `chat_id=${chatId}`, getClientIp(req));
    res.json(pinPayload);
    return;
  }

  const messageId = Number(rawId);
  if (action === 'unpin') {
    const remaining = getChatPinnedIds(chat).filter((id) => id !== messageId);
    const candidate: ChatRecord = { ...chat, updated_at: nowIso() };
    setChatPinnedIds(candidate, remaining);
    try {
      await persistChatAsync(candidate);
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      throw err;
    }
    Object.assign(chat, candidate);
    const pinPayload = buildPinBroadcastPayload(chat);
    invalidateChatCache(chatId);
    broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, ...pinPayload }, 0);
    schedulePersistenceFlush();
    logAction(userId, 'message_unpinned', `chat_id=${chatId} message_id=${messageId}`, getClientIp(req));
    res.json(pinPayload);
    return;
  }

  const msg = db.messages.get(messageId);
  if (!msg || msg.chat_id !== chatId || msg.is_deleted) {
    res.status(404).json({ detail: 'Сообщение для закрепления не найдено в этом чате' });
    return;
  }

  const currentIds = getChatPinnedIds(chat).filter((id) => id !== messageId);
  const nextIds = action === 'replace' ? [messageId] : [messageId, ...currentIds];
  const candidate: ChatRecord = { ...chat, updated_at: nowIso() };
  setChatPinnedIds(candidate, nextIds);
  try {
    await persistChatAsync(candidate);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  Object.assign(chat, candidate);
  const pinPayload = buildPinBroadcastPayload(chat);
  invalidateChatCache(chatId);
  broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, ...pinPayload }, 0);
  schedulePersistenceFlush();
  logAction(userId, 'message_pinned', `chat_id=${chatId} message_id=${messageId}`, getClientIp(req));
  res.json(pinPayload);
});

chatMediaRouter.post(
  '/:chat_id/avatar',
  requireUser,
  uploadAvatarMiddleware,
  async (req: AuthenticatedRequest, res: Response) => {
    const chatId = Number(req.params.chat_id);
    const userId = req.userId!;
    if (!(await ensureChatAdminAsync(chatId, userId, res))) {
      cleanupTempFile(req.file?.path);
      return;
    }

    const chat = db.chats.get(chatId);
    if (!chat) {
      cleanupTempFile(req.file?.path);
      res.status(404).json({ detail: 'Чат не найден' });
      return;
    }

    try {
      const stored = await handleAvatarUploadFromRequest(req, userId, chatId);
      if (!stored) {
        res.status(400).json({ detail: 'Файл изображения не передан' });
        return;
      }

      const oldPath = chat.avatar_path;
      const candidate: ChatRecord = { ...chat, avatar_path: stored.avatar_path, updated_at: nowIso() };
      await persistChatAsync(candidate);
      setChatAvatarPath(chat, stored.avatar_path);
      chat.updated_at = candidate.updated_at;
      try {
        await deleteFileRecordByAvatarPathAsync(oldPath);
      } catch (cleanupError) {
        console.error('[avatar-cleanup] deferred after avatar update', cleanupError);
      }
      invalidateChatCache(chatId);
      schedulePersistenceFlush(true);
      broadcastChat(chatId, { event: 'chat_updated', chat_id: chatId, chat: sanitizeChatPublic(chat) }, 0);
      logAction(userId, 'chat_avatar_updated', `chat_id=${chatId} file_id=${stored.id}`, getClientIp(req));
      res.json({ chat_id: chatId, avatar_path: chat.avatar_path });
    } catch (err) {
      const status =
        err instanceof DatabasePersistenceError || err instanceof FileQuotaError ? err.statusCode : 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Ошибка загрузки аватара чата' });
    } finally {
      cleanupTempFile(req.file?.path);
    }
  }
);

chatMediaRouter.delete('/:chat_id/avatar', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatAdminAsync(chatId, userId, res))) return;

  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }
  const oldPath = chat.avatar_path;
  const candidate: ChatRecord = { ...chat, avatar_path: null, updated_at: nowIso() };
  try {
    await persistChatAsync(candidate);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  setChatAvatarPath(chat, null);
  chat.updated_at = candidate.updated_at;
  try {
        await deleteFileRecordByAvatarPathAsync(oldPath);
      } catch (cleanupError) {
        console.error('[avatar-cleanup] deferred after avatar update', cleanupError);
      }
  invalidateChatCache(chatId);
  schedulePersistenceFlush(true);
  broadcastChat(chatId, { event: 'chat_updated', chat_id: chatId, chat: sanitizeChatPublic(chat) }, 0);
  logAction(userId, 'chat_avatar_deleted', `chat_id=${chatId}`, getClientIp(req));
  res.json({ chat_id: chatId, avatar_path: null });
});

chatMediaRouter.get('/:chat_id/media', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  const postgresMode = isDbPersistenceActive();

  if (postgresMode) {
    let databaseAccess: boolean | null;
    try {
      databaseAccess = await isChatMemberOrAdminFromDb(chatId, userId);
    } catch {
      res.status(503).json({ detail: 'Не удалось проверить доступ к материалам чата' });
      return;
    }
    if (databaseAccess === false) {
      res.status(403).json({ detail: 'Доступ запрещен' });
      return;
    }
    if (databaseAccess === null && !(await ensureChatMemberAsync(chatId, userId, res))) return;
  } else if (!(await ensureChatMemberAsync(chatId, userId, res))) {
    return;
  }

  const rawTab = String(req.query.tab || 'all').toLowerCase();
  const tab = ['all', 'media', 'files', 'voice', 'links'].includes(rawTab) ? rawTab : 'all';
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 60)));
  const beforeIdRaw = req.query.before_id !== undefined ? Number(req.query.before_id) : null;
  const beforeId = beforeIdRaw !== null && Number.isFinite(beforeIdRaw) && beforeIdRaw > 0 ? beforeIdRaw : null;

  const isImageFile = (mimeType: string, filename: string) =>
    (mimeType || '').toLowerCase().startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(filename || '');

  const counts = { media: 0, files: 0, voice: 0, links: 0 };
  const matched: Array<{
    id: string;
    message_id: number;
    kind: 'media' | 'files' | 'voice' | 'links';
    created_at: string;
    sender_id: number;
    sender_username: string | null;
    body: string;
    file: { id: number; filename: string; mime_type: string; size: number } | null;
    voice_duration_sec: number | null;
    url: string | null;
    link_preview: MessageRecord['link_preview'];
  }> = [];

  const fileMetadataCache = new Map<number, Awaited<ReturnType<typeof fetchFileFromDb>>>();
  const senderNameCache = new Map<number, string | null>();
  const getSenderName = async (senderId: number): Promise<string | null> => {
    if (senderNameCache.has(senderId)) return senderNameCache.get(senderId) ?? null;
    if (postgresMode) {
      const sender = await fetchUserByIdFromDb(senderId);
      const name = sender ? sender.display_name || sender.username : null;
      senderNameCache.set(senderId, name);
      return name;
    }
    const sender = db.users.get(senderId);
    const name = sender ? sender.display_name || sender.username : null;
    senderNameCache.set(senderId, name);
    return name;
  };

  let list: MessageRecord[];
  let scanTruncated = false;
  if (postgresMode) {
    list = [];
    let beforeMessageId: number | null = null;
    const maxScan = 10_000;
    let scanned = 0;
    while (scanned < maxScan) {
      const pageLimit = Math.min(200, maxScan - scanned);
      let page: MessageRecord[] | null;
      try {
        page = await queryChatMessagesFromDb({
          chatId,
          limit: pageLimit,
          beforeId: beforeMessageId,
          order: 'desc',
        });
      } catch {
        res.status(503).json({ detail: 'Не удалось получить материалы чата' });
        return;
      }
      if (page === null) {
        res.status(503).json({ detail: 'Не удалось получить материалы чата' });
        return;
      }
      list.push(...page);
      scanned += page.length;
      if (page.length > 0) beforeMessageId = page[page.length - 1]!.id;
      if (page.length < pageLimit) break;
      if (scanned >= maxScan) {
        try {
          const nextPage = await queryChatMessagesFromDb({
            chatId,
            limit: 1,
            beforeId: beforeMessageId,
            order: 'desc',
          });
          if (nextPage === null) {
            res.status(503).json({ detail: 'Не удалось получить материалы чата' });
            return;
          }
          scanTruncated = nextPage.length > 0;
        } catch {
          res.status(503).json({ detail: 'Не удалось получить материалы чата' });
          return;
        }
      }
    }
  } else {
    list = getChatMessages(chatId).slice().reverse();
  }

  for (const m of list) {
    if (m.is_deleted) continue;
    const withinCursor = beforeId === null || m.id < beforeId;
    let file: Awaited<ReturnType<typeof fetchFileFromDb>> | undefined;
    if (m.file_id) {
      if (fileMetadataCache.has(m.file_id)) {
        file = fileMetadataCache.get(m.file_id);
      } else if (postgresMode) {
        try {
          file = await fetchFileFromDb(m.file_id);
          if (file === undefined) {
            res.status(503).json({ detail: 'Не удалось получить метаданные файла чата' });
            return;
          }
          fileMetadataCache.set(m.file_id, file);
        } catch {
          res.status(503).json({ detail: 'Не удалось получить метаданные файла чата' });
          return;
        }
      } else {
        file = db.files.get(m.file_id) ?? null;
        fileMetadataCache.set(m.file_id, file);
      }
    }
    const fileMeta = file
      ? { id: file.id, filename: file.filename, mime_type: file.mime_type, size: file.size }
      : null;
    const senderName = await getSenderName(m.sender_id);

    if (m.msg_type === 'voice') {
      counts.voice += 1;
      if ((tab === 'all' || tab === 'voice') && withinCursor && matched.length < limit) {
        matched.push({
          id: `voice-${m.id}`,
          message_id: m.id,
          kind: 'voice',
          created_at: m.created_at,
          sender_id: m.sender_id,
          sender_username: senderName,
          body: m.body,
          file: fileMeta,
          voice_duration_sec: m.voice_duration_sec ?? null,
          url: null,
          link_preview: null,
        });
      }
    } else if (fileMeta && isImageFile(fileMeta.mime_type, fileMeta.filename)) {
      counts.media += 1;
      if ((tab === 'all' || tab === 'media') && withinCursor && matched.length < limit) {
        matched.push({
          id: `media-${m.id}`,
          message_id: m.id,
          kind: 'media',
          created_at: m.created_at,
          sender_id: m.sender_id,
          sender_username: senderName,
          body: m.body,
          file: fileMeta,
          voice_duration_sec: null,
          url: null,
          link_preview: null,
        });
      }
    } else if (fileMeta) {
      counts.files += 1;
      if ((tab === 'all' || tab === 'files') && withinCursor && matched.length < limit) {
        matched.push({
          id: `files-${m.id}`,
          message_id: m.id,
          kind: 'files',
          created_at: m.created_at,
          sender_id: m.sender_id,
          sender_username: senderName,
          body: m.body,
          file: fileMeta,
          voice_duration_sec: null,
          url: null,
          link_preview: null,
        });
      }
    }

    const urls = extractAllHttpUrls(m.body);
    if (urls.length > 0) {
      counts.links += urls.length;
      if ((tab === 'all' || tab === 'links') && withinCursor && matched.length < limit) {
        urls.forEach((url, idx) => {
          if (matched.length < limit) {
            matched.push({
              id: `links-${m.id}-${idx}`,
              message_id: m.id,
              kind: 'links',
              created_at: m.created_at,
              sender_id: m.sender_id,
              sender_username: senderName,
              body: m.body,
              file: null,
              voice_duration_sec: null,
              url,
              link_preview: idx === 0 && m.link_preview?.url === url ? m.link_preview : null,
            });
          }
        });
      }
    }
  }

  res.json({
    chat_id: chatId,
    tab,
    items: matched.slice(0, limit),
    counts,
    ...(postgresMode ? { truncated: scanTruncated } : {}),
  });
});

chatMediaRouter.post('/:chat_id/mute', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  const member = getChatMember(chatId, userId);
  if (!member) {
    res.status(404).json({ detail: 'Участник чата не найден' });
    return;
  }
  const nextMuted = req.body?.muted === undefined ? (member.muted ? 0 : 1) : (req.body.muted ? 1 : 0);
  const candidate: ChatMemberRecord = { ...member, muted: nextMuted };
  try {
    await persistChatMemberAsync(candidate);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  member.muted = nextMuted;
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  res.json({ chat_id: chatId, muted: nextMuted });
});

chatMediaRouter.post('/:chat_id/pin-chat', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  const member = getChatMember(chatId, userId);
  if (!member) {
    res.status(404).json({ detail: 'Участник чата не найден' });
    return;
  }
  const nextPinned = req.body?.pinned === undefined ? (member.is_pinned ? 0 : 1) : (req.body.pinned ? 1 : 0);
  const candidate: ChatMemberRecord = {
    ...member,
    is_pinned: nextPinned,
    pinned_at: nextPinned ? nowIso() : null,
  };
  try {
    await persistChatMemberAsync(candidate);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  member.is_pinned = candidate.is_pinned;
  member.pinned_at = candidate.pinned_at;
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  res.json({ chat_id: chatId, is_pinned: nextPinned, pinned_at: member.pinned_at });
});

chatMediaRouter.post('/:chat_id/invite', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatAdminAsync(chatId, userId, res))) return;

  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }
  if (chat.kind === 'direct') {
    res.status(400).json({ detail: 'Для личного чата нельзя создать ссылку-приглашение' });
    return;
  }
  if (chat.is_archived) {
    res.status(400).json({ detail: 'Нельзя создать приглашение для архивного чата' });
    return;
  }

  const rotate = Boolean(req.body?.rotate);
  if (!chat.invite_token || rotate) {
    let token = '';
    do {
      token = crypto.randomBytes(16).toString('base64url');
    } while (findChatByInviteToken(token));
    const candidate: ChatRecord = { ...chat, invite_token: token, updated_at: nowIso() };
    try {
      await persistChatAsync(candidate);
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      throw err;
    }
    Object.assign(chat, candidate);
    invalidateChatCache(chatId);
    schedulePersistenceFlush();
    logAction(userId, rotate ? 'invite_link_rotated' : 'invite_link_created', `chat_id=${chatId}`, getClientIp(req));
  }

  res.json({
    chat_id: chatId,
    invite_token: chat.invite_token,
    invite_path: `/?invite=${chat.invite_token}`,
  });
});

chatMediaRouter.delete('/:chat_id/invite', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatAdminAsync(chatId, userId, res))) return;

  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }
  const candidate: ChatRecord = { ...chat, invite_token: null, updated_at: nowIso() };
  try {
    await persistChatAsync(candidate);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  Object.assign(chat, candidate);
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  logAction(userId, 'invite_link_revoked', `chat_id=${chatId}`, getClientIp(req));
  res.json({ chat_id: chatId, invite_token: null, revoked: true });
});
