import { Router, type Response } from 'express';
import { getClientIp, requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { cacheGet, cacheSet, makeKey } from './cache.ts';
import {
  isDbPersistenceActive,
  queryChatMessagesFromDb,
  searchMessagesRussianFts,
  syncChat,
  syncChatMember,
  syncMessage,
  syncMessageEdit,
  syncReaction,
} from './db/repository.ts';
import { extractFirstHttpUrl, getCachedLinkPreview } from './linkPreview.ts';
import { logAction } from './logging.ts';
import { createPollRouter } from './polls.ts';
import {
  db,
  getChatMember,
  getChatMembers,
  getChatMessages,
  nowIso,
  toggleMessageReaction,
  type MessageRecord,
} from './store.ts';
import { broadcastChat } from './ws.ts';
import {
  buildPinBroadcastPayload,
  canPostInChat,
  ChatActionError,
  createChatMessage,
  enrichMessage,
  ensureChatMember,
  getChatPinnedIds,
  getChatRole,
  invalidateChatCache,
  isSystemAdmin,
  MAX_MESSAGE_LENGTH,
  scheduleLinkPreviewEnrichment,
  setChatPinnedIds,
} from './chatService.ts';

export const messageRouter = Router();

messageRouter.post('/:chat_id/messages', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  try {
    const payload = createChatMessage({
      chatId,
      userId,
      body: req.body?.body,
      msgType: req.body?.msg_type,
      fileId: req.body?.file_id ? Number(req.body.file_id) : null,
      replyTo: req.body?.reply_to ? Number(req.body.reply_to) : null,
      voiceDurationSec: req.body?.voice_duration_sec,
    });
    res.json(payload);
  } catch (err) {
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка отправки' });
  }
});

messageRouter.get('/:chat_id/messages', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!ensureChatMember(chatId, req.userId!, res)) return;

  const limitParam = req.query.limit !== undefined ? Number(req.query.limit) : null;
  const offsetParam = req.query.offset !== undefined ? Number(req.query.offset) : null;
  const beforeIdRaw = req.query.before_id !== undefined ? Number(req.query.before_id) : null;
  const afterIdRaw = req.query.after_id !== undefined ? Number(req.query.after_id) : null;
  const beforeId = beforeIdRaw !== null && Number.isFinite(beforeIdRaw) && beforeIdRaw > 0 ? beforeIdRaw : null;
  const afterId = afterIdRaw !== null && Number.isFinite(afterIdRaw) && afterIdRaw > 0 ? afterIdRaw : null;
  const page = Math.max(1, Number(req.query.page || 1));
  const perPage = Math.min(200, Math.max(1, limitParam ?? Number(req.query.per_page || 50)));
  const offset =
    beforeId !== null || afterId !== null
      ? Math.max(0, offsetParam ?? 0)
      : offsetParam !== null
        ? Math.max(0, offsetParam)
        : (page - 1) * perPage;
  const order = String(req.query.order || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
  const senderId = req.query.sender_id !== undefined ? Number(req.query.sender_id) : null;
  const dateFrom = req.query.date_from ? String(req.query.date_from) : null;
  const dateTo = req.query.date_to ? String(req.query.date_to) : null;

  if (isDbPersistenceActive()) {
    const dbRows = await queryChatMessagesFromDb({
      chatId,
      limit: perPage,
      offset,
      beforeId,
      afterId,
      order,
      senderId,
      dateFrom,
      dateTo,
    });
    if (dbRows !== null) {
      res.json(dbRows.map((m) => enrichMessage(m, req.userId!)));
      return;
    }
  }

  const list = getChatMessages(chatId).filter((m) => {
    if (m.is_deleted) return false;
    if (beforeId !== null && m.id >= beforeId) return false;
    if (afterId !== null && m.id <= afterId) return false;
    if (senderId !== null && m.sender_id !== senderId) return false;
    if (dateFrom && m.created_at < dateFrom) return false;
    if (dateTo && m.created_at > dateTo) return false;
    return true;
  });

  if (order === 'desc') {
    list.reverse();
  }

  const paged = list.slice(offset, offset + perPage).map((m) => enrichMessage(m, req.userId!));
  res.json(paged);
});

messageRouter.get('/:chat_id/messages/search', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!ensureChatMember(chatId, req.userId!, res)) return;
  const query = String(req.query.query || req.query.q || '').toLowerCase();
  const cacheKey = `chat:${chatId}:search:${makeKey(query)}`;
  const cached = cacheGet<{ messages: unknown[] }>(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }

  let matched: MessageRecord[] = [];
  if (query && isDbPersistenceActive()) {
    try {
      const ftsIds = await searchMessagesRussianFts(chatId, query);
      if (ftsIds.length > 0) {
        matched = ftsIds
          .map((id) => db.messages.get(id))
          .filter((m): m is MessageRecord => Boolean(m && !m.is_deleted));
      }
    } catch {
      // Fallback to in-memory filter
    }
  }

  if (matched.length === 0) {
    matched = getChatMessages(chatId)
      .filter((m) => !m.is_deleted && m.body.toLowerCase().includes(query))
      .reverse()
      .slice(0, 1000);
  }

  const payload = {
    messages: matched.map((m) => ({
      ...enrichMessage(m, req.userId!),
      author_name: db.users.get(m.sender_id)?.username || '',
    })),
  };
  cacheSet(cacheKey, payload, 300);
  res.json(payload);
});

messageRouter.post('/:chat_id/messages/bulk-delete', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const ids: number[] = Array.isArray(req.body?.message_ids) ? req.body.message_ids.map(Number) : [];
  const role = getChatRole(chatId, userId);
  const canForce = role === 'owner' || role === 'admin' || isSystemAdmin(userId);
  let deleted = 0;
  const deletedIds = new Set<number>();

  for (const id of ids) {
    const msg = db.messages.get(id);
    if (msg && msg.chat_id === chatId && !msg.is_deleted && (canForce || msg.sender_id === userId)) {
      msg.is_deleted = 1;
      msg.deleted_by = userId;
      msg.body = '';
      syncMessage(msg);
      deleted += 1;
      deletedIds.add(id);
    }
  }
  if (deleted > 0) {
    const chat = db.chats.get(chatId);
    if (chat) {
      const currentPinned = getChatPinnedIds(chat);
      const hadDeletedPin =
        (chat.pinned_message_id && deletedIds.has(chat.pinned_message_id)) ||
        (Array.isArray(chat.pinned_message_ids) && chat.pinned_message_ids.some((id) => deletedIds.has(id)));
      if (hadDeletedPin) {
        setChatPinnedIds(chat, currentPinned);
        chat.updated_at = nowIso();
        syncChat(chat);
        broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, ...buildPinBroadcastPayload(chat) }, 0);
      }
    }
    invalidateChatCache(chatId);
    broadcastChat(chatId, { event: 'messages_deleted', chat_id: chatId, message_ids: Array.from(deletedIds) }, 0);
    schedulePersistenceFlush();
    logAction(userId, 'messages_bulk_deleted', `chat_id=${chatId} count=${deleted}`, getClientIp(req));
  }
  res.json({ deleted });
});

messageRouter.post('/:chat_id/messages/bulk-forward', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const targetChatId = Number(req.body?.target_chat_id);
  if (!Number.isInteger(targetChatId) || targetChatId <= 0) {
    res.status(400).json({ detail: 'Укажите корректный target_chat_id' });
    return;
  }
  if (!ensureChatMember(targetChatId, userId, res)) return;

  const targetChat = db.chats.get(targetChatId);
  if (!canPostInChat(targetChat, userId)) {
    res.status(403).json({ detail: 'В канале могут публиковать только администраторы' });
    return;
  }

  const rawIds: number[] = Array.isArray(req.body?.message_ids)
    ? Array.from(
        new Set<number>(req.body.message_ids.map(Number).filter((id: number) => Number.isInteger(id) && id > 0))
      ).slice(0, 100)
    : [];
  if (rawIds.length === 0) {
    res.status(400).json({ detail: 'Выберите хотя бы одно сообщение для пересылки' });
    return;
  }

  const sourceMsgs = rawIds
    .map((id) => db.messages.get(id))
    .filter((m): m is MessageRecord => Boolean(m && m.chat_id === chatId && !m.is_deleted))
    .sort((a, b) => a.id - b.id);

  if (sourceMsgs.length === 0) {
    res.status(404).json({ detail: 'Сообщения для пересылки не найдены' });
    return;
  }

  try {
    const created = sourceMsgs.map((sourceMsg) => {
      const origSender = db.users.get(sourceMsg.sender_id);
      const origName = origSender?.display_name || origSender?.username || `#${sourceMsg.sender_id}`;
      const forwardedBody = `↪ Переслано от ${origName}:\n${sourceMsg.body}`.slice(0, MAX_MESSAGE_LENGTH);
      return createChatMessage({
        chatId: targetChatId,
        userId,
        body: forwardedBody,
        msgType: sourceMsg.file_id ? sourceMsg.msg_type : 'text',
        fileId: sourceMsg.file_id,
        forwardedFrom: sourceMsg.id,
        allowForwardedFile: true,
        voiceDurationSec: sourceMsg.voice_duration_sec ?? null,
      });
    });
    logAction(userId, 'messages_bulk_forwarded', `from=${chatId} to=${targetChatId} count=${created.length}`, getClientIp(req));
    res.json({ forwarded: created, count: created.length });
  } catch (err) {
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка пересылки сообщений' });
  }
});

messageRouter.put('/:chat_id/messages/:message_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;
  const chat = db.chats.get(chatId);
  if (!canPostInChat(chat, userId)) {
    res.status(403).json({ detail: 'В канале могут публиковать только администраторы' });
    return;
  }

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
    const editRec = {
      id: ++db.seq.messageEdit,
      message_id: messageId,
      old_body: msg.body,
      edited_at: now,
    };
    db.messageEdits.push(editRec);
    syncMessageEdit(editRec);
    msg.body = body;
    msg.edited_at = now;
    const nextUrl = !msg.file_id ? extractFirstHttpUrl(body) : null;
    msg.link_preview = nextUrl ? getCachedLinkPreview(nextUrl) : null;
    syncMessage(msg);
    if (nextUrl && !msg.link_preview) {
      scheduleLinkPreviewEnrichment(msg);
    }
    invalidateChatCache(chatId);
    const enriched = enrichMessage(msg);
    broadcastChat(chatId, { event: 'message_edited', chat_id: chatId, message: enriched }, 0);
    schedulePersistenceFlush();
    res.json(enriched);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка редактирования' });
  }
});

messageRouter.get('/:chat_id/messages/:message_id/history', requireUser, (req: AuthenticatedRequest, res: Response) => {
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

messageRouter.delete('/:chat_id/messages/:message_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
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
  syncMessage(msg);
  const chat = db.chats.get(chatId);
  if (chat) {
    const hadPin =
      chat.pinned_message_id === messageId ||
      (Array.isArray(chat.pinned_message_ids) && chat.pinned_message_ids.includes(messageId));
    if (hadPin) {
      setChatPinnedIds(chat, getChatPinnedIds(chat));
      chat.updated_at = nowIso();
      syncChat(chat);
      broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, ...buildPinBroadcastPayload(chat) }, 0);
    }
  }
  invalidateChatCache(chatId);
  broadcastChat(chatId, { event: 'message_deleted', chat_id: chatId, message_id: messageId }, 0);
  schedulePersistenceFlush();
  logAction(userId, 'message_deleted', `chat_id=${chatId} message_id=${messageId}`, getClientIp(req));
  res.json({ message: 'Сообщение удалено' });
});

messageRouter.get('/:chat_id/messages/:message_id/readers', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const msg = db.messages.get(messageId);
  if (!msg || msg.chat_id !== chatId || msg.is_deleted) {
    res.status(404).json({ detail: 'Сообщение не найдено' });
    return;
  }

  const members = getChatMembers(chatId);
  const readers = members
    .filter((m) => m.user_id !== msg.sender_id && Boolean(m.last_read_at && m.last_read_at >= msg.created_at))
    .map((m) => {
      const u = db.users.get(m.user_id);
      return {
        user_id: m.user_id,
        username: u?.username || '',
        display_name: u?.display_name || null,
        avatar_path: u?.avatar_path || null,
        role: m.role,
        read_at: m.last_read_at!,
      };
    })
    .sort((a, b) => b.read_at.localeCompare(a.read_at));

  res.json({
    message_id: messageId,
    readers,
    total_members: members.length,
  });
});

messageRouter.post('/:chat_id/messages/read', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const rawIds: number[] = Array.isArray(req.body)
    ? req.body
    : Array.isArray(req.body?.message_ids)
      ? req.body.message_ids
      : [];
  const uniqueIds = Array.from(new Set(rawIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)));
  const now = nowIso();
  let marked = 0;
  let maxMsgCreatedAt = '';
  for (const id of uniqueIds) {
    const msg = db.messages.get(id);
    if (msg && msg.chat_id === chatId && !msg.is_deleted) {
      if (msg.created_at > maxMsgCreatedAt) maxMsgCreatedAt = msg.created_at;
      if (msg.sender_id !== userId && !msg.read_at) {
        msg.read_at = now;
        syncMessage(msg);
        marked += 1;
      }
    }
  }
  const member = getChatMember(chatId, userId);
  let memberReadAdvanced = false;
  const effectiveLastRead = maxMsgCreatedAt && maxMsgCreatedAt > now ? maxMsgCreatedAt : now;
  if (member) {
    if (!member.last_read_at || effectiveLastRead > member.last_read_at) {
      member.last_read_at = effectiveLastRead;
      memberReadAdvanced = true;
      syncChatMember(member);
    }
  }
  if (marked > 0 || memberReadAdvanced) {
    invalidateChatCache(chatId);
    schedulePersistenceFlush();
    broadcastChat(
      chatId,
      {
        event: 'messages_read',
        chat_id: chatId,
        reader_id: userId,
        message_ids: uniqueIds,
        last_read_at: member?.last_read_at || effectiveLastRead,
      },
      userId
    );
  }
  res.json({ marked });
});

messageRouter.post('/:chat_id/typing', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;
  const sender = db.users.get(userId);
  const activity = req.body?.activity === 'recording_voice' ? 'recording_voice' : 'typing';
  broadcastChat(
    chatId,
    {
      event: 'typing',
      chat_id: chatId,
      user_id: userId,
      username: sender ? sender.display_name || sender.username : '',
      activity,
    },
    userId
  );
  res.json({ ok: true });
});

messageRouter.use(
  '/:chat_id/polls',
  createPollRouter({
    requireUser,
    ensureChatMember,
    getChatRole,
    isSystemAdmin,
    invalidateChatCache,
    createPollMessage: ({ chatId, userId, question, options, allowsMultiple }) =>
      createChatMessage({
        chatId,
        userId,
        body: `📊 Опрос: ${question}`,
        msgType: 'poll',
        pollDraft: { question, options, allowsMultiple },
      }),
    getActionErrorStatus: (err) => (err instanceof ChatActionError ? err.status : null),
  })
);

messageRouter.post('/:chat_id/messages/:message_id/reactions', requireUser, (req: AuthenticatedRequest, res: Response) => {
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
  if (!emoji) {
    res.status(400).json({ detail: 'Укажите emoji' });
    return;
  }
  const added = toggleMessageReaction(messageId, userId, emoji);
  syncReaction(messageId, userId, emoji, added);
  invalidateChatCache(chatId);
  const enriched = enrichMessage(msg, userId);
  broadcastChat(chatId, { event: 'message_reaction', chat_id: chatId, message: enriched }, 0);
  schedulePersistenceFlush();
  res.json({ message: 'Реакция обновлена', reactions: enriched.reactions });
});

messageRouter.post('/:chat_id/messages/:message_id/forward', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const targetChatId = Number(req.body?.target_chat_id);
  if (!Number.isFinite(targetChatId) || targetChatId <= 0) {
    res.status(400).json({ detail: 'Укажите корректный target_chat_id' });
    return;
  }
  if (!ensureChatMember(targetChatId, userId, res)) return;

  const sourceMsg = db.messages.get(messageId);
  if (!sourceMsg || sourceMsg.chat_id !== chatId || sourceMsg.is_deleted) {
    res.status(404).json({ detail: 'Сообщение для пересылки не найдено' });
    return;
  }

  const origSender = db.users.get(sourceMsg.sender_id);
  const origName = origSender?.display_name || origSender?.username || `#${sourceMsg.sender_id}`;
  const forwardedBody = `↪ Переслано от ${origName}:\n${sourceMsg.body}`.slice(0, MAX_MESSAGE_LENGTH);

  try {
    const created = createChatMessage({
      chatId: targetChatId,
      userId,
      body: forwardedBody,
      msgType: sourceMsg.file_id ? sourceMsg.msg_type : 'text',
      fileId: sourceMsg.file_id,
      forwardedFrom: sourceMsg.id,
      allowForwardedFile: true,
      voiceDurationSec: sourceMsg.voice_duration_sec ?? null,
    });
    logAction(userId, 'message_forwarded', `from=${chatId}:${messageId} to=${targetChatId}`, getClientIp(req));
    res.json(created);
  } catch (err) {
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка пересылки сообщения' });
  }
});
