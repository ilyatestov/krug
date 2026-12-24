import fs from 'node:fs';
import path from 'node:path';
import { Router, type Response } from 'express';
import { requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import {
  canPostInChat,
  ChatActionError,
  createChatMessage,
  ensureChatMemberAsync,
  MAX_MESSAGE_LENGTH,
} from './chatService.ts';
import { DatabasePersistenceError } from './db/repository.ts';
import {
  claimDueScheduledMessagesFromPostgres,
  claimScheduledMessageForSendNowFromPostgres,
  createScheduledMessageInPostgres,
  deleteScheduledMessageFromPostgres,
  getScheduledChatPostAccessFromPostgres,
  isPostgresScheduledPersistenceActive,
  listPendingScheduledForUserChatFromPostgres,
  releaseScheduledMessageClaimFromPostgres,
  updateScheduledMessageInPostgres,
} from './db/scheduledRepository.ts';
import { db, getChatMember, nowIso, type ScheduledMessageRecord } from './store.ts';
import { sendToUser } from './ws.ts';

const MAX_PENDING_PER_USER_CHAT = 50;
const MIN_DELAY_MS = 5_000;
const MAX_DELAY_MS = 365 * 24 * 60 * 60 * 1000;

let schedulerTimer: NodeJS.Timeout | null = null;
let isProcessingDue = false;

function parseFutureSendAt(raw: unknown): { iso: string } | { error: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { error: 'Укажите дату и время отправки' };
  }
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) {
    return { error: 'Некорректный формат даты отправки' };
  }
  const now = Date.now();
  if (ts < now + MIN_DELAY_MS) {
    return { error: 'Время отправки должно быть хотя бы на 5 секунд в будущем' };
  }
  if (ts > now + MAX_DELAY_MS) {
    return { error: 'Нельзя запланировать сообщение дальше чем на 1 год вперёд' };
  }
  return { iso: new Date(ts).toISOString() };
}

function serializeScheduled(rec: ScheduledMessageRecord) {
  return {
    id: rec.id,
    chat_id: rec.chat_id,
    sender_id: rec.sender_id,
    body: rec.body,
    reply_to: rec.reply_to,
    send_at: rec.send_at,
    status: rec.status,
    error: rec.error,
    sent_message_id: rec.sent_message_id,
    created_at: rec.created_at,
    updated_at: rec.updated_at,
  };
}

function getPendingForUserChat(chatId: number, userId: number): ScheduledMessageRecord[] {
  const out: ScheduledMessageRecord[] = [];
  for (const item of db.scheduledMessages.values()) {
    if (item.chat_id === chatId && item.sender_id === userId && item.status === 'pending') {
      out.push(item);
    }
  }
  return out.sort((a, b) => a.send_at.localeCompare(b.send_at));
}

export function canAccessChannelPost(access: {
  isActiveUser: boolean;
  isChatMember: boolean;
  chatKind: string | null;
  memberRole: string | null;
  userRole: string | null;
}): boolean {
  if (!access.isActiveUser || !access.chatKind || !access.isChatMember) return false;
  if (access.chatKind !== 'channel') return true;
  return access.userRole === 'admin' || access.memberRole === 'owner' || access.memberRole === 'admin';
}

function sendDbError(err: unknown, res: Response): boolean {
  if (!(err instanceof DatabasePersistenceError)) return false;
  res.status(err.statusCode).json({ detail: 'Хранилище отложенных сообщений временно недоступно' });
  return true;
}

export function isUnixSocketPending(sqlHost = process.env['SQL_HOST']): boolean {
  if (!sqlHost || !sqlHost.startsWith('/')) return false;
  return !fs.existsSync(path.join(sqlHost, '.s.PGSQL.5432'));
}

export function isTransientSchedulerDbStartupError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    const code = 'code' in cur && typeof (cur as { code?: unknown }).code === 'string'
      ? (cur as { code: string }).code
      : '';
    if (['ENOENT', 'ECONNREFUSED', 'ECONNRESET', '57P01', '57P02', '57P03'].includes(code)) {
      return true;
    }
    cur = 'cause' in cur ? (cur as { cause?: unknown }).cause : undefined;
  }
  return false;
}

export async function processDueScheduledMessages(nowMs = Date.now()): Promise<number> {
  if (isProcessingDue) return 0;
  isProcessingDue = true;
  let dispatched = 0;
  try {
    if (isPostgresScheduledPersistenceActive()) {
      if (isUnixSocketPending()) {
        return 0;
      }
      const due = await claimDueScheduledMessagesFromPostgres(new Date(nowMs).toISOString());
      for (const item of due) {
        const claimToken = item.claim_token;
        if (!claimToken) continue;
        const access = await getScheduledChatPostAccessFromPostgres(item.chat_id, item.sender_id);
        if (!canAccessChannelPost(access)) {
          await releaseScheduledMessageClaimFromPostgres({
            id: item.id,
            claimToken,
            status: 'failed',
            error: 'Нет прав на отправку сообщения в этот чат',
          }).catch(() => false);
          sendToUser(item.sender_id, {
            event: 'scheduled_updated',
            chat_id: item.chat_id,
            scheduled_id: item.id,
            status: 'failed',
          });
          continue;
        }

        try {
          const sent = await createChatMessage({
            chatId: item.chat_id,
            userId: item.sender_id,
            body: item.body,
            replyTo: item.reply_to,
            requireCurrentPostAccess: true,
            scheduledMessageClaim: { id: item.id, token: claimToken },
          });
          dispatched += 1;
          sendToUser(item.sender_id, {
            event: 'scheduled_updated',
            chat_id: item.chat_id,
            scheduled_id: item.id,
            status: 'sent',
            sent_message_id: (sent as { id?: number })?.id ?? null,
          });
        } catch (err) {
          await releaseScheduledMessageClaimFromPostgres({
            id: item.id,
            claimToken,
            status: 'failed',
            error: err instanceof Error ? err.message : 'Ошибка отправки отложенного сообщения',
          }).catch(() => false);
          sendToUser(item.sender_id, {
            event: 'scheduled_updated',
            chat_id: item.chat_id,
            scheduled_id: item.id,
            status: 'failed',
          });
        }
      }
      return dispatched;
    }

    const due: ScheduledMessageRecord[] = [];
    for (const item of db.scheduledMessages.values()) {
      if (item.status === 'pending' && Date.parse(item.send_at) <= nowMs) {
        due.push(item);
      }
    }
    due.sort((a, b) => a.send_at.localeCompare(b.send_at));

    for (const item of due) {
      if (item.status !== 'pending' || !db.scheduledMessages.has(item.id)) continue;
      const chat = db.chats.get(item.chat_id);
      const user = db.users.get(item.sender_id);
      if (!chat || !user || !user.is_active || !getChatMember(item.chat_id, item.sender_id) || !canPostInChat(chat, item.sender_id)) {
        item.status = 'failed';
        item.error = 'Нет прав на отправку сообщения в этот чат';
        item.updated_at = nowIso();
        sendToUser(item.sender_id, {
          event: 'scheduled_updated',
          chat_id: item.chat_id,
          scheduled_id: item.id,
          status: 'failed',
        });
        schedulePersistenceFlush();
        continue;
      }

      try {
        const sent = await createChatMessage({
          chatId: item.chat_id,
          userId: item.sender_id,
          body: item.body,
          replyTo: item.reply_to,
          requireCurrentPostAccess: true,
        });
        db.scheduledMessages.delete(item.id);
        dispatched += 1;
        sendToUser(item.sender_id, {
          event: 'scheduled_updated',
          chat_id: item.chat_id,
          scheduled_id: item.id,
          status: 'sent',
          sent_message_id: (sent as { id?: number })?.id ?? null,
        });
        schedulePersistenceFlush();
      } catch (err) {
        item.status = 'failed';
        item.error = err instanceof Error ? err.message : 'Ошибка отправки отложенного сообщения';
        item.updated_at = nowIso();
        sendToUser(item.sender_id, {
          event: 'scheduled_updated',
          chat_id: item.chat_id,
          scheduled_id: item.id,
          status: 'failed',
        });
        schedulePersistenceFlush();
      }
    }
  } catch (err) {
    if (isTransientSchedulerDbStartupError(err)) {
      const cause = err && typeof err === 'object' && 'cause' in err ? (err as { cause?: unknown }).cause : err;
      const msg = cause instanceof Error ? cause.message : String(err);
      console.warn(`[krug][scheduled] PostgreSQL socket not ready yet, skipping dispatch tick: ${msg}`);
    } else {
      console.error('[krug][scheduled] Dispatcher error:', err);
    }
  } finally {
    isProcessingDue = false;
  }
  return dispatched;
}

export function startScheduledMessageScheduler(intervalMs = 5_000): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    void processDueScheduledMessages();
  }, intervalMs);
  schedulerTimer.unref();
}

export function stopScheduledMessageScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

export function getScheduledQueueStats() {
  let pending = 0;
  let sent = 0;
  let failed = 0;
  for (const item of db.scheduledMessages.values()) {
    if (item.status === 'pending') pending += 1;
    else if (item.status === 'sent') sent += 1;
    else if (item.status === 'failed') failed += 1;
  }
  return { pending, sent, depth: pending, failed };
}

export const scheduledMessageRouter = Router();

scheduledMessageRouter.get('/:chat_id/scheduled', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;
  if (isPostgresScheduledPersistenceActive()) {
    try {
      const items = await listPendingScheduledForUserChatFromPostgres(chatId, userId);
      res.json({ scheduled: items.map(serializeScheduled) });
    } catch (err) {
      if (!sendDbError(err, res)) throw err;
    }
    return;
  }
  const items = getPendingForUserChat(chatId, userId).map(serializeScheduled);
  res.json({ scheduled: items });
});

scheduledMessageRouter.post('/:chat_id/scheduled', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  const dbMode = isPostgresScheduledPersistenceActive();
  if (dbMode) {
    try {
      const access = await getScheduledChatPostAccessFromPostgres(chatId, userId);
      if (!canAccessChannelPost(access)) {
        res.status(403).json({ detail: 'В канале могут публиковать только администраторы' });
        return;
      }
    } catch (err) {
      if (!sendDbError(err, res)) throw err;
      return;
    }
  } else {
    const chat = db.chats.get(chatId);
    if (!canPostInChat(chat, userId)) {
      res.status(403).json({ detail: 'В канале могут публиковать только администраторы' });
      return;
    }
  }

  const body = sanitizeText(String(req.body?.body || ''));
  if (!body) {
    res.status(400).json({ detail: 'Текст отложенного сообщения не может быть пустым' });
    return;
  }
  if (body.length > MAX_MESSAGE_LENGTH) {
    res.status(400).json({ detail: `Сообщение длиннее ${MAX_MESSAGE_LENGTH} символов` });
    return;
  }

  const parsedSendAt = parseFutureSendAt(req.body?.send_at);
  if ('error' in parsedSendAt) {
    res.status(400).json({ detail: parsedSendAt.error });
    return;
  }

  const replyToRaw = req.body?.reply_to ? Number(req.body.reply_to) : null;
  const replyTo = replyToRaw && Number.isInteger(replyToRaw) && replyToRaw > 0 ? replyToRaw : null;
  const now = nowIso();

  if (dbMode) {
    try {
      const result = await createScheduledMessageInPostgres({
        chatId,
        senderId: userId,
        body,
        replyTo,
        sendAt: parsedSendAt.iso,
        now,
        maxPendingPerUserChat: MAX_PENDING_PER_USER_CHAT,
      });
      if (result.limitExceeded) {
        res.status(400).json({ detail: `Достигнут лимит отложенных сообщений (${MAX_PENDING_PER_USER_CHAT}) в чате` });
        return;
      }
      sendToUser(userId, { event: 'scheduled_updated', chat_id: chatId, scheduled_id: result.record.id, status: 'pending' });
      res.status(201).json(serializeScheduled(result.record));
    } catch (err) {
      if (!sendDbError(err, res)) throw err;
    }
    return;
  }

  const existing = getPendingForUserChat(chatId, userId);
  if (existing.length >= MAX_PENDING_PER_USER_CHAT) {
    res.status(400).json({ detail: `Достигнут лимит отложенных сообщений (${MAX_PENDING_PER_USER_CHAT}) в чате` });
    return;
  }

  const id = ++db.seq.scheduledMessage;
  const record: ScheduledMessageRecord = {
    id,
    chat_id: chatId,
    sender_id: userId,
    body,
    reply_to: replyTo,
    send_at: parsedSendAt.iso,
    status: 'pending',
    error: null,
    sent_message_id: null,
    created_at: now,
    updated_at: now,
  };
  db.scheduledMessages.set(id, record);
  schedulePersistenceFlush();
  sendToUser(userId, { event: 'scheduled_updated', chat_id: chatId, scheduled_id: id, status: 'pending' });
  res.status(201).json(serializeScheduled(record));
});

scheduledMessageRouter.put('/:chat_id/scheduled/:id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const schedId = Number(req.params.id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  let nextBody: string | undefined;
  if (req.body?.body !== undefined) {
    const body = sanitizeText(String(req.body.body || ''));
    if (!body) {
      res.status(400).json({ detail: 'Текст отложенного сообщения не может быть пустым' });
      return;
    }
    if (body.length > MAX_MESSAGE_LENGTH) {
      res.status(400).json({ detail: `Сообщение длиннее ${MAX_MESSAGE_LENGTH} символов` });
      return;
    }
    nextBody = body;
  }

  let nextSendAt: string | undefined;
  if (req.body?.send_at !== undefined) {
    const parsedSendAt = parseFutureSendAt(req.body.send_at);
    if ('error' in parsedSendAt) {
      res.status(400).json({ detail: parsedSendAt.error });
      return;
    }
    nextSendAt = parsedSendAt.iso;
  }

  if (isPostgresScheduledPersistenceActive()) {
    try {
      const updated = await updateScheduledMessageInPostgres({
        id: schedId,
        chatId,
        senderId: userId,
        body: nextBody,
        sendAt: nextSendAt,
        now: nowIso(),
      });
      if (!updated) {
        res.status(404).json({ detail: 'Отложенное сообщение не найдено' });
        return;
      }
      sendToUser(userId, { event: 'scheduled_updated', chat_id: chatId, scheduled_id: schedId, status: 'pending' });
      res.json(serializeScheduled(updated));
    } catch (err) {
      if (!sendDbError(err, res)) throw err;
    }
    return;
  }

  const rec = db.scheduledMessages.get(schedId);
  if (!rec || rec.chat_id !== chatId || rec.sender_id !== userId || rec.status !== 'pending') {
    res.status(404).json({ detail: 'Отложенное сообщение не найдено' });
    return;
  }
  if (nextBody !== undefined) rec.body = nextBody;
  if (nextSendAt !== undefined) rec.send_at = nextSendAt;
  rec.updated_at = nowIso();
  schedulePersistenceFlush();
  sendToUser(userId, { event: 'scheduled_updated', chat_id: chatId, scheduled_id: schedId, status: 'pending' });
  res.json(serializeScheduled(rec));
});

scheduledMessageRouter.delete('/:chat_id/scheduled/:id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const schedId = Number(req.params.id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  if (isPostgresScheduledPersistenceActive()) {
    try {
      const deleted = await deleteScheduledMessageFromPostgres(schedId, chatId, userId);
      if (!deleted) {
        res.status(404).json({ detail: 'Отложенное сообщение не найдено' });
        return;
      }
      sendToUser(userId, { event: 'scheduled_updated', chat_id: chatId, scheduled_id: schedId, status: 'cancelled' });
      res.json({ deleted: true, id: schedId });
    } catch (err) {
      if (!sendDbError(err, res)) throw err;
    }
    return;
  }

  const rec = db.scheduledMessages.get(schedId);
  if (!rec || rec.chat_id !== chatId || rec.sender_id !== userId) {
    res.status(404).json({ detail: 'Отложенное сообщение не найдено' });
    return;
  }

  db.scheduledMessages.delete(schedId);
  schedulePersistenceFlush();
  sendToUser(userId, { event: 'scheduled_updated', chat_id: chatId, scheduled_id: schedId, status: 'cancelled' });
  res.json({ deleted: true, id: schedId });
});

scheduledMessageRouter.post('/:chat_id/scheduled/:id/send-now', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const schedId = Number(req.params.id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  if (isPostgresScheduledPersistenceActive()) {
    let claimed: ScheduledMessageRecord | null = null;
    try {
      const access = await getScheduledChatPostAccessFromPostgres(chatId, userId);
      if (!canAccessChannelPost(access)) {
        res.status(403).json({ detail: 'В канале могут публиковать только администраторы' });
        return;
      }
      claimed = await claimScheduledMessageForSendNowFromPostgres(schedId, chatId, userId);
    } catch (err) {
      if (!sendDbError(err, res)) throw err;
      return;
    }
    if (!claimed) {
      res.status(404).json({ detail: 'Отложенное сообщение не найдено' });
      return;
    }

    try {
      const claimToken = claimed.claim_token;
      if (!claimToken) {
        res.status(409).json({ detail: 'Не удалось получить блокировку отложенного сообщения' });
        return;
      }
      const sent = await createChatMessage({
        chatId,
        userId,
        body: claimed.body,
        replyTo: claimed.reply_to,
        requireCurrentPostAccess: true,
        scheduledMessageClaim: { id: claimed.id, token: claimToken },
      });
      sendToUser(userId, {
        event: 'scheduled_updated',
        chat_id: chatId,
        scheduled_id: schedId,
        status: 'sent',
        sent_message_id: (sent as { id?: number })?.id ?? null,
      });
      res.json(sent);
    } catch (err) {
      if (claimed.claim_token) {
        await releaseScheduledMessageClaimFromPostgres({ id: claimed.id, claimToken: claimed.claim_token, status: 'pending' }).catch(() => false);
      }
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      if (err instanceof ChatActionError) {
        res.status(err.status).json({ detail: err.message });
        return;
      }
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка отправки отложенного сообщения' });
    }
    return;
  }

  const rec = db.scheduledMessages.get(schedId);
  if (!rec || rec.chat_id !== chatId || rec.sender_id !== userId || rec.status !== 'pending') {
    res.status(404).json({ detail: 'Отложенное сообщение не найдено' });
    return;
  }

  try {
    const sent = await createChatMessage({
      chatId,
      userId,
      body: rec.body,
      replyTo: rec.reply_to,
    });
    db.scheduledMessages.delete(schedId);
    schedulePersistenceFlush();
    sendToUser(userId, {
      event: 'scheduled_updated',
      chat_id: chatId,
      scheduled_id: schedId,
      status: 'sent',
      sent_message_id: (sent as { id?: number })?.id ?? null,
    });
    res.json(sent);
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка отправки отложенного сообщения' });
  }
});
