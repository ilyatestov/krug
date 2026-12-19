import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { getClientIp, requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { cacheGet, cacheSet, makeKey } from './cache.ts';
import {
  addChatMemberWithNotificationTx,
  createChatWithMembersTx,
  DatabasePersistenceError,
  deleteChatAsync,
  deleteChatMemberAsync,
  fetchUserByIdFromDb,
  hydrateChatsForUserFromDb,
  isDbPersistenceActive,
  persistChatAsync,
  persistChatMemberAsync,
} from './db/repository.ts';
import {
  cleanupTempFile,
  deleteFileRecordByAvatarPath,
  FileQuotaError,
  handleAvatarUploadFromRequest,
  uploadAvatarMiddleware,
} from './files.ts';
import { extractAllHttpUrls } from './linkPreview.ts';
import { logAction } from './logging.ts';
import { buildPollView } from './polls.ts';
import {
  addChatMember,
  db,
  deleteChatMessages,
  getChatMember,
  getChatMembers,
  getChatMessages,
  getUserChatIds,
  isChatMember,
  nowIso,
  removeAllChatMembers,
  removeChatMember,
  setChatAvatarPath,
  type ChatMemberRecord,
  type ChatRecord,
  type MessageRecord,
} from './store.ts';
import { dispatchWebhook } from './webhooks.ts';
import { broadcastChat } from './ws.ts';
import {
  buildChatMembersPayload,
  buildPinBroadcastPayload,
  buildPinnedMessagesList,
  ChatActionError,
  countUnreadMessages,
  createChatMessage,
  enrichMessage,
  ensureChatAdminAsync,
  ensureChatMemberAsync,
  extractMentionedUsernames,
  findChatByInviteToken,
  getChatPinnedIds,
  getChatRole,
  getLastChatPreview,
  getOrCreateDirectOrSavedChat,
  invalidateChatCache,
  isSavedMessagesChat,
  isSystemAdmin,
  MAX_MESSAGE_LENGTH,
  resolveChatTitleForViewer,
  sanitizeChatPublic,
  setChatPinnedIds,
  VALID_CHAT_KINDS,
  type CreateChatMessageInput,
} from './chatService.ts';
import { inviteRouter, searchRouter } from './discoveryRoutes.ts';
import { messageRouter } from './messageRoutes.ts';

export {
  buildPollView,
  ChatActionError,
  countUnreadMessages,
  createChatMessage,
  enrichMessage,
  extractMentionedUsernames,
  inviteRouter,
  MAX_MESSAGE_LENGTH,
  searchRouter,
  type CreateChatMessageInput,
};

export const chatRouter = Router();

// ---------------- Chat CRUD, Direct, Saved & Folders ----------------

chatRouter.post('/', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  try {
    const kind = String(req.body?.kind || 'group');
    if (!VALID_CHAT_KINDS.has(kind)) {
      res.status(400).json({ detail: 'kind должен быть direct, group, topic или channel' });
      return;
    }
    const title = req.body?.title ? sanitizeText(String(req.body.title)) : null;
    const description = req.body?.description ? sanitizeText(String(req.body.description)) : null;
    const topic = req.body?.topic ? sanitizeText(String(req.body.topic)) : null;
    const isPrivate = req.body?.is_private ? 1 : 0;
    const memberIds: number[] = Array.isArray(req.body?.member_ids) ? req.body.member_ids : [];

    const { chat } = await createChatWithMembersTx({
      kind,
      title,
      description,
      topic,
      isPrivate,
      userId,
      memberIds,
    });
    invalidateChatCache(chat.id);
    schedulePersistenceFlush(true);
    logAction(userId, 'chat_created', `chat_id=${chat.id}`, getClientIp(req));
    dispatchWebhook('chat_created', chat);
    res.json(sanitizeChatPublic(chat));
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка создания чата' });
  }
});

chatRouter.post('/saved', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  try {
    const chat = await getOrCreateDirectOrSavedChat(userId, userId, getClientIp(req));
    res.json({ ...sanitizeChatPublic(chat), is_saved: true });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: 'Не удалось открыть «Избранное»' });
  }
});

chatRouter.post('/direct', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const targetUserId = Number(req.body?.user_id);
  if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
    res.status(400).json({ detail: 'Укажите корректный user_id' });
    return;
  }
  try {
    const chat = await getOrCreateDirectOrSavedChat(userId, targetUserId, getClientIp(req));
    const members = getChatMembers(chat.id);
    const isSaved = isSavedMessagesChat(chat, members, userId);
    res.json({
      ...sanitizeChatPublic(chat),
      title: resolveChatTitleForViewer(chat, members, userId),
      is_saved: isSaved,
    });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: 'Не удалось открыть личный чат' });
  }
});

interface ChatListEntry {
  chat: ChatRecord;
  resolvedTitle: string | null;
  member: ChatMemberRecord | undefined;
  chatMembersList: ChatMemberRecord[];
}

chatRouter.get('/', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const page = Math.max(1, Number(req.query.page || 1));
  const perPage = Math.min(200, Math.max(1, Number(req.query.per_page || 50)));
  const archived = Number(req.query.archived || 0) ? 1 : 0;
  const sort = String(req.query.sort || 'recent');
  const q = req.query.q ? String(req.query.q).toLowerCase() : '';

  const cacheKey = `chatslist:${makeKey(userId, page, perPage, archived, sort, q)}`;
  const cached = cacheGet<unknown>(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }

  if (isDbPersistenceActive()) {
    await hydrateChatsForUserFromDb(userId);
  }

  const userChatIds = getUserChatIds(userId);
  const resolvedEntries: ChatListEntry[] = [];
  for (const cid of userChatIds) {
    const c = db.chats.get(cid);
    if (!c || c.is_archived !== archived) continue;
    const chatMembersList = getChatMembers(c.id);
    const resolvedTitle = resolveChatTitleForViewer(c, chatMembersList, userId);
    if (q && !(resolvedTitle || '').toLowerCase().includes(q)) continue;
    resolvedEntries.push({
      chat: c,
      resolvedTitle,
      member: getChatMember(c.id, userId),
      chatMembersList,
    });
  }

  const comparePrimary = (a: ChatListEntry, b: ChatListEntry): number => {
    if (sort === 'title') {
      return (a.resolvedTitle || '').localeCompare(b.resolvedTitle || '');
    }
    if (sort === 'created') {
      return b.chat.created_at.localeCompare(a.chat.created_at);
    }
    return (b.chat.updated_at || b.chat.created_at).localeCompare(a.chat.updated_at || a.chat.created_at);
  };

  resolvedEntries.sort((a, b) => {
    const pinA = a.member?.is_pinned ? 1 : 0;
    const pinB = b.member?.is_pinned ? 1 : 0;
    if (pinA !== pinB) return pinB - pinA;
    if (pinA === 1 && pinB === 1) {
      const pinDiff = (b.member?.pinned_at || '').localeCompare(a.member?.pinned_at || '');
      if (pinDiff !== 0) return pinDiff;
    }
    return comparePrimary(a, b);
  });

  const viewerIsAdmin = isSystemAdmin(userId);
  const total = resolvedEntries.length;
  const paged = resolvedEntries.slice((page - 1) * perPage, page * perPage).map(({ chat: c, resolvedTitle, member, chatMembersList }) => {
    let directPeer: {
      user_id: number;
      username: string;
      display_name: string | null;
      avatar_path: string | null;
      is_online: number;
      last_seen_at: string | null;
    } | null = null;
    if (c.kind === 'direct') {
      const peerMember = chatMembersList.find((m) => m.user_id !== userId) || chatMembersList[0];
      if (peerMember) {
        const pu = db.users.get(peerMember.user_id);
        const pp = db.presence.get(peerMember.user_id);
        const canSee = Boolean(pu?.privacy_online_visible) || peerMember.user_id === userId || viewerIsAdmin;
        directPeer = {
          user_id: peerMember.user_id,
          username: pu?.username || '',
          display_name: pu?.display_name || null,
          avatar_path: pu?.avatar_path || null,
          is_online: canSee ? (pp?.is_online || 0) : 0,
          last_seen_at: canSee ? (pp?.last_seen_at || pu?.last_login_at || null) : null,
        };
      }
    }
    return {
      chat: { ...sanitizeChatPublic(c), title: resolvedTitle },
      member_count: chatMembersList.length,
      is_saved: isSavedMessagesChat(c, chatMembersList, userId),
      muted: member?.muted || 0,
      is_pinned: member?.is_pinned || 0,
      pinned_at: member?.pinned_at || null,
      unread_count: countUnreadMessages(c.id, userId),
      last_message_preview: getLastChatPreview(c.id),
      direct_peer: directPeer,
    };
  });

  const payload = { items: paged, page, per_page: perPage, total };
  cacheSet(cacheKey, payload, 60);
  res.json(payload);
});

chatRouter.get('/:chat_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  const member = getChatMember(chatId, userId);
  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }

  const rawMembers = getChatMembers(chatId);
  const members = buildChatMembersPayload(chatId, userId, rawMembers);
  const myRole = member?.role ?? null;
  const canManageInvite =
    chat.kind !== 'direct' && (myRole === 'owner' || myRole === 'admin' || isSystemAdmin(userId));
  const { invite_token: rawInviteToken, ...publicChat } = chat;
  const pinnedIds = getChatPinnedIds(chat);
  const pinnedMessages = buildPinnedMessagesList(chat);
  const resolvedTitle = resolveChatTitleForViewer(chat, rawMembers, userId);

  res.json({
    ...publicChat,
    title: resolvedTitle,
    ...(canManageInvite ? { invite_token: rawInviteToken || null } : {}),
    is_saved: isSavedMessagesChat(chat, rawMembers, userId),
    members,
    pinned_message_id: pinnedIds[0] ?? null,
    pinned_message_ids: pinnedIds,
    pinned_message: pinnedMessages[0] ?? null,
    pinned_messages: pinnedMessages,
    my_role: myRole,
    muted: member?.muted || 0,
    is_pinned: member?.is_pinned || 0,
    pinned_at: member?.pinned_at || null,
    last_read_at: member?.last_read_at || null,
  });
});

chatRouter.put('/:chat_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatAdminAsync(chatId, userId, res))) return;

  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }

  try {
    const candidate: ChatRecord = { ...chat, updated_at: nowIso() };
    if (req.body?.title !== undefined) candidate.title = req.body.title ? sanitizeText(String(req.body.title)) : null;
    if (req.body?.description !== undefined) candidate.description = req.body.description ? sanitizeText(String(req.body.description)) : null;
    if (req.body?.topic !== undefined) candidate.topic = req.body.topic ? sanitizeText(String(req.body.topic)) : null;
    if (req.body?.is_private !== undefined) candidate.is_private = req.body.is_private ? 1 : 0;
    if (req.body?.is_archived !== undefined) candidate.is_archived = req.body.is_archived ? 1 : 0;
    await persistChatAsync(candidate);
    Object.assign(chat, candidate);
    invalidateChatCache(chatId);
    schedulePersistenceFlush();
    logAction(userId, 'chat_updated', `chat_id=${chatId}`, getClientIp(req));
    res.json(sanitizeChatPublic(chat));
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка обновления' });
  }
});

chatRouter.delete('/:chat_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatAdminAsync(chatId, userId, res))) return;

  try {
    await deleteChatAsync(chatId);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }

  const existingChat = db.chats.get(chatId);
  const oldAvatarPath = existingChat?.avatar_path;
  if (existingChat) {
    setChatAvatarPath(existingChat, null);
  }
  db.chats.delete(chatId);
  deleteFileRecordByAvatarPath(oldAvatarPath);
  removeAllChatMembers(chatId);
  deleteChatMessages(chatId);
  invalidateChatCache(chatId);
  schedulePersistenceFlush(true);
  logAction(userId, 'chat_deleted', `chat_id=${chatId}`, getClientIp(req));
  res.json({ message: 'Чат удален' });
});

chatRouter.post('/:chat_id/archive', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!(await ensureChatAdminAsync(chatId, req.userId!, res))) return;
  const chat = db.chats.get(chatId);
  if (chat) {
    const candidate: ChatRecord = { ...chat, is_archived: 1, updated_at: nowIso() };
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
  }
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  res.json({ message: 'Чат архивирован' });
});

chatRouter.post('/:chat_id/unarchive', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!(await ensureChatAdminAsync(chatId, req.userId!, res))) return;
  const chat = db.chats.get(chatId);
  if (chat) {
    const candidate: ChatRecord = { ...chat, is_archived: 0, updated_at: nowIso() };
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
  }
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  res.json({ message: 'Чат восстановлен из архива' });
});

// ---------------- Pins, Avatars, Media, Mute & Invites ----------------

chatRouter.post('/:chat_id/pin', requireUser, async (req: AuthenticatedRequest, res: Response) => {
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

chatRouter.post(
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
      deleteFileRecordByAvatarPath(oldPath);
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

chatRouter.delete('/:chat_id/avatar', requireUser, async (req: AuthenticatedRequest, res: Response) => {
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
  deleteFileRecordByAvatarPath(oldPath);
  invalidateChatCache(chatId);
  schedulePersistenceFlush(true);
  broadcastChat(chatId, { event: 'chat_updated', chat_id: chatId, chat: sanitizeChatPublic(chat) }, 0);
  logAction(userId, 'chat_avatar_deleted', `chat_id=${chatId}`, getClientIp(req));
  res.json({ chat_id: chatId, avatar_path: null });
});

chatRouter.get('/:chat_id/media', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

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

  const getSenderName = (senderId: number) => {
    const sender = db.users.get(senderId);
    return sender ? sender.display_name || sender.username : null;
  };

  const list = getChatMessages(chatId);
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m.is_deleted) continue;
    const withinCursor = beforeId === null || m.id < beforeId;
    const file = m.file_id ? db.files.get(m.file_id) : undefined;
    const getFileMeta = () =>
      file ? { id: file.id, filename: file.filename, mime_type: file.mime_type, size: file.size } : null;

    if (m.msg_type === 'voice') {
      counts.voice += 1;
      if ((tab === 'all' || tab === 'voice') && withinCursor && matched.length < limit) {
        matched.push({
          id: `voice-${m.id}`,
          message_id: m.id,
          kind: 'voice',
          created_at: m.created_at,
          sender_id: m.sender_id,
          sender_username: getSenderName(m.sender_id),
          body: m.body,
          file: getFileMeta(),
          voice_duration_sec: m.voice_duration_sec ?? null,
          url: null,
          link_preview: null,
        });
      }
    } else if (file && isImageFile(file.mime_type, file.filename)) {
      counts.media += 1;
      if ((tab === 'all' || tab === 'media') && withinCursor && matched.length < limit) {
        matched.push({
          id: `media-${m.id}`,
          message_id: m.id,
          kind: 'media',
          created_at: m.created_at,
          sender_id: m.sender_id,
          sender_username: getSenderName(m.sender_id),
          body: m.body,
          file: getFileMeta(),
          voice_duration_sec: null,
          url: null,
          link_preview: null,
        });
      }
    } else if (file) {
      counts.files += 1;
      if ((tab === 'all' || tab === 'files') && withinCursor && matched.length < limit) {
        matched.push({
          id: `files-${m.id}`,
          message_id: m.id,
          kind: 'files',
          created_at: m.created_at,
          sender_id: m.sender_id,
          sender_username: getSenderName(m.sender_id),
          body: m.body,
          file: getFileMeta(),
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
        const senderName = getSenderName(m.sender_id);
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
  });
});

chatRouter.post('/:chat_id/mute', requireUser, async (req: AuthenticatedRequest, res: Response) => {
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

chatRouter.post('/:chat_id/pin-chat', requireUser, async (req: AuthenticatedRequest, res: Response) => {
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

chatRouter.post('/:chat_id/invite', requireUser, async (req: AuthenticatedRequest, res: Response) => {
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

chatRouter.delete('/:chat_id/invite', requireUser, async (req: AuthenticatedRequest, res: Response) => {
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

// ---------------- Members Management ----------------

chatRouter.get('/:chat_id/members', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const viewerId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, viewerId, res))) return;
  const viewerIsAdmin = isSystemAdmin(viewerId);
  const members = getChatMembers(chatId).map((m) => {
    const u = db.users.get(m.user_id);
    const p = db.presence.get(m.user_id);
    const canSeePresence = m.user_id === viewerId || viewerIsAdmin || Boolean(u?.privacy_online_visible);
    return {
      user_id: m.user_id,
      role: m.role,
      joined_at: m.joined_at,
      last_read_at: m.last_read_at,
      username: u?.username || '',
      display_name: u?.display_name || null,
      avatar_path: u?.avatar_path || null,
      is_online: canSeePresence ? (p?.is_online || 0) : 0,
      last_seen_at: canSeePresence ? (p?.last_seen_at || u?.last_login_at || null) : null,
    };
  });
  res.json(members);
});

chatRouter.post('/:chat_id/members', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!(await ensureChatAdminAsync(chatId, req.userId!, res))) return;
  const targetUserId = Number(req.body?.user_id);
  const role = req.body?.role === 'admin' ? 'admin' : 'member';
  const target = db.users.get(targetUserId) || (await fetchUserByIdFromDb(targetUserId));
  if (!target || !target.is_active) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  if (!isChatMember(chatId, targetUserId)) {
    const now = nowIso();
    const m: ChatMemberRecord = {
      chat_id: chatId,
      user_id: targetUserId,
      role,
      joined_at: now,
      last_read_at: null,
    };
    try {
      await addChatMemberWithNotificationTx({
        member: m,
        notifDraft: {
          userId: targetUserId,
          type: 'member_added',
          chatId,
          text: `Вы добавлены в чат #${chatId}`,
          now,
        },
      });
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      throw err;
    }
    invalidateChatCache(chatId);
    schedulePersistenceFlush();
    logAction(req.userId!, 'member_added', `chat_id=${chatId} user=${targetUserId}`, getClientIp(req));
    dispatchWebhook('member_added', { chat_id: chatId, user_id: targetUserId });
  }
  res.json({ message: 'Участник успешно добавлен' });
});

chatRouter.put('/:chat_id/members/:target_user_id/role', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const targetUserId = Number(req.params.target_user_id);
  if (!(await ensureChatAdminAsync(chatId, req.userId!, res))) return;
  const role = String(req.query.role || req.body?.role || '');
  if (!['admin', 'member'].includes(role)) {
    res.status(400).json({ detail: 'Роль: admin или member' });
    return;
  }
  const member = getChatMember(chatId, targetUserId);
  if (!member || member.role === 'owner') {
    res.status(404).json({ detail: 'Участник не найден' });
    return;
  }
  const candidate: ChatMemberRecord = { ...member, role };
  try {
    await persistChatMemberAsync(candidate);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  member.role = role;
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  logAction(req.userId!, 'member_role_changed', `chat_id=${chatId} user=${targetUserId} role=${role}`, getClientIp(req));
  res.json({ message: 'Роль обновлена' });
});

chatRouter.delete('/:chat_id/members/:target_user_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const targetUserId = Number(req.params.target_user_id);
  const userId = req.userId!;
  if (targetUserId !== userId) {
    if (!(await ensureChatAdminAsync(chatId, userId, res))) return;
  } else {
    if (!(await ensureChatMemberAsync(chatId, userId, res))) return;
  }
  if (getChatRole(chatId, targetUserId) === 'owner') {
    res.status(400).json({ detail: 'Владелец не может быть удален из чата' });
    return;
  }
  try {
    await deleteChatMemberAsync(chatId, targetUserId);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  removeChatMember(chatId, targetUserId);
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  logAction(userId, 'member_removed', `chat_id=${chatId} user=${targetUserId}`, getClientIp(req));
  res.json({ message: 'Участник удален' });
});

// ---------------- Messages, Polls, Reactions & Forwarding ----------------

chatRouter.use(messageRouter);
