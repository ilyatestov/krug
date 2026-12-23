import { Router, type Response } from 'express';
import {
  destroyUserSessionsAsync,
  getClientIp,
  requireAdmin,
  requireUser,
  revokeSessionRecordByIdAsync,
  sanitizeText,
  tokenHash,
  validateEmail,
  type AuthenticatedRequest,
} from './auth.ts';
import {
  countActiveAdmins,
  getRbacMatrixPayload,
  isValidRole,
  requirePermission,
} from './rbac.ts';
import {
  encryptBackupEnvelope,
  exportStoreSnapshotAsync,
  listBackupSnapshots,
  loadBackupSnapshotFromDisk,
  restoreStoreSnapshotAsync,
  saveBackupSnapshotToDiskAsync,
  schedulePersistenceFlush,
} from './backup.ts';
import { cacheClear, cacheDeleteByPrefix, flushWriteBehind } from './cache.ts';
import {
  addGroupMemberAsync,
  blockUserTx,
  createUserGroupTx,
  DatabasePersistenceError,
  deleteGroupMemberAsync,
  fetchUserByIdFromDb,
  isDbPersistenceActive,
  markNotificationsReadTx,
  persistUserAsync,
  queryAuditLogFromDb,
} from './db/repository.ts';
import { logAction, readRecentLogLines, recentAudit } from './logging.ts';
import {
  cleanupTempFile,
  deleteFileRecordByAvatarPathAsync,
  FileQuotaError,
  handleAvatarUploadFromRequest,
  uploadAvatarMiddleware,
} from './files.ts';
import { getSmtpDeliveryHistory } from './mailer.ts';
import {
  db,
  getGroupMemberCount,
  getUnreadNotificationCount,
  getUserChatIds,
  getUserNotifications,
  isGroupMember,
  nowIso,
  removeGroupMemberRecord,
  setUserAvatarPath,
} from './store.ts';
import { broadcastChat, disconnectRealtimeSessions } from './ws.ts';

export const usersRouter = Router();

usersRouter.get('/users', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const q = String(req.query.q || '').toLowerCase();
  const list = Array.from(db.users.values())
    .filter((u) => u.is_active && (!q || u.username.toLowerCase().includes(q) || (u.display_name || '').toLowerCase().includes(q)))
    .slice(0, 50)
    .map((u) => {
      const p = db.presence.get(u.id);
      const canSee = Boolean(u.privacy_online_visible);
      return {
        id: u.id,
        username: u.username,
        display_name: u.display_name,
        avatar_path: u.avatar_path || null,
        role: u.role,
        is_online: canSee ? Boolean(p?.is_online) : false,
        last_seen_at: canSee ? (p?.last_seen_at || u.last_login_at || null) : null,
      };
    });
  res.json({ users: list });
});

usersRouter.put('/users/me/profile', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const user = db.users.get(req.userId!);
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  try {
    let changed = false;
    let displayNameChanged = false;
    const candidate = { ...user };
    if (req.body?.display_name !== undefined) {
      candidate.display_name = req.body.display_name ? sanitizeText(String(req.body.display_name)) : null;
      changed = true;
      displayNameChanged = true;
    }
    if (req.body?.bio !== undefined) {
      candidate.bio = req.body.bio ? sanitizeText(String(req.body.bio)) : null;
      changed = true;
    }
    if (req.body?.email !== undefined) {
      candidate.email = req.body.email ? validateEmail(String(req.body.email)) : null;
      changed = true;
    }
    if (req.body?.phone !== undefined) {
      candidate.phone = req.body.phone ? sanitizeText(String(req.body.phone)) : null;
      changed = true;
    }
    if (!changed) {
      res.status(400).json({ detail: 'Нет данных для обновления' });
      return;
    }
    await persistUserAsync(candidate);
    Object.assign(user, candidate);
    if (displayNameChanged) {
      cacheDeleteByPrefix('chatslist:');
      for (const cid of getUserChatIds(user.id)) {
        cacheDeleteByPrefix(`chat:${cid}:`);
        broadcastChat(
          cid,
          { event: 'user_updated', user_id: user.id, avatar_path: user.avatar_path || null, display_name: user.display_name },
          0
        );
      }
    }
    schedulePersistenceFlush();
    logAction(user.id, 'profile_updated', '', getClientIp(req));
    res.json({
      message: 'Профиль обновлен',
      display_name: user.display_name,
      avatar_path: user.avatar_path || null,
      bio: user.bio,
      email: user.email,
      phone: user.phone,
    });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка обновления профиля' });
  }
});

usersRouter.post(
  '/users/me/avatar',
  requireUser,
  uploadAvatarMiddleware,
  async (req: AuthenticatedRequest, res: Response) => {
    const user = db.users.get(req.userId!);
    if (!user) {
      cleanupTempFile(req.file?.path);
      res.status(404).json({ detail: 'Пользователь не найден' });
      return;
    }

    try {
      const stored = await handleAvatarUploadFromRequest(req, user.id, null);
      if (!stored) {
        res.status(400).json({ detail: 'Файл изображения не передан' });
        return;
      }

      const oldPath = user.avatar_path;
      const candidate = { ...user, avatar_path: stored.avatar_path };
      await persistUserAsync(candidate);
      setUserAvatarPath(user, stored.avatar_path);
      try {
        await deleteFileRecordByAvatarPathAsync(oldPath);
      } catch (cleanupError) {
        console.error('[avatar-cleanup] deferred after avatar update', cleanupError);
      }
      schedulePersistenceFlush(true);
      logAction(user.id, 'avatar_updated', `file_id=${stored.id}`, getClientIp(req));
      cacheDeleteByPrefix('chatslist:');
      for (const cid of getUserChatIds(user.id)) {
        cacheDeleteByPrefix(`chat:${cid}:`);
        broadcastChat(
          cid,
          { event: 'user_updated', user_id: user.id, avatar_path: user.avatar_path, display_name: user.display_name },
          0
        );
      }
      res.json({ message: 'Аватар обновлен', avatar_path: user.avatar_path });
    } catch (err) {
      const status =
        err instanceof DatabasePersistenceError || err instanceof FileQuotaError ? err.statusCode : 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Ошибка загрузки аватара' });
    } finally {
      cleanupTempFile(req.file?.path);
    }
  }
);

usersRouter.delete('/users/me/avatar', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const user = db.users.get(req.userId!);
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  const oldPath = user.avatar_path;
  const candidate = { ...user, avatar_path: null };
  try {
    await persistUserAsync(candidate);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  setUserAvatarPath(user, null);
  try {
        await deleteFileRecordByAvatarPathAsync(oldPath);
      } catch (cleanupError) {
        console.error('[avatar-cleanup] deferred after avatar update', cleanupError);
      }
  schedulePersistenceFlush(true);
  logAction(user.id, 'avatar_deleted', '', getClientIp(req));
  cacheDeleteByPrefix('chatslist:');
  for (const cid of getUserChatIds(user.id)) {
    cacheDeleteByPrefix(`chat:${cid}:`);
    broadcastChat(
      cid,
      { event: 'user_updated', user_id: user.id, avatar_path: null, display_name: user.display_name },
      0
    );
  }
  res.json({ message: 'Аватар удален', avatar_path: null });
});

usersRouter.put('/users/me/privacy', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const user = db.users.get(req.userId!);
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  const candidate = { ...user };
  const showEmail = req.body?.show_email ?? req.body?.privacy_show_email;
  const showPhone = req.body?.show_phone ?? req.body?.privacy_show_phone;
  const onlineVisible = req.body?.online_visible ?? req.body?.privacy_online_visible;
  if (showEmail !== undefined) candidate.privacy_show_email = showEmail ? 1 : 0;
  if (showPhone !== undefined) candidate.privacy_show_phone = showPhone ? 1 : 0;
  if (onlineVisible !== undefined) candidate.privacy_online_visible = onlineVisible ? 1 : 0;
  try {
    await persistUserAsync(candidate);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  Object.assign(user, candidate);
  schedulePersistenceFlush();
  res.json({ message: 'Настройки приватности сохранены' });
});

usersRouter.put('/users/me/notifications', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const user = db.users.get(req.userId!);
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  const candidate = { ...user };
  if (req.body?.enabled !== undefined) candidate.notify_enabled = req.body.enabled ? 1 : 0;
  if (req.body?.push !== undefined) candidate.notify_push = req.body.push ? 1 : 0;
  if (req.body?.email !== undefined) candidate.notify_email = req.body.email ? 1 : 0;
  try {
    await persistUserAsync(candidate);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  Object.assign(user, candidate);
  schedulePersistenceFlush();
  res.json({ message: 'Настройки уведомлений сохранены' });
});

usersRouter.put('/users/me/theme', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const theme = String(req.body?.theme || '');
  if (!['light', 'dark', 'system'].includes(theme)) {
    res.status(400).json({ detail: 'Тема: light, dark или system' });
    return;
  }
  const user = db.users.get(req.userId!);
  if (user) {
    const candidate = { ...user, theme };
    try {
      await persistUserAsync(candidate);
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      throw err;
    }
    user.theme = theme;
    schedulePersistenceFlush();
  }
  res.json({ message: `Тема изменена на ${theme}` });
});

usersRouter.get('/users/me/notifications', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const unreadOnly = Number(req.query.unread_only || 0) === 1;
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));

  const mine = getUserNotifications(userId);
  const unread = getUnreadNotificationCount(userId);
  const result: typeof mine = [];
  for (let i = mine.length - 1; i >= 0 && result.length < limit; i--) {
    const item = mine[i];
    if (unreadOnly && item.is_read) continue;
    result.push(item);
  }

  res.json({ notifications: result, unread });
});

usersRouter.post('/users/me/notifications/read', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const ids: number[] | null = Array.isArray(req.body)
    ? req.body
    : Array.isArray(req.body?.message_ids)
      ? req.body.message_ids
      : null;
  const idSet = ids ? new Set(ids.map(Number)) : null;

  const targets = getUserNotifications(userId).filter(
    (n) => !n.is_read && (!idSet || idSet.has(n.id))
  );
  if (targets.length > 0) {
    try {
      await markNotificationsReadTx(targets);
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      throw err;
    }
    schedulePersistenceFlush();
  }
  res.json({ marked: targets.length });
});

usersRouter.get('/users/:user_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const targetId = Number(req.params.user_id);
  const viewerId = req.userId!;
  const user = db.users.get(targetId) || (await fetchUserByIdFromDb(targetId));
  if (!user || !user.is_active) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }

  const viewer = db.users.get(viewerId);
  const isAdmin = viewer?.role === 'admin';
  const presence = db.presence.get(user.id);
  const canSeePresence = viewerId === targetId || isAdmin || Boolean(user.privacy_online_visible);
  const result: Record<string, unknown> = {
    id: user.id,
    username: user.username,
    display_name: user.display_name,
    bio: user.bio,
    avatar_path: user.avatar_path,
    role: user.role,
    is_online: canSeePresence ? Boolean(presence?.is_online) : null,
    last_seen_at: canSeePresence ? (presence?.last_seen_at || user.last_login_at || null) : null,
    presence_hidden: !canSeePresence,
    last_login_at: canSeePresence ? user.last_login_at : null,
    created_at: user.created_at,
  };
  if (viewerId === targetId || user.privacy_show_email) {
    result.email = user.email;
  }
  if (viewerId === targetId || user.privacy_show_phone) {
    result.phone = user.phone;
  }
  res.json(result);
});

usersRouter.get('/users/:user_id/presence', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const targetId = Number(req.params.user_id);
  const viewerId = req.userId!;
  const viewer = db.users.get(viewerId);
  const user = db.users.get(targetId) || (await fetchUserByIdFromDb(targetId));
  const presence = db.presence.get(targetId);
  if (user && !user.privacy_online_visible && viewerId !== targetId && viewer?.role !== 'admin') {
    res.json({ is_online: null, last_seen_at: null, hidden: true });
    return;
  }
  if (!presence) {
    res.json({ is_online: false, last_seen_at: user?.last_login_at || null });
    return;
  }
  res.json({ is_online: Boolean(presence.is_online), last_seen_at: presence.last_seen_at });
});

// ---------------- User Groups ----------------

usersRouter.post('/groups', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const name = sanitizeText(String(req.body?.name || ''));
    if (!name) {
      res.status(400).json({ detail: 'Название группы обязательно' });
      return;
    }
    for (const g of db.userGroups.values()) {
      if (g.name.toLowerCase() === name.toLowerCase()) {
        res.status(400).json({ detail: 'Группа с таким именем уже существует' });
        return;
      }
    }
    const group = await createUserGroupTx({
      name,
      description: req.body?.description ? sanitizeText(String(req.body.description)) : null,
      createdBy: req.userId!,
    });
    schedulePersistenceFlush();
    logAction(req.userId!, 'group_created', `group=${name}`, getClientIp(req));
    res.json({ id: group.id, name: group.name });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка создания группы' });
  }
});

usersRouter.get('/groups', requireUser, (_req: AuthenticatedRequest, res: Response) => {
  const list = Array.from(db.userGroups.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((g) => ({
      id: g.id,
      name: g.name,
      description: g.description,
      members: getGroupMemberCount(g.id),
    }));
  res.json(list);
});

usersRouter.post('/groups/:group_id/members', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const groupId = Number(req.params.group_id);
  const targetUserId = Number(req.query.target_user_id || req.body?.target_user_id);
  if (!Number.isInteger(groupId) || groupId <= 0 || !Number.isInteger(targetUserId) || targetUserId <= 0) {
    res.status(400).json({ detail: 'Укажите корректные group_id и target_user_id' });
    return;
  }
  if (!db.userGroups.has(groupId)) {
    res.status(404).json({ detail: 'Группа не найдена' });
    return;
  }
  const targetUser = db.users.get(targetUserId) || (await fetchUserByIdFromDb(targetUserId));
  if (!targetUser) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  if (!isGroupMember(groupId, targetUserId)) {
    const gm = { group_id: groupId, user_id: targetUserId, joined_at: nowIso() };
    try {
      await addGroupMemberAsync(gm);
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      throw err;
    }
    schedulePersistenceFlush();
  }
  res.json({ message: 'Пользователь добавлен в группу' });
});

usersRouter.delete('/groups/:group_id/members/:target_user_id', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const groupId = Number(req.params.group_id);
  const targetUserId = Number(req.params.target_user_id);
  const exists = isGroupMember(groupId, targetUserId);
  if (exists) {
    try {
      await deleteGroupMemberAsync(groupId, targetUserId);
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      throw err;
    }
    removeGroupMemberRecord(groupId, targetUserId);
    schedulePersistenceFlush();
  }
  res.json({ message: 'Пользователь удален из группы' });
});

// ---------------- Administration ----------------

usersRouter.get('/admin/users', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const page = Math.max(1, Number(req.query.page || 1));
  const perPage = Math.min(200, Math.max(1, Number(req.query.per_page || 50)));
  const q = req.query.q ? String(req.query.q).toLowerCase() : '';
  const isActive = req.query.is_active !== undefined ? Number(req.query.is_active) : null;

  const filtered = Array.from(db.users.values())
    .filter((u) => {
      if (q && !u.username.toLowerCase().includes(q) && !(u.display_name || '').toLowerCase().includes(q)) {
        return false;
      }
      if (isActive !== null && u.is_active !== isActive) return false;
      return true;
    })
    .sort((a, b) => a.id - b.id);

  const items = filtered.slice((page - 1) * perPage, page * perPage).map((u) => ({
    id: u.id,
    username: u.username,
    display_name: u.display_name,
    role: u.role,
    email: u.email,
    created_at: u.created_at,
    last_login_at: u.last_login_at,
    is_active: u.is_active,
  }));

  res.json({ items, page, per_page: perPage, total: filtered.length });
});

usersRouter.put('/admin/users/:user_id/role', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const targetId = Number(req.params.user_id);
  const role = String(req.query.role || req.body?.role || '');
  if (!isValidRole(role)) {
    res.status(400).json({ detail: 'Роль: member, moderator или admin' });
    return;
  }
  const user = db.users.get(targetId) || (await fetchUserByIdFromDb(targetId));
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  if (user.role === 'admin' && role !== 'admin' && user.is_active && countActiveAdmins() <= 1) {
    res.status(400).json({ detail: 'Нельзя снять права у последнего активного администратора' });
    return;
  }
  const candidate = { ...user, role };
  try {
    await persistUserAsync(candidate);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  user.role = role;
  schedulePersistenceFlush(true);
  logAction(req.userId!, 'role_changed', `user=${targetId} role=${role}`, getClientIp(req));
  res.json({ message: `Роль обновлена: ${role}`, role });
});

usersRouter.post('/admin/users/:user_id/block', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const targetId = Number(req.params.user_id);
  const block = Number(req.query.block ?? req.body?.block ?? 1) ? 1 : 0;
  if (targetId === req.userId) {
    res.status(400).json({ detail: 'Нельзя заблокировать себя' });
    return;
  }
  const user = db.users.get(targetId) || (await fetchUserByIdFromDb(targetId));
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  try {
    await blockUserTx(user, block);
    if (block) {
      await destroyUserSessionsAsync(targetId, true);
      disconnectRealtimeSessions({ userId: targetId, reason: 'user_blocked', broadcast: true });
    }
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  schedulePersistenceFlush(true);
  logAction(req.userId!, block ? 'user_blocked' : 'user_unblocked', `user=${targetId}`, getClientIp(req));
  res.json({ message: block ? 'Пользователь заблокирован' : 'Пользователь разблокирован' });
});

usersRouter.delete('/admin/users/:user_id/sessions', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const targetId = Number(req.params.user_id);
  let count = 0;
  try {
    count = await destroyUserSessionsAsync(targetId);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    throw err;
  }
  disconnectRealtimeSessions({ userId: targetId, reason: 'sessions_revoked', broadcast: true });
  schedulePersistenceFlush();
  logAction(req.userId!, 'sessions_revoked', `user=${targetId} count=${count}`, getClientIp(req));
  res.json({ revoked: count });
});

usersRouter.get('/admin/rbac', requirePermission('audit:read'), (_req: AuthenticatedRequest, res: Response) => {
  res.json(getRbacMatrixPayload());
});

usersRouter.get('/admin/sessions', requirePermission('sessions:read'), (req: AuthenticatedRequest, res: Response) => {
  const now = Date.now();
  const currentHash = req.bearerToken ? tokenHash(req.bearerToken) : '';
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
  const sessions = Array.from(db.sessions.values())
    .filter((s) => s.expires_at > now)
    .sort((a, b) => b.id - a.id)
    .slice(0, limit)
    .map((s) => {
      const owner = db.users.get(s.user_id);
      return {
        id: s.id,
        user_id: s.user_id,
        username: owner?.username || `#${s.user_id}`,
        display_name: owner?.display_name || null,
        role: owner?.role || 'member',
        ip_address: s.ip_address,
        user_agent: s.user_agent,
        created_at: s.created_at,
        expires_at: new Date(s.expires_at).toISOString(),
        is_current: Boolean(currentHash && s.token_hash === currentHash),
      };
    });
  res.json({ sessions, total: sessions.length });
});

usersRouter.delete('/admin/sessions/:session_id', requirePermission('sessions:revoke'), async (req: AuthenticatedRequest, res: Response) => {
  const sessionId = Number(req.params.session_id);
  if (!Number.isInteger(sessionId) || sessionId <= 0) {
    res.status(400).json({ detail: 'Некорректный идентификатор сессии' });
    return;
  }
  try {
    const revoked = await revokeSessionRecordByIdAsync(sessionId);
    if (!revoked) {
      res.status(404).json({ detail: 'Сессия не найдена' });
      return;
    }
    schedulePersistenceFlush();
    logAction(req.userId!, 'session_revoked_by_admin', `user=${revoked.userId} session_id=${sessionId}`, getClientIp(req));
    res.json({ message: 'Сессия завершена', session_id: sessionId, user_id: revoked.userId });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Ошибка завершения сессии' });
  }
});

usersRouter.get('/admin/audit', requirePermission('audit:read'), async (req: AuthenticatedRequest, res: Response) => {
  const limit = Math.min(1000, Math.max(1, Number(req.query.limit || 100)));
  const filterUserId = req.query.user_id !== undefined ? Number(req.query.user_id) : undefined;
  if (isDbPersistenceActive()) {
    const dbEntries = await queryAuditLogFromDb({ limit, userId: filterUserId });
    if (dbEntries !== null) {
      res.json({ entries: dbEntries });
      return;
    }
  }
  res.json({ entries: recentAudit(limit, filterUserId) });
});

usersRouter.get('/admin/stats', requireAdmin, (_req: AuthenticatedRequest, res: Response) => {
  const now = Date.now();
  res.json({
    users_total: db.users.size,
    users_active: Array.from(db.users.values()).filter((u) => u.is_active === 1).length,
    users_online: db.onlineUserIds.size,
    chats_total: db.chats.size,
    messages_total: db.activeMessagesCount,
    files_total: db.files.size,
    active_sessions: Array.from(db.sessions.values()).filter((s) => s.expires_at > now).length,
  });
});

usersRouter.post('/admin/cache/clear', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const cleared = cacheClear();
  logAction(req.userId!, 'cache_cleared', `entries=${cleared}`, getClientIp(req));
  res.json({ cleared });
});

usersRouter.post('/admin/cache/flush', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const flushed = flushWriteBehind();
  logAction(req.userId!, 'cache_flushed', `entries=${flushed}`, getClientIp(req));
  res.json({ flushed });
});

usersRouter.get('/admin/logs', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
  res.json({ lines: readRecentLogLines(limit) });
});

usersRouter.get('/admin/audit/export', requireAdmin, (_req: AuthenticatedRequest, res: Response) => {
  const entries = recentAudit(5000);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="krug_audit_backup.json"');
  res.send(JSON.stringify({ exported_at: nowIso(), count: entries.length, entries }, null, 2));
});

usersRouter.get('/admin/backup', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const snapshot = await exportStoreSnapshotAsync({ includeExternalFileData: true });
  const envelope = encryptBackupEnvelope(snapshot);
  logAction(req.userId!, 'backup_exported', `users=${db.users.size} chats=${db.chats.size}`, getClientIp(req));
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', 'attachment; filename="krug_snapshot_backup.json"');
  res.send(JSON.stringify(envelope, null, 2));
});

usersRouter.get('/admin/backups', requireAdmin, (_req: AuthenticatedRequest, res: Response) => {
  res.json({ backups: listBackupSnapshots() });
});

usersRouter.post('/admin/backup', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const info = await saveBackupSnapshotToDiskAsync();
    logAction(req.userId!, 'backup_saved', `file=${info.filename} bytes=${info.bytes}`, getClientIp(req));
    res.json(info);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка создания резервной копии' });
  }
});

usersRouter.post('/admin/backup/restore', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    let payload: unknown = req.body?.snapshot;
    if (!payload && req.body?.filename) {
      payload = loadBackupSnapshotFromDisk(String(req.body.filename));
    }
    const result = await restoreStoreSnapshotAsync(payload);
    cacheClear();
    logAction(
      req.userId!,
      'backup_restored',
      `backend=${result.restored_backend} users=${result.restored_users} chats=${result.restored_chats}`,
      getClientIp(req)
    );
    res.json({ message: 'Состояние восстановлено', ...result });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка восстановления' });
  }
});

usersRouter.get('/admin/smtp-deliveries', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
  res.json({ deliveries: getSmtpDeliveryHistory(limit) });
});
