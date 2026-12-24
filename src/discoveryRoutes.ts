import { Router, type Response } from 'express';
import { getClientIp, requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import {
  addChatMemberWithNotificationTx,
  areAuthoritativePostgresReadsEnabled,
  DatabasePersistenceError,
  ensureSendersLoadedFromDb,
  findChatByInviteTokenFromDb,
  fetchChatAndMembersFromDb,
  isDbPersistenceActive,
  listUserChatIdsFromDb,
  searchGlobalMessagesInDb,
} from './db/repository.ts';
import { logAction } from './logging.ts';
import {
  db,
  getChatMember,
  getChatMembers,
  getChatMessages,
  getUserChatIds,
  isChatMember,
  nowIso,
  type ChatMemberRecord,
  type ChatRecord,
  type MessageRecord,
} from './store.ts';
import { dispatchWebhook } from './webhooks.ts';
import {
  findChatByInviteToken,
  invalidateChatCache,
  isSavedMessagesChat,
  isSystemAdmin,
  isValidInviteTokenSyntax,
  resolveChatTitleForViewer,
  sanitizeChatPublic,
} from './chatService.ts';

export const inviteRouter = Router();
export const searchRouter = Router();

inviteRouter.get('/:token', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const token = String(req.params.token || '').trim();
  if (!isValidInviteTokenSyntax(token)) {
    res.status(404).json({ detail: 'Пригласительная ссылка недействительна или устарела' });
    return;
  }
  let chat: ChatRecord;
  let memberCount: number;
  let alreadyMember: boolean;
  try {
    const authoritativeInvite = await findChatByInviteTokenFromDb(token, req.userId!);
    if (authoritativeInvite !== undefined) {
      if (!authoritativeInvite) {
        res.status(404).json({ detail: 'Пригласительная ссылка недействительна или устарела' });
        return;
      }
      ({ chat, memberCount, alreadyMember } = authoritativeInvite);
    } else {
      const cachedChat = findChatByInviteToken(token);
      if (!cachedChat || cachedChat.kind === 'direct' || cachedChat.is_archived) {
        res.status(404).json({ detail: 'Пригласительная ссылка недействительна или устарела' });
        return;
      }
      chat = cachedChat;
      memberCount = getChatMembers(chat.id).length;
      alreadyMember = isChatMember(chat.id, req.userId!);
    }
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  res.json({
    chat: sanitizeChatPublic(chat),
    member_count: memberCount,
    already_member: alreadyMember,
  });
});

inviteRouter.post('/:token/join', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const token = String(req.params.token || '').trim();
  if (!isValidInviteTokenSyntax(token)) {
    res.status(404).json({ detail: 'Пригласительная ссылка недействительна или устарела' });
    return;
  }

  let chat;
  let already: boolean;
  try {
    const authoritativeInvite = await findChatByInviteTokenFromDb(token, userId);
    if (authoritativeInvite !== undefined) {
      if (!authoritativeInvite) {
        res.status(404).json({ detail: 'Пригласительная ссылка недействительна или устарела' });
        return;
      }
      chat = authoritativeInvite.chat;
      already = authoritativeInvite.alreadyMember;
    } else {
      const cachedChat = findChatByInviteToken(token);
      if (!cachedChat || cachedChat.kind === 'direct' || cachedChat.is_archived) {
        res.status(404).json({ detail: 'Пригласительная ссылка недействительна или устарела' });
        return;
      }
      chat = cachedChat;
      already = isChatMember(chat.id, userId);
    }
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }

  if (!already) {
    const now = nowIso();
    const member: ChatMemberRecord = {
      chat_id: chat.id,
      user_id: userId,
      role: 'member',
      joined_at: now,
      last_read_at: null,
    };
    try {
      await addChatMemberWithNotificationTx({ member });
      invalidateChatCache(chat.id);
      schedulePersistenceFlush(true);
      logAction(userId, 'chat_joined_by_invite', `chat_id=${chat.id}`, getClientIp(req));
      dispatchWebhook('member_added', { chat_id: chat.id, user_id: userId, via: 'invite' });
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      res.status(500).json({ detail: 'Ошибка вступления в чат' });
      return;
    }
  }

  res.json({
    joined: !already,
    already_member: already,
    chat: sanitizeChatPublic(chat),
  });
});

searchRouter.get('/', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const rawQuery = String(req.query.q || req.query.query || '').trim();
  const query = sanitizeText(rawQuery).slice(0, 120);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit || 20)));
  if (!query) {
    res.json({ query: '', chats: [], messages: [], users: [] });
    return;
  }

  const qLower = query.toLowerCase();
  let userChatIds: number[];
  try {
    const databaseChatIds = await listUserChatIdsFromDb(userId);
    userChatIds = databaseChatIds ?? Array.from(getUserChatIds(userId));
  } catch (error) {
    if (error instanceof DatabasePersistenceError) {
      res.status(error.statusCode).json({ detail: 'Не удалось проверить доступ к чатам' });
      return;
    }
    throw error;
  }

  const accessibleChatIds: number[] = [];
  const cachedChatTitles = new Map<number, string | null>();
  const matchedChats: Array<{
    id: number;
    kind: string;
    title: string | null;
    topic: string | null;
    avatar_path: string | null;
    is_saved: boolean;
    member_count: number;
    is_pinned: number;
  }> = [];

  for (const cid of userChatIds) {
    if (isDbPersistenceActive() && !db.chats.has(cid)) await fetchChatAndMembersFromDb(cid);
    const c = db.chats.get(cid);
    if (!c || c.is_archived) continue;
    accessibleChatIds.push(cid);
    const membersList = getChatMembers(cid);
    const peerUser =
      c.kind === 'direct'
        ? db.users.get((membersList.find((m) => m.user_id !== userId) || membersList[0])?.user_id || 0)
        : undefined;
    const resolvedTitle = resolveChatTitleForViewer(c, membersList, userId);
    cachedChatTitles.set(cid, resolvedTitle);
    const haystack = [resolvedTitle, c.title, c.topic, c.description, peerUser?.username, peerUser?.display_name]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (haystack.includes(qLower)) {
      const me = getChatMember(cid, userId);
      matchedChats.push({
        id: c.id,
        kind: c.kind,
        title: resolvedTitle,
        topic: c.topic,
        avatar_path: c.kind === 'direct' ? (peerUser?.avatar_path || null) : (c.avatar_path || null),
        is_saved: isSavedMessagesChat(c, membersList, userId),
        member_count: membersList.length,
        is_pinned: me?.is_pinned || 0,
      });
    }
  }
  matchedChats.sort((a, b) => b.is_pinned - a.is_pinned || b.id - a.id);

  const matchedMsgMap = new Map<number, MessageRecord>();
  const accessibleSet = new Set(accessibleChatIds);

  const authoritativeReads = areAuthoritativePostgresReadsEnabled();
  if (authoritativeReads && accessibleChatIds.length > 0) {
    try {
      const dbMessages = await searchGlobalMessagesInDb(accessibleChatIds, query, limit);
      await ensureSendersLoadedFromDb(dbMessages.map((message) => message.sender_id));
      for (const message of dbMessages) {
        if (!message.is_deleted && accessibleSet.has(message.chat_id)) {
          matchedMsgMap.set(message.id, message);
        }
      }
    } catch (error) {
      res.status(error instanceof DatabasePersistenceError ? error.statusCode : 503)
        .json({ detail: 'Не удалось выполнить поиск по сообщениям' });
      return;
    }
  } else if (!authoritativeReads) {
    for (const cid of accessibleChatIds) {
      const list = getChatMessages(cid);
      for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (m.is_deleted) continue;
        if (m.body.toLowerCase().includes(qLower)) {
          matchedMsgMap.set(m.id, m);
        }
      }
    }
  }

  const matchedMessages = Array.from(matchedMsgMap.values())
    .sort((a, b) => b.id - a.id)
    .slice(0, limit)
    .map((m) => {
      const sender = db.users.get(m.sender_id);
      const chatTitle = cachedChatTitles.get(m.chat_id) ?? null;
      return {
        id: m.id,
        chat_id: m.chat_id,
        chat_title: chatTitle || `Чат #${m.chat_id}`,
        sender_id: m.sender_id,
        sender_username: sender ? sender.display_name || sender.username : null,
        body: m.body.slice(0, 220),
        msg_type: m.msg_type,
        created_at: m.created_at,
      };
    });

  const viewerIsAdmin = isSystemAdmin(userId);
  const matchedUsers: Array<{
    id: number;
    username: string;
    display_name: string | null;
    avatar_path: string | null;
    role: string;
    is_online: number | null;
  }> = [];
  for (const u of db.users.values()) {
    if (!u.is_active) continue;
    const uname = (u.username || '').toLowerCase();
    const dname = (u.display_name || '').toLowerCase();
    if (!uname.includes(qLower) && !dname.includes(qLower)) continue;
    const canSeePresence = u.id === userId || viewerIsAdmin || Boolean(u.privacy_online_visible);
    const p = db.presence.get(u.id);
    matchedUsers.push({
      id: u.id,
      username: u.username,
      display_name: u.display_name,
      avatar_path: u.avatar_path || null,
      role: u.role,
      is_online: canSeePresence ? (p?.is_online || 0) : null,
    });
    if (matchedUsers.length >= 15) break;
  }

  res.json({
    query,
    chats: matchedChats.slice(0, limit),
    messages: matchedMessages,
    users: matchedUsers,
  });
});
