import { Router, type Response } from 'express';
import { getClientIp, requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { cacheGet, cacheSet, makeKey } from './cache.ts';
import {
  createChatWithMembersTx,
  DatabasePersistenceError,
  deleteChatAsync,
  fetchChatAndMembersFromDb,
  hydrateChatsForUserFromDb,
  isDbPersistenceActive,
  listUserChatIdsFromDb,
  persistChatAsync,
} from './db/repository.ts';
import { deleteFileRecordByAvatarPath } from './files.ts';
import { logAction } from './logging.ts';
import { buildPollView } from './polls.ts';
import {
  db,
  deleteChatMessages,
  getChatMember,
  getChatMembers,
  getUserChatIds,
  nowIso,
  removeAllChatMembers,
  setChatAvatarPath,
  type ChatMemberRecord,
  type ChatRecord,
} from './store.ts';
import { dispatchWebhook } from './webhooks.ts';
import {
  buildChatMembersPayload,
  buildPinnedMessagesList,
  ChatActionError,
  countUnreadMessages,
  createChatMessage,
  enrichMessage,
  ensureChatAdminAsync,
  ensureChatMemberAsync,
  extractMentionedUsernames,
  getChatPinnedIds,
  getLastChatPreview,
  getOrCreateDirectOrSavedChat,
  invalidateChatCache,
  isSavedMessagesChat,
  isSystemAdmin,
  MAX_MESSAGE_LENGTH,
  resolveChatTitleForViewer,
  sanitizeChatPublic,
  VALID_CHAT_KINDS,
  type CreateChatMessageInput,
} from './chatService.ts';
import { chatMediaRouter } from './chatMediaRoutes.ts';
import { chatMemberRouter } from './chatMemberRoutes.ts';
import { inviteRouter, searchRouter } from './discoveryRoutes.ts';
import { messageRouter } from './messageRoutes.ts';
import { draftsRouter } from './drafts.ts';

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
chatRouter.use(draftsRouter);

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
  const authoritativeDb = isDbPersistenceActive();
  if (!authoritativeDb) {
    const cached = cacheGet<unknown>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
  }

  let userChatIds: Set<number>;
  if (authoritativeDb) {
    try {
      const authoritativeIds = await listUserChatIdsFromDb(userId);
      if (authoritativeIds !== null) {
        // Do not trust a cached list or cached membership when PostgreSQL is authoritative.
        // Hydrate only chats the user currently belongs to according to the database.
        const loadedChats = await Promise.all(
          authoritativeIds.map((chatId) => fetchChatAndMembersFromDb(chatId))
        );
        userChatIds = new Set(authoritativeIds.filter((_, index) => Boolean(loadedChats[index])));
      } else {
        // Preserve the custom/standalone backend path.
        await hydrateChatsForUserFromDb(userId);
        userChatIds = getUserChatIds(userId);
      }
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      throw err;
    }
  } else {
    userChatIds = getUserChatIds(userId);
  }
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
  if (!authoritativeDb) cacheSet(cacheKey, payload, 60);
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

// ---------------- Pins, Avatars, Media, Mute, Invites & Members ----------------

chatRouter.use(chatMediaRouter);
chatRouter.use(chatMemberRouter);

// ---------------- Messages, Polls, Reactions & Forwarding ----------------

chatRouter.use(messageRouter);
