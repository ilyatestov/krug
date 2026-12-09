import { Router, type Request, type Response } from 'express';
import { requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { db } from './store.ts';

export const usersRouter = Router();

usersRouter.put('/users/me/profile', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const user = db.users.get(req.userId!);
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  try {
    let changed = false;
    if (req.body?.display_name !== undefined) {
      user.display_name = req.body.display_name ? sanitizeText(String(req.body.display_name)) : null;
      changed = true;
    }
    if (req.body?.bio !== undefined) {
      user.bio = req.body.bio ? sanitizeText(String(req.body.bio)) : null;
      changed = true;
    }
    if (req.body?.email !== undefined) {
      user.email = req.body.email ? String(req.body.email) : null;
      changed = true;
    }
    if (req.body?.phone !== undefined) {
      user.phone = req.body.phone ? String(req.body.phone) : null;
      changed = true;
    }
    if (!changed) {
      res.status(400).json({ detail: 'Нет данных для обновления' });
      return;
    }
    res.json({ message: 'Профиль обновлен' });
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка обновления профиля' });
  }
});

usersRouter.put('/users/me/privacy', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const user = db.users.get(req.userId!);
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  if (req.body?.show_email !== undefined) user.privacy_show_email = req.body.show_email ? 1 : 0;
  if (req.body?.show_phone !== undefined) user.privacy_show_phone = req.body.show_phone ? 1 : 0;
  if (req.body?.online_visible !== undefined) user.privacy_online_visible = req.body.online_visible ? 1 : 0;
  res.json({ message: 'Настройки приватности сохранены' });
});

usersRouter.put('/users/me/notifications', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const user = db.users.get(req.userId!);
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  if (req.body?.enabled !== undefined) user.notify_enabled = req.body.enabled ? 1 : 0;
  if (req.body?.push !== undefined) user.notify_push = req.body.push ? 1 : 0;
  if (req.body?.email !== undefined) user.notify_email = req.body.email ? 1 : 0;
  res.json({ message: 'Настройки уведомлений сохранены' });
});

usersRouter.put('/users/me/theme', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const theme = String(req.body?.theme || '');
  if (!['light', 'dark', 'system'].includes(theme)) {
    res.status(400).json({ detail: 'Тема: light, dark или system' });
    return;
  }
  const user = db.users.get(req.userId!);
  if (user) user.theme = theme;
  res.json({ message: `Тема изменена на ${theme}` });
});

usersRouter.get('/users/me/notifications', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const unreadOnly = Number(req.query.unread_only || 0) === 1;
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));

  const mine = db.notifications
    .filter((n) => n.user_id === userId)
    .sort((a, b) => b.id - a.id);

  const unread = mine.filter((n) => !n.is_read).length;
  const filtered = unreadOnly ? mine.filter((n) => !n.is_read) : mine;

  res.json({ notifications: filtered.slice(0, limit), unread });
});

usersRouter.post('/users/me/notifications/read', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const ids: number[] | null = Array.isArray(req.body)
    ? req.body
    : Array.isArray(req.body?.message_ids)
      ? req.body.message_ids
      : null;

  let count = 0;
  for (const n of db.notifications) {
    if (n.user_id === userId && !n.is_read) {
      if (!ids || ids.includes(n.id)) {
        n.is_read = 1;
        count += 1;
      }
    }
  }
  res.json({ marked: count });
});

usersRouter.get('/users/:user_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const targetId = Number(req.params.user_id);
  const viewerId = req.userId!;
  const user = db.users.get(targetId);
  if (!user || !user.is_active) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }

  const viewer = db.users.get(viewerId);
  const isAdmin = viewer?.role === 'admin';
  const result: Record<string, unknown> = {
    id: user.id,
    username: user.username,
    display_name: user.display_name,
    bio: user.bio,
    avatar_path: user.avatar_path,
    role: user.role,
    last_login_at: user.last_login_at,
    created_at: user.created_at,
  };
  if (viewerId === targetId || (isAdmin && user.privacy_show_email)) {
    result.email = user.email;
  }
  if (viewerId === targetId || (isAdmin && user.privacy_show_phone)) {
    result.phone = user.phone;
  }
  res.json(result);
});

usersRouter.get('/users/:user_id/presence', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const targetId = Number(req.params.user_id);
  const viewerId = req.userId!;
  const user = db.users.get(targetId);
  const presence = db.presence.get(targetId);
  if (!presence) {
    res.json({ is_online: false, last_seen_at: null });
    return;
  }
  if (user && !user.privacy_online_visible && viewerId !== targetId && user.role !== 'admin') {
    res.json({ is_online: null, last_seen_at: null, hidden: true });
    return;
  }
  res.json({ is_online: Boolean(presence.is_online), last_seen_at: presence.last_seen_at });
});

// Secondary admin/group routes stubbed per migration protocol
usersRouter.use('/groups', (_req: Request, res: Response) => {
  res.status(501).json({ error: 'Not yet migrated' });
});

usersRouter.use('/admin', (_req: Request, res: Response) => {
  res.status(501).json({ error: 'Not yet migrated' });
});
