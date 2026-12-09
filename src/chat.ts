import { Router, type Response } from 'express';
import { requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { db, nowIso, type ChatRecord, type MessageRecord } from './store.ts';
import { notifyNewMessage } from './ws.ts';

export const chatRouter = Router();

const VALID_CHAT_KINDS = new Set(['direct', 'group', 'topic']);

function isUserInChat(chatId: number, userId: number): boolean {
  return db.chatMembers.some((m) => m.chat_id === chatId && m.user_id === userId);
}

function getChatRole(chatId: number, userId: number): string | null {
  const m = db.chatMembers.find((item) => item.chat_id === chatId && item.user_id === userId);
  return m ? m.role : null;
}

function isSystemAdmin(userId: number): boolean {
  return db.users.get(userId)?.role === 'admin';
}

function ensureChatMember(chatId: number, userId: number, res: Response): boolean {
  if (!isUserInChat(chatId, userId) && !isSystemAdmin(userId)) {
    res.status(403).json({ detail: 'Доступ запрещен' });
    return false;
  }
  return true;
}

function ensureChatAdmin(chatId: number, userId: number, res: Response): boolean {
  const role = getChatRole(chatId, userId);
  if (role === 'owner' || role === 'admin' || isSystemAdmin(userId)) {
    return true;
  }
  res.status(403).json({ detail: 'Требуются права администратора чата' });
  return false;
}

function enrichMessage(m: MessageRecord) {
  const sender = db.users.get(m.sender_id);
  return {
    ...m,
    sender_username: sender ? sender.display_name || sender.username : null,
  };
}

chatRouter.post('/', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  try {
    const kind = String(req.body?.kind || 'group');
    if (!VALID_CHAT_KINDS.has(kind)) {
      res.status(400).json({ detail: 'kind должен быть direct, group или topic' });
      return;
    }
    const title = req.body?.title ? sanitizeText(String(req.body.title)) : null;
    const description = req.body?.description ? sanitizeText(String(req.body.description)) : null;
    const topic = req.body?.topic ? sanitizeText(String(req.body.topic)) : null;
    const isPrivate = req.body?.is_private ? 1 : 0;
    const memberIds: number[] = Array.isArray(req.body?.member_ids) ? req.body.member_ids : [];

    const chatId = ++db.seq.chat;
    const now = nowIso();
    const chat: ChatRecord = {
      id: chatId,
      kind,
      title,
      description,
      topic,
      is_private: isPrivate,
      is_archived: 0,
      created_by: userId,
      created_at: now,
      updated_at: now,
    };
    db.chats.set(chatId, chat);
    db.chatMembers.push({
      chat_id: chatId,
      user_id: userId,
      role: 'owner',
      joined_at: now,
      last_read_at: null,
    });
    for (const uid of memberIds) {
      if (uid !== userId && db.users.has(Number(uid))) {
        if (!isUserInChat(chatId, Number(uid))) {
          db.chatMembers.push({
            chat_id: chatId,
            user_id: Number(uid),
            role: 'member',
            joined_at: now,
            last_read_at: null,
          });
        }
      }
    }
    res.json(chat);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка создания чата' });
  }
});

chatRouter.get('/', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const page = Math.max(1, Number(req.query.page || 1));
  const perPage = Math.min(200, Math.max(1, Number(req.query.per_page || 50)));
  const archived = Number(req.query.archived || 0) ? 1 : 0;
  const sort = String(req.query.sort || 'recent');
  const q = req.query.q ? String(req.query.q).toLowerCase() : '';

  const userChatIds = new Set(
    db.chatMembers.filter((m) => m.user_id === userId).map((m) => m.chat_id)
  );

  let items = Array.from(db.chats.values()).filter((c) => {
    if (!userChatIds.has(c.id)) return false;
    if (c.is_archived !== archived) return false;
    if (q && !(c.title || '').toLowerCase().includes(q)) return false;
    return true;
  });

  if (sort === 'title') {
    items.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
  } else if (sort === 'created') {
    items.sort((a, b) => b.created_at.localeCompare(a.created_at));
  } else {
    items.sort((a, b) => (b.updated_at || b.created_at).localeCompare(a.updated_at || a.created_at));
  }

  const total = items.length;
  const paged = items.slice((page - 1) * perPage, page * perPage).map((c) => ({
    chat: c,
    member_count: db.chatMembers.filter((m) => m.chat_id === c.id).length,
  }));

  res.json({ items: paged, page, per_page: perPage, total });
});

chatRouter.get('/:chat_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }

  const members = db.chatMembers
    .filter((m) => m.chat_id === chatId)
    .map((m) => ({
      user_id: m.user_id,
      role: m.role,
      joined_at: m.joined_at,
      username: db.users.get(m.user_id)?.username || '',
    }));

  res.json({ ...chat, members, my_role: getChatRole(chatId, userId) });
});

chatRouter.put('/:chat_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatAdmin(chatId, userId, res)) return;

  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }

  try {
    if (req.body?.title !== undefined) chat.title = req.body.title ? sanitizeText(String(req.body.title)) : null;
    if (req.body?.description !== undefined) chat.description = req.body.description ? sanitizeText(String(req.body.description)) : null;
    if (req.body?.topic !== undefined) chat.topic = req.body.topic ? sanitizeText(String(req.body.topic)) : null;
    if (req.body?.is_private !== undefined) chat.is_private = req.body.is_private ? 1 : 0;
    if (req.body?.is_archived !== undefined) chat.is_archived = req.body.is_archived ? 1 : 0;
    chat.updated_at = nowIso();
    res.json(chat);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка обновления' });
  }
});

chatRouter.delete('/:chat_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatAdmin(chatId, userId, res)) return;

  db.chats.delete(chatId);
  db.chatMembers = db.chatMembers.filter((m) => m.chat_id !== chatId);
  for (const [id, msg] of db.messages.entries()) {
    if (msg.chat_id === chatId) db.messages.delete(id);
  }
  res.json({ message: 'Чат удален' });
});

chatRouter.post('/:chat_id/archive', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!ensureChatAdmin(chatId, req.userId!, res)) return;
  const chat = db.chats.get(chatId);
  if (chat) chat.is_archived = 1;
  res.json({ message: 'Чат архивирован' });
});

chatRouter.post('/:chat_id/unarchive', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!ensureChatAdmin(chatId, req.userId!, res)) return;
  const chat = db.chats.get(chatId);
  if (chat) chat.is_archived = 0;
  res.json({ message: 'Чат восстановлен из архива' });
});

chatRouter.get('/:chat_id/members', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!ensureChatMember(chatId, req.userId!, res)) return;
  const members = db.chatMembers
    .filter((m) => m.chat_id === chatId)
    .map((m) => {
      const u = db.users.get(m.user_id);
      const p = db.presence.get(m.user_id);
      return {
        user_id: m.user_id,
        role: m.role,
        joined_at: m.joined_at,
        last_read_at: m.last_read_at,
        username: u?.username || '',
        display_name: u?.display_name || null,
        is_online: p?.is_online || 0,
      };
    });
  res.json(members);
});

chatRouter.post('/:chat_id/members', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!ensureChatAdmin(chatId, req.userId!, res)) return;
  const targetUserId = Number(req.body?.user_id);
  const role = req.body?.role === 'admin' ? 'admin' : 'member';
  const target = db.users.get(targetUserId);
  if (!target || !target.is_active) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  if (!isUserInChat(chatId, targetUserId)) {
    const now = nowIso();
    db.chatMembers.push({
      chat_id: chatId,
      user_id: targetUserId,
      role,
      joined_at: now,
      last_read_at: null,
    });
    db.notifications.push({
      id: ++db.seq.notification,
      user_id: targetUserId,
      type: 'member_added',
      chat_id: chatId,
      message_id: null,
      text: `Вы добавлены в чат #${chatId}`,
      is_read: 0,
      created_at: now,
    });
  }
  res.json({ message: 'Участник успешно добавлен' });
});

chatRouter.delete('/:chat_id/members/:target_user_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const targetUserId = Number(req.params.target_user_id);
  const userId = req.userId!;
  if (targetUserId !== userId) {
    if (!ensureChatAdmin(chatId, userId, res)) return;
  } else {
    if (!ensureChatMember(chatId, userId, res)) return;
  }
  if (getChatRole(chatId, targetUserId) === 'owner') {
    res.status(400).json({ detail: 'Владелец не может быть удален из чата' });
    return;
  }
  db.chatMembers = db.chatMembers.filter(
    (m) => !(m.chat_id === chatId && m.user_id === targetUserId)
  );
  res.json({ message: 'Участник удален' });
});

chatRouter.post('/:chat_id/messages', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  try {
    const body = sanitizeText(String(req.body?.body || ''));
    if (!body) {
      res.status(400).json({ detail: 'Сообщение не может быть пустым' });
      return;
    }
    if (body.length > 4000) {
      res.status(400).json({ detail: 'Сообщение слишком длинное (максимум 4000 символов)' });
      return;
    }

    const now = nowIso();
    const messageId = ++db.seq.message;
    const msg: MessageRecord = {
      id: messageId,
      chat_id: chatId,
      sender_id: userId,
      body,
      msg_type: String(req.body?.msg_type || 'text'),
      file_id: req.body?.file_id ? Number(req.body.file_id) : null,
      reply_to: req.body?.reply_to ? Number(req.body.reply_to) : null,
      created_at: now,
      edited_at: null,
      read_at: null,
      delivered_at: now,
      is_deleted: 0,
      deleted_by: null,
    };
    db.messages.set(messageId, msg);

    const chat = db.chats.get(chatId);
    if (chat) chat.updated_at = now;

    for (const m of db.chatMembers) {
      if (m.chat_id === chatId && m.user_id !== userId) {
        db.notifications.push({
          id: ++db.seq.notification,
          user_id: m.user_id,
          type: 'message',
          chat_id: chatId,
          message_id: messageId,
          text: `Новое сообщение в чате #${chatId}`,
          is_read: 0,
          created_at: now,
        });
      }
    }

    const payload = enrichMessage(msg);
    notifyNewMessage(chatId, payload, userId);
    res.json(payload);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка отправки' });
  }
});

chatRouter.get('/:chat_id/messages', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!ensureChatMember(chatId, req.userId!, res)) return;

  const page = Math.max(1, Number(req.query.page || 1));
  const perPage = Math.min(200, Math.max(1, Number(req.query.per_page || 50)));
  const order = String(req.query.order || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
  const senderId = req.query.sender_id !== undefined ? Number(req.query.sender_id) : null;

  let list = Array.from(db.messages.values()).filter((m) => {
    if (m.chat_id !== chatId || m.is_deleted) return false;
    if (senderId !== null && m.sender_id !== senderId) return false;
    return true;
  });

  list.sort((a, b) => {
    const cmp = a.created_at.localeCompare(b.created_at) || a.id - b.id;
    return order === 'asc' ? cmp : -cmp;
  });

  const paged = list.slice((page - 1) * perPage, page * perPage).map(enrichMessage);
  res.json(paged);
});

chatRouter.get('/:chat_id/messages/search', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!ensureChatMember(chatId, req.userId!, res)) return;
  const query = String(req.query.query || '').toLowerCase();
  const matched = Array.from(db.messages.values())
    .filter((m) => m.chat_id === chatId && !m.is_deleted && m.body.toLowerCase().includes(query))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 1000)
    .map((m) => ({
      ...m,
      author_name: db.users.get(m.sender_id)?.username || '',
    }));
  res.json({ messages: matched });
});

chatRouter.put('/:chat_id/messages/:message_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const msg = db.messages.get(messageId);
  if (!msg || msg.chat_id !== chatId || msg.sender_id !== userId || msg.is_deleted) {
    res.status(404).json({ detail: 'Сообщение не найдено или нет прав на редактирование' });
    return;
  }

  try {
    const body = sanitizeText(String(req.body?.body || ''));
    if (!body) {
      res.status(400).json({ detail: 'Сообщение не может быть пустым' });
      return;
    }
    const now = nowIso();
    db.messageEdits.push({
      id: ++db.seq.messageEdit,
      message_id: messageId,
      old_body: msg.body,
      edited_at: now,
    });
    msg.body = body;
    msg.edited_at = now;
    res.json(enrichMessage(msg));
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка редактирования' });
  }
});

chatRouter.get('/:chat_id/messages/:message_id/history', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  if (!ensureChatMember(chatId, req.userId!, res)) return;
  const msg = db.messages.get(messageId);
  if (!msg || msg.chat_id !== chatId) {
    res.status(404).json({ detail: 'Сообщение не найдено' });
    return;
  }
  const history = db.messageEdits
    .filter((e) => e.message_id === messageId)
    .sort((a, b) => b.edited_at.localeCompare(a.edited_at))
    .map((e) => ({ old_body: e.old_body, edited_at: e.edited_at }));
  res.json({ history });
});

chatRouter.delete('/:chat_id/messages/:message_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const msg = db.messages.get(messageId);
  const role = getChatRole(chatId, userId);
  const canForce = role === 'owner' || role === 'admin' || isSystemAdmin(userId);
  if (!msg || msg.chat_id !== chatId || (!canForce && msg.sender_id !== userId)) {
    res.status(404).json({ detail: 'Сообщение не найдено или нет прав на удаление' });
    return;
  }
  msg.is_deleted = 1;
  msg.deleted_by = userId;
  msg.body = '';
  res.json({ message: 'Сообщение удалено' });
});

chatRouter.post('/:chat_id/messages/read', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const ids: number[] = Array.isArray(req.body) ? req.body : (Array.isArray(req.body?.message_ids) ? req.body.message_ids : []);
  const now = nowIso();
  let marked = 0;
  for (const id of ids) {
    const msg = db.messages.get(Number(id));
    if (msg && msg.chat_id === chatId && !msg.read_at) {
      msg.read_at = now;
      marked += 1;
    }
  }
  const member = db.chatMembers.find((m) => m.chat_id === chatId && m.user_id === userId);
  if (member) member.last_read_at = now;
  res.json({ marked });
});

chatRouter.post('/:chat_id/messages/:message_id/reactions', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const msg = db.messages.get(messageId);
  if (!msg || msg.chat_id !== chatId) {
    res.status(404).json({ detail: 'Сообщение не найдено' });
    return;
  }
  const emoji = String(req.query.emoji || req.body?.emoji || '').slice(0, 8);
  db.reactions = db.reactions.filter(
    (r) => !(r.message_id === messageId && r.user_id === userId && r.emoji === emoji)
  );
  db.reactions.push({ message_id: messageId, user_id: userId, emoji, created_at: nowIso() });
  res.json({ message: 'Реакция добавлена' });
});
