import { Router, type Response } from 'express';
import { getClientIp, requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { cacheGet, cacheSet, makeKey } from './cache.ts';
import {
  areAuthoritativePostgresReadsEnabled,
  DatabasePersistenceError,
  deleteMessagesTx,
  editMessageTx,
  ensureSendersLoadedFromDb,
  fetchFilesByIdsFromDb,
  fetchMessageByIdFromDb,
  isDbPersistenceActive,
  markMessagesReadTx,
  queryChatMessagesFromDb,
  searchChatMessagesInDb,
  toggleReactionTx,
} from './db/repository.ts';
import { extractFirstHttpUrl, getCachedLinkPreview } from './linkPreview.ts';
import { logAction } from './logging.ts';
import { createPollRouter } from './polls.ts';
import { canModerateMessages } from './rbac.ts';
import { scheduledMessageRouter } from './scheduledMessages.ts';
import { tasksRouter } from './tasks.ts';
import {
  db,
  getChatMember,
  getChatMembers,
  getChatMessages,
  getThreadReplies,
  nowIso,
  resolveThreadRootId,
  type ChatRecord,
  type MessageRecord,
} from './store.ts';
import { broadcastChat } from './ws.ts';
import {
  buildPinBroadcastPayload,
  canPostInChat,
  ChatActionError,
  createChatMessage,
  enrichMessage,
  ensureChatMemberAsync,
  getChatPinnedIds,
  getChatRole,
  invalidateChatCache,
  isSystemAdmin,
  MAX_MESSAGE_LENGTH,
  scheduleLinkPreviewEnrichment,
  setChatPinnedIds,
} from './chatService.ts';

export const messageRouter = Router();
messageRouter.use(scheduledMessageRouter);
messageRouter.use(tasksRouter);

messageRouter.post('/:chat_id/messages', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  try {
    const payload = await createChatMessage({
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
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка отправки' });
  }
});

messageRouter.get('/:chat_id/messages', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!(await ensureChatMemberAsync(chatId, req.userId!, res))) return;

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
    try {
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
        await ensureSendersLoadedFromDb(dbRows.map((m) => m.sender_id));
        res.json(dbRows.map((m) => enrichMessage(m, req.userId!)));
        return;
      }
    } catch (error) {
      res.status(error instanceof DatabasePersistenceError ? error.statusCode : 503)
        .json({ detail: 'Не удалось получить историю сообщений' });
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
  if (!(await ensureChatMemberAsync(chatId, req.userId!, res))) return;
  const query = String(req.query.query || req.query.q || '').trim().toLowerCase();
  const typeFilter = String(req.query.type || req.query.msg_type || 'all').trim().toLowerCase();
  const senderIdRaw = req.query.sender_id !== undefined && req.query.sender_id !== '' ? Number(req.query.sender_id) : null;
  const senderId = senderIdRaw !== null && Number.isInteger(senderIdRaw) && senderIdRaw > 0 ? senderIdRaw : null;
  const dateFromRaw = String(req.query.date_from || '').trim();
  const dateToRaw = String(req.query.date_to || '').trim();
  const dateFrom = dateFromRaw ? (/^\d{4}-\d{2}-\d{2}$/.test(dateFromRaw) ? `${dateFromRaw}T00:00:00.000Z` : dateFromRaw) : null;
  const dateTo = dateToRaw ? (/^\d{4}-\d{2}-\d{2}$/.test(dateToRaw) ? `${dateToRaw}T23:59:59.999Z` : dateToRaw) : null;
  const authoritative = areAuthoritativePostgresReadsEnabled();
  const hasFilters = (typeFilter !== 'all' && typeFilter !== '') || senderId !== null || Boolean(dateFrom) || Boolean(dateTo);

  const cacheKey = `chat:${chatId}:search:${makeKey(`${query}|${typeFilter}|${senderId ?? ''}|${dateFrom ?? ''}|${dateTo ?? ''}`)}`;
  if (!authoritative) {
    const cached = cacheGet<{ messages: unknown[] }>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
  }

  const authoritativeFiles = new Map<number, { mime_type: string } | null>();
  const matchesFilters = (m: MessageRecord, includeQuery = true): boolean => {
    if (m.is_deleted) return false;
    if (includeQuery && query && !m.body.toLowerCase().includes(query)) return false;
    if (senderId !== null && m.sender_id !== senderId) return false;
    if (dateFrom && m.created_at < dateFrom) return false;
    if (dateTo && m.created_at > dateTo) return false;
    if (typeFilter === 'media') {
      const f = m.file_id
        ? (authoritative ? authoritativeFiles.get(m.file_id) : db.files.get(m.file_id))
        : null;
      return m.msg_type === 'media' || Boolean(f && f.mime_type.startsWith('image/'));
    }
    if (typeFilter === 'file') return Boolean(m.file_id) && m.msg_type !== 'voice';
    if (typeFilter === 'voice') return m.msg_type === 'voice';
    if (typeFilter === 'poll') return m.msg_type === 'poll';
    if (typeFilter === 'links') return Boolean(m.link_preview) || /https?:\/\/\S+/i.test(m.body);
    return true;
  };

  let matched: MessageRecord[] = [];
  if (authoritative) {
    try {
      if (query && !hasFilters) {
        const source = await searchChatMessagesInDb(chatId, query);
        await ensureSendersLoadedFromDb(source.map((m) => m.sender_id));
        // PostgreSQL's Russian text-search configuration handles inflections; do not
        // re-apply a literal substring test to these already-matched rows.
        matched = source.filter((m) => matchesFilters(m, false)).slice(0, 200);
      } else {
        const source: MessageRecord[] = [];
        for (let offset = 0; offset < 1000; offset += 200) {
          const page = await queryChatMessagesFromDb({ chatId, limit: 200, offset, order: 'desc' });
          if (page === null) throw new DatabasePersistenceError('Не удалось получить результаты поиска', 503);
          source.push(...page);
          if (page.length < 200) break;
        }
        if (typeFilter === 'media') {
          const fileIds = Array.from(new Set(source.map((m) => m.file_id).filter((id): id is number => id !== null)));
          const files = await fetchFilesByIdsFromDb(fileIds);
          if (files === undefined) throw new DatabasePersistenceError('Не удалось получить метаданные вложений', 503);
          const filesById = new Map(files.map((file) => [file.id, file]));
          for (const fileId of fileIds) {
            const file = filesById.get(fileId) ?? null;
            authoritativeFiles.set(fileId, file ? { mime_type: file.mime_type } : null);
          }
        }
        await ensureSendersLoadedFromDb(source.map((m) => m.sender_id));
        matched = source.filter((message) => matchesFilters(message)).slice(0, 1000);
      }
    } catch (error) {
      res.status(error instanceof DatabasePersistenceError ? error.statusCode : 503)
        .json({ detail: 'Не удалось выполнить поиск по сообщениям' });
      return;
    }
  } else {
    matched = getChatMessages(chatId)
      .filter((message) => matchesFilters(message))
      .reverse()
      .slice(0, 1000);
  }

  const payload = {
    messages: matched.map((m) => ({
      ...enrichMessage(m, req.userId!),
      author_name: db.users.get(m.sender_id)?.username || '',
    })),
  };
  if (!authoritative) cacheSet(cacheKey, payload, 300);
  res.json(payload);
});

messageRouter.post('/:chat_id/messages/bulk-delete', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  const ids: number[] = Array.isArray(req.body?.message_ids) ? req.body.message_ids.map(Number) : [];
  const role = getChatRole(chatId, userId);
  const canForce = role === 'owner' || role === 'admin' || isSystemAdmin(userId);
  const targetMessages: MessageRecord[] = [];
  const deletedIds = new Set<number>();

  for (const id of ids) {
    let msg = db.messages.get(id);
    if (!msg && isDbPersistenceActive()) {
      msg = (await fetchMessageByIdFromDb(id)) ?? undefined;
    }
    if (msg && msg.chat_id === chatId && !msg.is_deleted && (canForce || msg.sender_id === userId)) {
      targetMessages.push(msg);
      deletedIds.add(id);
    }
  }
  const deleted = targetMessages.length;
  if (deleted > 0) {
    const chat = db.chats.get(chatId);
    let updatedChatSnapshot: ChatRecord | null = null;
    let remainingPins: number[] | null = null;
    if (chat) {
      const hadDeletedPin =
        (chat.pinned_message_id && deletedIds.has(chat.pinned_message_id)) ||
        (Array.isArray(chat.pinned_message_ids) && chat.pinned_message_ids.some((id) => deletedIds.has(id)));
      if (hadDeletedPin) {
        const rawPins = Array.isArray(chat.pinned_message_ids)
          ? chat.pinned_message_ids
          : (chat.pinned_message_id ? [chat.pinned_message_id] : []);
        remainingPins = rawPins.filter((pid) => !deletedIds.has(pid));
        updatedChatSnapshot = {
          ...chat,
          pinned_message_ids: remainingPins,
          pinned_message_id: remainingPins[0] ?? null,
          updated_at: nowIso(),
        };
      }
    }

    try {
      await deleteMessagesTx({
        targetMessages,
        userId,
        updatedChat: updatedChatSnapshot,
      });
      if (chat && updatedChatSnapshot && remainingPins) {
        setChatPinnedIds(chat, getChatPinnedIds({ ...chat, pinned_message_ids: remainingPins, pinned_message_id: remainingPins[0] ?? null }));
        chat.updated_at = updatedChatSnapshot.updated_at;
        broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, ...buildPinBroadcastPayload(chat) }, 0);
      }
      invalidateChatCache(chatId);
      broadcastChat(chatId, { event: 'messages_deleted', chat_id: chatId, message_ids: Array.from(deletedIds) }, 0);
      schedulePersistenceFlush();
      logAction(userId, 'messages_bulk_deleted', `chat_id=${chatId} count=${deleted}`, getClientIp(req));
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      res.status(500).json({ detail: 'Ошибка массового удаления сообщений' });
      return;
    }
  }
  res.json({ deleted });
});

messageRouter.post('/:chat_id/messages/bulk-forward', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  const targetChatId = Number(req.body?.target_chat_id);
  if (!Number.isInteger(targetChatId) || targetChatId <= 0) {
    res.status(400).json({ detail: 'Укажите корректный target_chat_id' });
    return;
  }
  if (!(await ensureChatMemberAsync(targetChatId, userId, res))) return;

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
    const created = [];
    for (const sourceMsg of sourceMsgs) {
      const origSender = db.users.get(sourceMsg.sender_id);
      const origName = origSender?.display_name || origSender?.username || `#${sourceMsg.sender_id}`;
      const forwardedBody = `↪ Переслано от ${origName}:\n${sourceMsg.body}`.slice(0, MAX_MESSAGE_LENGTH);
      created.push(
        await createChatMessage({
          chatId: targetChatId,
          userId,
          body: forwardedBody,
          msgType: sourceMsg.file_id ? sourceMsg.msg_type : 'text',
          fileId: sourceMsg.file_id,
          forwardedFrom: sourceMsg.id,
          allowForwardedFile: true,
          voiceDurationSec: sourceMsg.voice_duration_sec ?? null,
        })
      );
    }
    logAction(userId, 'messages_bulk_forwarded', `from=${chatId} to=${targetChatId} count=${created.length}`, getClientIp(req));
    res.json({ forwarded: created, count: created.length });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка пересылки сообщений' });
  }
});

messageRouter.put('/:chat_id/messages/:message_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;
  const chat = db.chats.get(chatId);
  if (!canPostInChat(chat, userId)) {
    res.status(403).json({ detail: 'В канале могут публиковать только администраторы' });
    return;
  }

  let msg = db.messages.get(messageId);
  if (!msg && isDbPersistenceActive()) {
    msg = (await fetchMessageByIdFromDb(messageId)) ?? undefined;
  }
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
    const nextUrl = !msg.file_id ? extractFirstHttpUrl(body) : null;
    const nextPreview = nextUrl ? getCachedLinkPreview(nextUrl) : null;

    await editMessageTx({
      msg,
      newBody: body,
      linkPreview: nextPreview,
      now,
    });
    if (nextUrl && !msg.link_preview) {
      scheduleLinkPreviewEnrichment(msg);
    }
    invalidateChatCache(chatId);
    const enriched = enrichMessage(msg);
    broadcastChat(chatId, { event: 'message_edited', chat_id: chatId, message: enriched }, 0);
    schedulePersistenceFlush();
    res.json(enriched);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка редактирования' });
  }
});

messageRouter.get('/:chat_id/messages/:message_id/history', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  if (!(await ensureChatMemberAsync(chatId, req.userId!, res))) return;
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

messageRouter.delete('/:chat_id/messages/:message_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  let msg = db.messages.get(messageId);
  if (!msg && isDbPersistenceActive()) {
    msg = (await fetchMessageByIdFromDb(messageId)) ?? undefined;
  }
  const role = getChatRole(chatId, userId);
  const canForce = role === 'owner' || role === 'admin' || isSystemAdmin(userId) || canModerateMessages(userId);
  if (!msg || msg.chat_id !== chatId || (!canForce && msg.sender_id !== userId)) {
    res.status(404).json({ detail: 'Сообщение не найдено или нет прав на удаление' });
    return;
  }

  const chat = db.chats.get(chatId);
  let updatedChatSnapshot: ChatRecord | null = null;
  let remainingPins: number[] | null = null;
  if (chat) {
    const hadPin =
      chat.pinned_message_id === messageId ||
      (Array.isArray(chat.pinned_message_ids) && chat.pinned_message_ids.includes(messageId));
    if (hadPin) {
      const rawPins = Array.isArray(chat.pinned_message_ids)
        ? chat.pinned_message_ids
        : (chat.pinned_message_id ? [chat.pinned_message_id] : []);
      remainingPins = rawPins.filter((pid) => pid !== messageId);
      updatedChatSnapshot = {
        ...chat,
        pinned_message_ids: remainingPins,
        pinned_message_id: remainingPins[0] ?? null,
        updated_at: nowIso(),
      };
    }
  }

  try {
    await deleteMessagesTx({
      targetMessages: [msg],
      userId,
      updatedChat: updatedChatSnapshot,
    });
    if (chat && updatedChatSnapshot && remainingPins) {
      setChatPinnedIds(chat, getChatPinnedIds({ ...chat, pinned_message_ids: remainingPins, pinned_message_id: remainingPins[0] ?? null }));
      chat.updated_at = updatedChatSnapshot.updated_at;
      broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, ...buildPinBroadcastPayload(chat) }, 0);
    }
    invalidateChatCache(chatId);
    broadcastChat(chatId, { event: 'message_deleted', chat_id: chatId, message_id: messageId }, 0);
    const deletedThreadRootId = resolveThreadRootId(msg);
    if (deletedThreadRootId !== null) {
      const remainingReplies = getThreadReplies(deletedThreadRootId);
      broadcastChat(
        chatId,
        {
          event: 'thread_updated',
          chat_id: chatId,
          root_message_id: deletedThreadRootId,
          thread_reply_count: remainingReplies.length,
          thread_last_reply_at:
            remainingReplies.length > 0 ? remainingReplies[remainingReplies.length - 1].created_at : null,
        },
        0
      );
    }
    schedulePersistenceFlush();
    logAction(userId, 'message_deleted', `chat_id=${chatId} message_id=${messageId}`, getClientIp(req));
    res.json({ message: 'Сообщение удалено' });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Ошибка удаления сообщения' });
  }
});

messageRouter.get('/:chat_id/messages/:message_id/readers', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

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

messageRouter.get('/:chat_id/messages/:message_id/thread', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  let target = db.messages.get(messageId);
  if (!target && isDbPersistenceActive()) {
    target = (await fetchMessageByIdFromDb(messageId)) ?? undefined;
  }
  if (!target || target.chat_id !== chatId || target.is_deleted) {
    res.status(404).json({ detail: 'Сообщение не найдено' });
    return;
  }

  const rootId = resolveThreadRootId(target) ?? target.id;
  const rootMsg = db.messages.get(rootId) ?? target;
  if (rootMsg.is_deleted) {
    res.status(404).json({ detail: 'Исходное сообщение треда удалено' });
    return;
  }

  const replies = getThreadReplies(rootId);
  res.json({
    root_message_id: rootId,
    root: enrichMessage(rootMsg, userId),
    replies: replies.map((r) => enrichMessage(r, userId)),
    reply_count: replies.length,
  });
});

messageRouter.post('/:chat_id/messages/:message_id/thread', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  let target = db.messages.get(messageId);
  if (!target && isDbPersistenceActive()) {
    target = (await fetchMessageByIdFromDb(messageId)) ?? undefined;
  }
  if (!target || target.chat_id !== chatId || target.is_deleted) {
    res.status(404).json({ detail: 'Сообщение не найдено' });
    return;
  }

  const rootId = resolveThreadRootId(target) ?? target.id;
  try {
    const payload = await createChatMessage({
      chatId,
      userId,
      body: req.body?.body,
      msgType: req.body?.msg_type,
      fileId: req.body?.file_id ? Number(req.body.file_id) : null,
      replyTo: rootId,
      voiceDurationSec: req.body?.voice_duration_sec,
    });
    const replies = getThreadReplies(rootId);
    res.json({
      root_message_id: rootId,
      reply: payload,
      reply_count: replies.length,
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
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка отправки ответа в тред' });
  }
});

messageRouter.post('/:chat_id/messages/read', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  const rawIds: number[] = Array.isArray(req.body)
    ? req.body
    : Array.isArray(req.body?.message_ids)
      ? req.body.message_ids
      : [];
  const uniqueIds = Array.from(new Set(rawIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)));
  const now = nowIso();
  let maxMsgCreatedAt = '';
  const msgsToMark: MessageRecord[] = [];
  for (const id of uniqueIds) {
    const msg = db.messages.get(id);
    if (msg && msg.chat_id === chatId && !msg.is_deleted) {
      if (msg.created_at > maxMsgCreatedAt) maxMsgCreatedAt = msg.created_at;
      if (msg.sender_id !== userId && !msg.read_at) {
        msgsToMark.push(msg);
      }
    }
  }

  const member = getChatMember(chatId, userId);
  const effectiveLastRead = maxMsgCreatedAt && maxMsgCreatedAt > now ? maxMsgCreatedAt : now;
  const memberReadAdvanced = Boolean(member && (!member.last_read_at || effectiveLastRead > member.last_read_at));
  const candidateMsgs = msgsToMark.map((m) => ({ ...m, read_at: now }));
  const candidateMember = member && memberReadAdvanced ? { ...member, last_read_at: effectiveLastRead } : null;

  try {
    await markMessagesReadTx({
      updatedMessages: candidateMsgs,
      updatedMember: candidateMember,
    });
    for (const m of msgsToMark) {
      m.read_at = now;
    }
    if (member && candidateMember) {
      member.last_read_at = effectiveLastRead;
    }
    if (msgsToMark.length > 0 || memberReadAdvanced) {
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
    res.json({ marked: msgsToMark.length });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Ошибка отметки прочтения' });
  }
});

messageRouter.post('/:chat_id/typing', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;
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
    ensureChatMember: ensureChatMemberAsync,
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

messageRouter.post('/:chat_id/messages/:message_id/reactions', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  let msg = db.messages.get(messageId);
  if (!msg && isDbPersistenceActive()) {
    msg = (await fetchMessageByIdFromDb(messageId)) ?? undefined;
  }
  if (!msg || msg.chat_id !== chatId) {
    res.status(404).json({ detail: 'Сообщение не найдено' });
    return;
  }
  const emoji = String(req.query.emoji || req.body?.emoji || '').slice(0, 8);
  if (!emoji) {
    res.status(400).json({ detail: 'Укажите emoji' });
    return;
  }
  try {
    await toggleReactionTx(messageId, userId, emoji);
    invalidateChatCache(chatId);
    const enriched = enrichMessage(msg, userId);
    broadcastChat(chatId, { event: 'message_reaction', chat_id: chatId, message: enriched }, 0);
    schedulePersistenceFlush();
    res.json({ message: 'Реакция обновлена', reactions: enriched.reactions });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Ошибка обновления реакции' });
  }
});

messageRouter.post('/:chat_id/messages/:message_id/forward', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const messageId = Number(req.params.message_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  const targetChatId = Number(req.body?.target_chat_id);
  if (!Number.isFinite(targetChatId) || targetChatId <= 0) {
    res.status(400).json({ detail: 'Укажите корректный target_chat_id' });
    return;
  }
  if (!(await ensureChatMemberAsync(targetChatId, userId, res))) return;

  const sourceMsg = db.messages.get(messageId);
  if (!sourceMsg || sourceMsg.chat_id !== chatId || sourceMsg.is_deleted) {
    res.status(404).json({ detail: 'Сообщение для пересылки не найдено' });
    return;
  }

  const origSender = db.users.get(sourceMsg.sender_id);
  const origName = origSender?.display_name || origSender?.username || `#${sourceMsg.sender_id}`;
  const forwardedBody = `↪ Переслано от ${origName}:\n${sourceMsg.body}`.slice(0, MAX_MESSAGE_LENGTH);

  try {
    const created = await createChatMessage({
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
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка пересылки сообщения' });
  }
});
