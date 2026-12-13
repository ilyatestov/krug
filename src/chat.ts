import { Router, type Response } from 'express';
import { requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { cacheDeleteByPrefix, cacheGet, cacheSet, makeKey } from './cache.ts';
import {
  deleteChatInDb,
  deleteChatMemberInDb,
  isDbPersistenceActive,
  queryChatMessagesFromDb,
  searchMessagesRussianFts,
  syncChat,
  syncChatMember,
  syncMessage,
  syncMessageEdit,
  syncNotification,
  syncPoll,
  syncPollVotes,
  syncReaction,
} from './db/repository.ts';
import { logAction } from './logging.ts';
import { notifyMentionEmails } from './mailer.ts';
import { dispatchWebPushToUser } from './push.ts';
import {
  addChatMember,
  addMessage,
  addPoll,
  db,
  deleteChatMessages,
  getChatMember,
  getChatMembers,
  getChatMessages,
  getMessageReactions,
  getPollByMessageId,
  getPollVotes,
  getUserChatIds,
  isChatMember,
  nowIso,
  removeAllChatMembers,
  removeChatMember,
  setPollVotesForUser,
  toggleMessageReaction,
  type ChatRecord,
  type MessageRecord,
  type PollRecord,
} from './store.ts';
import { dispatchWebhook } from './webhooks.ts';
import { broadcastChat, notifyNewMessage } from './ws.ts';

export const chatRouter = Router();

const VALID_CHAT_KINDS = new Set(['direct', 'group', 'topic']);
export const MAX_MESSAGE_LENGTH = 4000;

export class ChatActionError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function getChatRole(chatId: number, userId: number): string | null {
  return getChatMember(chatId, userId)?.role ?? null;
}

function isSystemAdmin(userId: number): boolean {
  return db.users.get(userId)?.role === 'admin';
}

function ensureChatMember(chatId: number, userId: number, res: Response): boolean {
  if (!isChatMember(chatId, userId) && !isSystemAdmin(userId)) {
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

function invalidateChatCache(chatId: number): void {
  cacheDeleteByPrefix(`chat:${chatId}:`);
  cacheDeleteByPrefix('chatslist:');
}

export function extractMentionedUsernames(text: string): string[] {
  const found = new Set<string>();
  const re = /(?:^|[\s(])@([A-Za-z0-9_.-]{2,32})\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    found.add(m[1].toLowerCase());
  }
  return Array.from(found);
}

export function buildPollView(poll: PollRecord, viewerUserId?: number) {
  const votes = getPollVotes(poll.id);
  const counts = new Map<number, number>();
  const uniqueVoters = new Set<number>();
  const myOptionIds: number[] = [];
  for (const v of votes) {
    counts.set(v.option_id, (counts.get(v.option_id) || 0) + 1);
    uniqueVoters.add(v.user_id);
    if (viewerUserId !== undefined && v.user_id === viewerUserId) {
      myOptionIds.push(v.option_id);
    }
  }
  return {
    id: poll.id,
    chat_id: poll.chat_id,
    message_id: poll.message_id,
    creator_id: poll.creator_id,
    question: poll.question,
    allows_multiple: poll.allows_multiple,
    is_closed: poll.is_closed,
    created_at: poll.created_at,
    closed_at: poll.closed_at,
    total_votes: votes.length,
    total_voters: uniqueVoters.size,
    my_option_ids: myOptionIds,
    options: poll.options.map((opt) => ({
      id: opt.id,
      text: opt.text,
      votes: counts.get(opt.id) || 0,
    })),
  };
}

export function enrichMessage(m: MessageRecord, viewerUserId?: number) {
  const sender = db.users.get(m.sender_id);
  const file = m.file_id ? db.files.get(m.file_id) : undefined;
  const replyMsg = m.reply_to ? db.messages.get(m.reply_to) : undefined;
  const reactionCounts: Record<string, number> = {};
  for (const r of getMessageReactions(m.id)) {
    reactionCounts[r.emoji] = (reactionCounts[r.emoji] || 0) + 1;
  }
  const poll = m.msg_type === 'poll' ? getPollByMessageId(m.id) : undefined;
  return {
    ...m,
    sender_username: sender ? sender.display_name || sender.username : null,
    file: file
      ? { id: file.id, filename: file.filename, mime_type: file.mime_type, size: file.size }
      : null,
    reply_preview: replyMsg && replyMsg.chat_id === m.chat_id && !replyMsg.is_deleted
      ? { id: replyMsg.id, body: replyMsg.body.slice(0, 80) }
      : null,
    reactions: reactionCounts,
    poll: poll ? buildPollView(poll, viewerUserId) : null,
  };
}

export interface CreateChatMessageInput {
  chatId: number;
  userId: number;
  body?: unknown;
  msgType?: unknown;
  fileId?: number | null;
  replyTo?: number | null;
  forwardedFrom?: number | null;
  allowForwardedFile?: boolean;
  pollDraft?: {
    question: string;
    options: string[];
    allowsMultiple: boolean;
  };
}

export function createChatMessage(input: CreateChatMessageInput) {
  const { chatId, userId } = input;
  if (!isChatMember(chatId, userId) && !isSystemAdmin(userId)) {
    throw new ChatActionError(403, 'Доступ запрещен');
  }

  const fileId = input.fileId !== undefined && input.fileId !== null ? Number(input.fileId) : null;
  if (fileId !== null) {
    const f = db.files.get(fileId);
    const forwardedAllowed =
      Boolean(input.allowForwardedFile) &&
      f &&
      (f.uploader_id === userId || isSystemAdmin(userId) || (f.chat_id !== null && isChatMember(f.chat_id, userId)));
    if (!f || (!forwardedAllowed && f.uploader_id !== userId && f.chat_id !== chatId && !isSystemAdmin(userId))) {
      throw new ChatActionError(403, 'Недопустимый идентификатор вложения');
    }
  }

  const replyTo = input.replyTo !== undefined && input.replyTo !== null ? Number(input.replyTo) : null;
  if (replyTo !== null) {
    const replyTarget = db.messages.get(replyTo);
    if (!replyTarget || replyTarget.chat_id !== chatId || replyTarget.is_deleted) {
      throw new ChatActionError(400, 'Целевое сообщение для ответа не найдено в этом чате');
    }
  }

  const rawBody = input.body !== undefined && input.body !== null ? String(input.body) : '';
  const body = rawBody ? sanitizeText(rawBody) : (fileId ? '📎 Файл' : '');
  if (!body) {
    throw new ChatActionError(400, 'Сообщение не может быть пустым');
  }
  if (body.length > MAX_MESSAGE_LENGTH) {
    throw new ChatActionError(400, `Сообщение слишком длинное (максимум ${MAX_MESSAGE_LENGTH} символов)`);
  }

  const now = nowIso();
  const messageId = ++db.seq.message;
  const forwardedFrom =
    input.forwardedFrom !== undefined && input.forwardedFrom !== null ? Number(input.forwardedFrom) : null;
  const msg: MessageRecord = {
    id: messageId,
    chat_id: chatId,
    sender_id: userId,
    body,
    msg_type: fileId ? String(input.msgType || 'file') : String(input.msgType || 'text'),
    file_id: fileId,
    reply_to: replyTo,
    forwarded_from: forwardedFrom,
    created_at: now,
    edited_at: null,
    read_at: null,
    delivered_at: now,
    is_deleted: 0,
    deleted_by: null,
  };
  addMessage(msg);
  syncMessage(msg);

  if (input.pollDraft) {
    const pollId = ++db.seq.poll;
    const pollRec: PollRecord = {
      id: pollId,
      chat_id: chatId,
      message_id: messageId,
      creator_id: userId,
      question: input.pollDraft.question,
      options: input.pollDraft.options.map((text, idx) => ({ id: idx + 1, text })),
      allows_multiple: input.pollDraft.allowsMultiple,
      is_closed: false,
      created_at: now,
      closed_at: null,
    };
    addPoll(pollRec);
    syncPoll(pollRec);
  }

  const chat = db.chats.get(chatId);
  if (chat) {
    chat.updated_at = now;
    syncChat(chat);
  }

  const sender = db.users.get(userId);
  const senderName = sender?.display_name || sender?.username || `#${userId}`;
  const mentionedLower = new Set(extractMentionedUsernames(body));
  const members = getChatMembers(chatId);
  const recipientIds: number[] = [];

  for (const m of members) {
    if (m.user_id !== userId) {
      const memberUser = db.users.get(m.user_id);
      const isMentioned = Boolean(memberUser && mentionedLower.has(memberUser.username.toLowerCase()));
      if (m.muted === 1 && !isMentioned) {
        continue;
      }
      recipientIds.push(m.user_id);
      if (!memberUser || memberUser.notify_enabled || isMentioned) {
        const notif = {
          id: ++db.seq.notification,
          user_id: m.user_id,
          type: isMentioned ? 'mention' : 'message',
          chat_id: chatId,
          message_id: messageId,
          text: isMentioned
            ? `@${sender?.username || senderName} упомянул(а) вас в чате «${chat?.title || '#' + chatId}»`
            : `Новое сообщение в чате #${chatId}`,
          is_read: 0,
          created_at: now,
        };
        db.notifications.push(notif);
        syncNotification(notif);
        void dispatchWebPushToUser(m.user_id, {
          title: isMentioned
            ? `${senderName} упомянул(а) вас`
            : chat?.title || 'Круг',
          body: `${senderName}: ${body.slice(0, 120)}`,
          url: '/',
          tag: `chat-${chatId}`,
        }).catch(() => {});
      }
    }
  }

  notifyMentionEmails(chatId, senderName, body, recipientIds);
  invalidateChatCache(chatId);
  const payload = enrichMessage(msg, userId);
  notifyNewMessage(chatId, payload, userId);
  dispatchWebhook('new_message', payload);
  schedulePersistenceFlush(true);
  return payload;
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
    syncChat(chat);
    const ownerMember = {
      chat_id: chatId,
      user_id: userId,
      role: 'owner',
      joined_at: now,
      last_read_at: null,
    };
    addChatMember(ownerMember);
    syncChatMember(ownerMember);
    for (const uid of memberIds) {
      const targetId = Number(uid);
      if (targetId !== userId && db.users.has(targetId) && !isChatMember(chatId, targetId)) {
        const m = {
          chat_id: chatId,
          user_id: targetId,
          role: 'member',
          joined_at: now,
          last_read_at: null,
        };
        addChatMember(m);
        syncChatMember(m);
      }
    }
    invalidateChatCache(chatId);
    schedulePersistenceFlush(true);
    logAction(userId, 'chat_created', `chat_id=${chatId}`, req.ip || '');
    dispatchWebhook('chat_created', chat);
    res.json(chat);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка создания чата' });
  }
});

export function countUnreadMessages(chatId: number, userId: number): number {
  const member = getChatMember(chatId, userId);
  if (!member) return 0;
  const lastReadAt = member.last_read_at;
  const list = getChatMessages(chatId);
  let count = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m.is_deleted || m.sender_id === userId) continue;
    if (!lastReadAt || m.created_at > lastReadAt) {
      count += 1;
    } else if (m.created_at <= lastReadAt) {
      break;
    }
  }
  return count;
}

function getLastChatPreview(chatId: number) {
  const list = getChatMessages(chatId);
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m.is_deleted) continue;
    const sender = db.users.get(m.sender_id);
    return {
      id: m.id,
      body: m.body.slice(0, 80),
      sender_username: sender ? sender.display_name || sender.username : null,
      created_at: m.created_at,
    };
  }
  return null;
}

chatRouter.get('/', requireUser, (req: AuthenticatedRequest, res: Response) => {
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

  const userChatIds = getUserChatIds(userId);
  const items: ChatRecord[] = [];
  for (const cid of userChatIds) {
    const c = db.chats.get(cid);
    if (!c) continue;
    if (c.is_archived !== archived) continue;
    if (q && !(c.title || '').toLowerCase().includes(q)) continue;
    items.push(c);
  }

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
    member_count: getChatMembers(c.id).length,
    muted: getChatMember(c.id, userId)?.muted || 0,
    unread_count: countUnreadMessages(c.id, userId),
    last_message_preview: getLastChatPreview(c.id),
  }));

  const payload = { items: paged, page, per_page: perPage, total };
  cacheSet(cacheKey, payload, 60);
  res.json(payload);
});

function buildPinnedPreview(chat: ChatRecord) {
  if (!chat.pinned_message_id) return null;
  const pinned = db.messages.get(chat.pinned_message_id);
  if (!pinned || pinned.chat_id !== chat.id || pinned.is_deleted) return null;
  const sender = db.users.get(pinned.sender_id);
  return {
    id: pinned.id,
    body: pinned.body.slice(0, 160),
    sender_username: sender ? sender.display_name || sender.username : null,
    created_at: pinned.created_at,
  };
}

chatRouter.get('/:chat_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const member = getChatMember(chatId, userId);
  const myMuted = member?.muted || 0;
  const myLastReadAt = member?.last_read_at || null;
  const cacheKey = `chat:${chatId}:info`;
  const cached = cacheGet<Record<string, unknown>>(cacheKey);
  if (cached) {
    res.json({ ...cached, my_role: getChatRole(chatId, userId), muted: myMuted, last_read_at: myLastReadAt });
    return;
  }

  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }

  const members = getChatMembers(chatId).map((m) => {
    const u = db.users.get(m.user_id);
    const p = db.presence.get(m.user_id);
    return {
      user_id: m.user_id,
      role: m.role,
      joined_at: m.joined_at,
      username: u?.username || '',
      display_name: u?.display_name || null,
      is_online: p?.is_online || 0,
    };
  });

  const payload = {
    ...chat,
    members,
    pinned_message: buildPinnedPreview(chat),
  };
  cacheSet(cacheKey, payload, 120);
  res.json({ ...payload, my_role: getChatRole(chatId, userId), muted: myMuted, last_read_at: myLastReadAt });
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
    syncChat(chat);
    invalidateChatCache(chatId);
    schedulePersistenceFlush();
    logAction(userId, 'chat_updated', `chat_id=${chatId}`, req.ip || '');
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
  removeAllChatMembers(chatId);
  deleteChatMessages(chatId);
  deleteChatInDb(chatId);
  invalidateChatCache(chatId);
  schedulePersistenceFlush(true);
  logAction(userId, 'chat_deleted', `chat_id=${chatId}`, req.ip || '');
  res.json({ message: 'Чат удален' });
});

chatRouter.post('/:chat_id/archive', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!ensureChatAdmin(chatId, req.userId!, res)) return;
  const chat = db.chats.get(chatId);
  if (chat) {
    chat.is_archived = 1;
    chat.updated_at = nowIso();
    syncChat(chat);
  }
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  res.json({ message: 'Чат архивирован' });
});

chatRouter.post('/:chat_id/unarchive', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!ensureChatAdmin(chatId, req.userId!, res)) return;
  const chat = db.chats.get(chatId);
  if (chat) {
    chat.is_archived = 0;
    chat.updated_at = nowIso();
    syncChat(chat);
  }
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  res.json({ message: 'Чат восстановлен из архива' });
});

chatRouter.post('/:chat_id/pin', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }
  if (chat.kind !== 'direct' && !ensureChatAdmin(chatId, userId, res)) {
    return;
  }

  const rawId = req.body?.message_id;
  if (rawId === null || rawId === undefined || rawId === '') {
    chat.pinned_message_id = null;
    chat.updated_at = nowIso();
    syncChat(chat);
    invalidateChatCache(chatId);
    broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, pinned_message_id: null, pinned_message: null }, 0);
    schedulePersistenceFlush();
    logAction(userId, 'message_unpinned', `chat_id=${chatId}`, req.ip || '');
    res.json({ pinned_message_id: null, pinned_message: null });
    return;
  }

  const messageId = Number(rawId);
  const msg = db.messages.get(messageId);
  if (!msg || msg.chat_id !== chatId || msg.is_deleted) {
    res.status(404).json({ detail: 'Сообщение для закрепления не найдено в этом чате' });
    return;
  }

  chat.pinned_message_id = messageId;
  chat.updated_at = nowIso();
  syncChat(chat);
  const pinnedMessage = buildPinnedPreview(chat);
  invalidateChatCache(chatId);
  broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, pinned_message_id: messageId, pinned_message: pinnedMessage }, 0);
  schedulePersistenceFlush();
  logAction(userId, 'message_pinned', `chat_id=${chatId} message_id=${messageId}`, req.ip || '');
  res.json({ pinned_message_id: messageId, pinned_message: pinnedMessage });
});

chatRouter.post('/:chat_id/mute', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const member = getChatMember(chatId, userId);
  if (!member) {
    res.status(404).json({ detail: 'Участник чата не найден' });
    return;
  }
  const nextMuted = req.body?.muted === undefined ? (member.muted ? 0 : 1) : (req.body.muted ? 1 : 0);
  member.muted = nextMuted;
  syncChatMember(member);
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  res.json({ chat_id: chatId, muted: nextMuted });
});

chatRouter.get('/:chat_id/members', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!ensureChatMember(chatId, req.userId!, res)) return;
  const members = getChatMembers(chatId).map((m) => {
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
  if (!isChatMember(chatId, targetUserId)) {
    const now = nowIso();
    const m = {
      chat_id: chatId,
      user_id: targetUserId,
      role,
      joined_at: now,
      last_read_at: null,
    };
    addChatMember(m);
    syncChatMember(m);
    const notif = {
      id: ++db.seq.notification,
      user_id: targetUserId,
      type: 'member_added',
      chat_id: chatId,
      message_id: null,
      text: `Вы добавлены в чат #${chatId}`,
      is_read: 0,
      created_at: now,
    };
    db.notifications.push(notif);
    syncNotification(notif);
    invalidateChatCache(chatId);
    schedulePersistenceFlush();
    logAction(req.userId!, 'member_added', `chat_id=${chatId} user=${targetUserId}`, req.ip || '');
    dispatchWebhook('member_added', { chat_id: chatId, user_id: targetUserId });
  }
  res.json({ message: 'Участник успешно добавлен' });
});

chatRouter.put('/:chat_id/members/:target_user_id/role', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const targetUserId = Number(req.params.target_user_id);
  if (!ensureChatAdmin(chatId, req.userId!, res)) return;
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
  member.role = role;
  syncChatMember(member);
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  logAction(req.userId!, 'member_role_changed', `chat_id=${chatId} user=${targetUserId} role=${role}`, req.ip || '');
  res.json({ message: 'Роль обновлена' });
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
  removeChatMember(chatId, targetUserId);
  deleteChatMemberInDb(chatId, targetUserId);
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  logAction(userId, 'member_removed', `chat_id=${chatId} user=${targetUserId}`, req.ip || '');
  res.json({ message: 'Участник удален' });
});

chatRouter.post('/:chat_id/messages', requireUser, (req: AuthenticatedRequest, res: Response) => {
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

chatRouter.get('/:chat_id/messages', requireUser, async (req: AuthenticatedRequest, res: Response) => {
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

chatRouter.get('/:chat_id/messages/search', requireUser, async (req: AuthenticatedRequest, res: Response) => {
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

chatRouter.post('/:chat_id/messages/bulk-delete', requireUser, (req: AuthenticatedRequest, res: Response) => {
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
    if (chat && chat.pinned_message_id && deletedIds.has(chat.pinned_message_id)) {
      chat.pinned_message_id = null;
      chat.updated_at = nowIso();
      syncChat(chat);
      broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, pinned_message_id: null, pinned_message: null }, 0);
    }
    invalidateChatCache(chatId);
    broadcastChat(chatId, { event: 'messages_deleted', chat_id: chatId, message_ids: Array.from(deletedIds) }, 0);
    schedulePersistenceFlush();
    logAction(userId, 'messages_bulk_deleted', `chat_id=${chatId} count=${deleted}`, req.ip || '');
  }
  res.json({ deleted });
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
    syncMessage(msg);
    invalidateChatCache(chatId);
    const enriched = enrichMessage(msg);
    broadcastChat(chatId, { event: 'message_edited', chat_id: chatId, message: enriched }, 0);
    schedulePersistenceFlush();
    res.json(enriched);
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
  syncMessage(msg);
  const chat = db.chats.get(chatId);
  if (chat && chat.pinned_message_id === messageId) {
    chat.pinned_message_id = null;
    chat.updated_at = nowIso();
    syncChat(chat);
    broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, pinned_message_id: null, pinned_message: null }, 0);
  }
  invalidateChatCache(chatId);
  broadcastChat(chatId, { event: 'message_deleted', chat_id: chatId, message_id: messageId }, 0);
  schedulePersistenceFlush();
  logAction(userId, 'message_deleted', `chat_id=${chatId} message_id=${messageId}`, req.ip || '');
  res.json({ message: 'Сообщение удалено' });
});

chatRouter.post('/:chat_id/messages/read', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const ids: number[] = Array.isArray(req.body)
    ? req.body
    : Array.isArray(req.body?.message_ids)
      ? req.body.message_ids
      : [];
  const now = nowIso();
  let marked = 0;
  let maxMsgCreatedAt = '';
  for (const id of ids) {
    const msg = db.messages.get(Number(id));
    if (msg && msg.chat_id === chatId) {
      if (msg.created_at > maxMsgCreatedAt) maxMsgCreatedAt = msg.created_at;
      if (!msg.read_at) {
        msg.read_at = now;
        syncMessage(msg);
        marked += 1;
      }
    }
  }
  const member = getChatMember(chatId, userId);
  if (member) {
    const effectiveLastRead = maxMsgCreatedAt && maxMsgCreatedAt > now ? maxMsgCreatedAt : now;
    member.last_read_at = effectiveLastRead;
    syncChatMember(member);
    invalidateChatCache(chatId);
    schedulePersistenceFlush();
  }
  if (marked > 0) {
    broadcastChat(chatId, { event: 'messages_read', chat_id: chatId, reader_id: userId, message_ids: ids }, userId);
  }
  res.json({ marked });
});

chatRouter.post('/:chat_id/typing', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;
  const sender = db.users.get(userId);
  broadcastChat(
    chatId,
    {
      event: 'typing',
      chat_id: chatId,
      user_id: userId,
      username: sender ? sender.display_name || sender.username : '',
    },
    userId
  );
  res.json({ ok: true });
});

chatRouter.post('/:chat_id/polls', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  try {
    const question = sanitizeText(String(req.body?.question || '')).trim();
    if (!question || question.length > 300) {
      res.status(400).json({ detail: 'Укажите вопрос опроса (до 300 символов)' });
      return;
    }
    const rawOptions = Array.isArray(req.body?.options) ? req.body.options : [];
    const seen = new Set<string>();
    const options: string[] = [];
    for (const item of rawOptions) {
      const text = sanitizeText(String(item || '')).trim();
      if (!text) continue;
      if (text.length > 120) {
        res.status(400).json({ detail: 'Вариант ответа не должен превышать 120 символов' });
        return;
      }
      const key = text.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        options.push(text);
      }
    }
    if (options.length < 2 || options.length > 10) {
      res.status(400).json({ detail: 'Укажите от 2 до 10 уникальных вариантов ответа' });
      return;
    }

    const allowsMultiple = Boolean(req.body?.allows_multiple);
    const payload = createChatMessage({
      chatId,
      userId,
      body: `📊 Опрос: ${question}`,
      msgType: 'poll',
      pollDraft: { question, options, allowsMultiple },
    });
    logAction(userId, 'poll_created', `chat_id=${chatId} poll_id=${payload.poll?.id ?? 0}`, req.ip || '');
    res.json(payload);
  } catch (err) {
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка создания опроса' });
  }
});

chatRouter.post('/:chat_id/polls/:poll_id/vote', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const pollId = Number(req.params.poll_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const poll = db.polls.get(pollId);
  if (!poll || poll.chat_id !== chatId) {
    res.status(404).json({ detail: 'Опрос не найден' });
    return;
  }
  if (poll.is_closed) {
    res.status(400).json({ detail: 'Голосование в этом опросе уже закрыто' });
    return;
  }

  const validOptionIds = new Set(poll.options.map((o) => o.id));
  const currentUserVotes = getPollVotes(pollId)
    .filter((v) => v.user_id === userId)
    .map((v) => v.option_id);

  let nextOptionIds: number[] = [];
  if (Array.isArray(req.body?.option_ids)) {
    const requested = req.body.option_ids.map(Number).filter((id: number) => Number.isInteger(id));
    for (const oid of requested) {
      if (!validOptionIds.has(oid)) {
        res.status(400).json({ detail: 'Указан несуществующий вариант ответа' });
        return;
      }
    }
    nextOptionIds = Array.from(new Set(requested));
    if (!poll.allows_multiple && nextOptionIds.length > 1) {
      res.status(400).json({ detail: 'В этом опросе можно выбрать только один вариант' });
      return;
    }
  } else {
    const optionId = Number(req.body?.option_id);
    if (!Number.isInteger(optionId) || !validOptionIds.has(optionId)) {
      res.status(400).json({ detail: 'Укажите корректный option_id' });
      return;
    }
    if (poll.allows_multiple) {
      const nextSet = new Set(currentUserVotes);
      if (nextSet.has(optionId)) nextSet.delete(optionId);
      else nextSet.add(optionId);
      nextOptionIds = Array.from(nextSet);
    } else {
      nextOptionIds = currentUserVotes.includes(optionId) && currentUserVotes.length === 1 ? [] : [optionId];
    }
  }

  const savedVotes = setPollVotesForUser(pollId, userId, nextOptionIds);
  syncPollVotes(pollId, userId, savedVotes);
  invalidateChatCache(chatId);
  schedulePersistenceFlush();

  broadcastChat(
    chatId,
    {
      event: 'poll_updated',
      chat_id: chatId,
      message_id: poll.message_id,
      poll: buildPollView(poll),
      voter_id: userId,
      voter_option_ids: nextOptionIds,
    },
    0
  );

  res.json({ poll: buildPollView(poll, userId) });
});

chatRouter.post('/:chat_id/polls/:poll_id/close', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const pollId = Number(req.params.poll_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const poll = db.polls.get(pollId);
  if (!poll || poll.chat_id !== chatId) {
    res.status(404).json({ detail: 'Опрос не найден' });
    return;
  }

  const role = getChatRole(chatId, userId);
  const canClose = poll.creator_id === userId || role === 'owner' || role === 'admin' || isSystemAdmin(userId);
  if (!canClose) {
    res.status(403).json({ detail: 'Недостаточно прав для закрытия опроса' });
    return;
  }

  if (!poll.is_closed) {
    poll.is_closed = true;
    poll.closed_at = nowIso();
    syncPoll(poll);
    invalidateChatCache(chatId);
    schedulePersistenceFlush();
  }

  broadcastChat(
    chatId,
    { event: 'poll_updated', chat_id: chatId, message_id: poll.message_id, poll: buildPollView(poll) },
    0
  );
  res.json({ poll: buildPollView(poll, userId) });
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

chatRouter.post('/:chat_id/messages/:message_id/forward', requireUser, (req: AuthenticatedRequest, res: Response) => {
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
    });
    logAction(userId, 'message_forwarded', `from=${chatId}:${messageId} to=${targetChatId}`, req.ip || '');
    res.json(created);
  } catch (err) {
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка пересылки сообщения' });
  }
});
