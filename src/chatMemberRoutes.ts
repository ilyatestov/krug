import { Router, type Response } from 'express';
import { getClientIp, requireUser, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import {
  addChatMemberWithNotificationTx,
  DatabasePersistenceError,
  deleteChatMemberWithAccessTx,
  fetchChatAndMembersFromDb,
  fetchUserByIdFromDb,
  isDbPersistenceActive,
  persistChatMemberAsync,
  isChatMemberFromDb,
  updateChatMemberRoleAsync,
} from './db/repository.ts';
import { logAction } from './logging.ts';
import {
  db,
  getChatMember,
  getChatMembers,
  isChatMember,
  nowIso,
  removeChatMember,
  type ChatMemberRecord,
} from './store.ts';
import { dispatchWebhook } from './webhooks.ts';
import {
  ensureChatAdminAsync,
  ensureChatMemberAsync,
  getChatRole,
  invalidateChatCache,
  isSystemAdmin,
} from './chatService.ts';

export const chatMemberRouter = Router();

chatMemberRouter.get('/:chat_id/members', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const viewerId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, viewerId, res))) return;
  if (isDbPersistenceActive()) {
    const refreshed = await fetchChatAndMembersFromDb(chatId);
    if (!refreshed) {
      res.status(503).json({ detail: 'Не удалось получить актуальный состав участников чата' });
      return;
    }
  }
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

chatMemberRouter.post('/:chat_id/members', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!(await ensureChatAdminAsync(chatId, req.userId!, res))) return;
  const targetUserId = Number(req.body?.user_id);
  const role = req.body?.role === 'admin' ? 'admin' : 'member';
  const target = db.users.get(targetUserId) || (await fetchUserByIdFromDb(targetUserId));
  if (!target || !target.is_active) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  let alreadyMember: boolean;
  try {
    alreadyMember = (await isChatMemberFromDb(chatId, targetUserId)) ?? isChatMember(chatId, targetUserId);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  if (!alreadyMember) {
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

chatMemberRouter.put('/:chat_id/members/:target_user_id/role', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const targetUserId = Number(req.params.target_user_id);
  if (!(await ensureChatAdminAsync(chatId, req.userId!, res))) return;
  const role = String(req.query.role || req.body?.role || '');
  if (!['admin', 'member'].includes(role)) {
    res.status(400).json({ detail: 'Роль: admin или member' });
    return;
  }
  let updatedFromDatabase: boolean | null;
  try {
    updatedFromDatabase = await updateChatMemberRoleAsync(chatId, targetUserId, role as 'admin' | 'member');
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  if (updatedFromDatabase === false) {
    res.status(404).json({ detail: 'Участник не найден' });
    return;
  }
  if (updatedFromDatabase === null) {
    const member = getChatMember(chatId, targetUserId);
    if (!member || member.role === 'owner') {
      res.status(404).json({ detail: 'Участник не найден' });
      return;
    }
    const candidate: ChatMemberRecord = { ...member, role: role as 'admin' | 'member' };
    try {
      await persistChatMemberAsync(candidate);
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      throw err;
    }
    member.role = role as 'admin' | 'member';
  }
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  logAction(req.userId!, 'member_role_changed', `chat_id=${chatId} user=${targetUserId} role=${role}`, getClientIp(req));
  res.json({ message: 'Роль обновлена' });
});

chatMemberRouter.delete('/:chat_id/members/:target_user_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const targetUserId = Number(req.params.target_user_id);
  const userId = req.userId!;
  if (targetUserId !== userId) {
    if (!(await ensureChatAdminAsync(chatId, userId, res))) return;
  } else {
    if (!(await ensureChatMemberAsync(chatId, userId, res))) return;
  }
  try {
    if (isDbPersistenceActive()) {
      const removed = await deleteChatMemberWithAccessTx(chatId, userId, targetUserId);
      if (!removed) {
        res.status(404).json({ detail: 'Участник не найден' });
        return;
      }
    } else {
      if (getChatRole(chatId, targetUserId) === 'owner') {
        res.status(400).json({ detail: 'Владелец не может быть удален из чата' });
        return;
      }
      removeChatMember(chatId, targetUserId);
    }
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  logAction(userId, 'member_removed', `chat_id=${chatId} user=${targetUserId}`, getClientIp(req));
  res.json({ message: 'Участник удален' });
});
