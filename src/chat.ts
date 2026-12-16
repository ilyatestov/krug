import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { cacheDeleteByPrefix, cacheGet, cacheSet, makeKey } from './cache.ts';
import {
  deleteChatInDb,
  deleteChatMemberInDb,
  isDbPersistenceActive,
  queryChatMessagesFromDb,
  searchGlobalMessagesInDb,
  searchMessagesRussianFts,
  syncChat,
  syncChatMember,
  syncMessage,
  syncMessageEdit,
  syncNotification,
  syncPoll,
  syncReaction,
} from './db/repository.ts';
import { logAction } from './logging.ts';
import {
  cleanupTempFile,
  deleteFileRecordByAvatarPath,
  FileQuotaError,
  storeAvatarImageBuffer,
  storeAvatarImageFile,
  uploadAvatarMiddleware,
} from './files.ts';
import { extractAllHttpUrls, extractFirstHttpUrl, fetchLinkPreview, getCachedLinkPreview } from './linkPreview.ts';
import { notifyMentionEmails } from './mailer.ts';
import { buildPollView, createPollRouter } from './polls.ts';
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
  getUserChatIds,
  isChatMember,
  nowIso,
  removeAllChatMembers,
  removeChatMember,
  toggleMessageReaction,
  type ChatMemberRecord,
  type ChatRecord,
  type MessageRecord,
  type PollRecord,
} from './store.ts';
import { dispatchWebhook } from './webhooks.ts';
import { broadcastChat, notifyNewMessage } from './ws.ts';

export { buildPollView };

export const chatRouter = Router();
export const inviteRouter = Router();
export const searchRouter = Router();

const VALID_CHAT_KINDS = new Set(['direct', 'group', 'topic', 'channel']);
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

function canPostInChat(chat: ChatRecord | undefined, userId: number): boolean {
  if (!chat) return false;
  if (chat.kind !== 'channel') return true;
  const role = getChatRole(chat.id, userId);
  return role === 'owner' || role === 'admin' || isSystemAdmin(userId);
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

function isSavedMessagesChat(chat: ChatRecord, members: ChatMemberRecord[], userId: number): boolean {
  return chat.kind === 'direct' && members.length === 1 && members[0].user_id === userId;
}

function sanitizeChatPublic(chat: ChatRecord): Omit<ChatRecord, 'invite_token'> {
  const { invite_token: _inviteToken, ...pub } = chat;
  return pub;
}

function resolveChatTitleForViewer(
  chat: ChatRecord,
  members: ChatMemberRecord[],
  viewerId: number
): string | null {
  if (isSavedMessagesChat(chat, members, viewerId)) {
    return 'Избранное';
  }
  if (chat.kind === 'direct' && members.length === 2 && members.some((m) => m.user_id === viewerId)) {
    const peerMember = members.find((m) => m.user_id !== viewerId);
    const peerUser = peerMember ? db.users.get(peerMember.user_id) : undefined;
    if (peerUser) {
      return peerUser.display_name || peerUser.username;
    }
  }
  return chat.title;
}

function findChatByInviteToken(token: string): ChatRecord | null {
  for (const chat of db.chats.values()) {
    if (chat.invite_token && chat.invite_token === token) {
      return chat;
    }
  }
  return null;
}

function isValidInviteTokenSyntax(raw: string): boolean {
  return /^[A-Za-z0-9_-]{12,64}$/.test(raw);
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
    sender_avatar_path: sender?.avatar_path || null,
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
  voiceDurationSec?: unknown;
  pollDraft?: {
    question: string;
    options: string[];
    allowsMultiple: boolean;
  };
}

function normalizeVoiceDurationSec(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(3600, Math.round(n));
}

function scheduleLinkPreviewEnrichment(msg: MessageRecord): void {
  if (process.env['KRUG_DISABLE_LINK_PREVIEW'] === '1') return;
  const firstUrl = extractFirstHttpUrl(msg.body);
  if (!firstUrl) return;
  const expectedBody = msg.body;
  void fetchLinkPreview(firstUrl)
    .then((preview) => {
      if (!preview) return;
      const latest = db.messages.get(msg.id);
      if (!latest || latest.is_deleted || latest.body !== expectedBody) return;
      latest.link_preview = preview;
      syncMessage(latest);
      invalidateChatCache(latest.chat_id);
      schedulePersistenceFlush();
      broadcastChat(latest.chat_id, { event: 'message_edited', chat_id: latest.chat_id, message: enrichMessage(latest) }, 0);
    })
    .catch(() => {});
}

export function createChatMessage(input: CreateChatMessageInput) {
  const { chatId, userId } = input;
  if (!isChatMember(chatId, userId) && !isSystemAdmin(userId)) {
    throw new ChatActionError(403, 'Доступ запрещен');
  }
  const targetChat = db.chats.get(chatId);
  if (!canPostInChat(targetChat, userId)) {
    throw new ChatActionError(403, 'В канале могут публиковать только администраторы');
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

  const resolvedMsgType = fileId ? String(input.msgType || 'file') : String(input.msgType || 'text');
  const rawBody = input.body !== undefined && input.body !== null ? String(input.body) : '';
  const defaultAttachBody = resolvedMsgType === 'voice' ? '🎤 Голосовое сообщение' : '📎 Файл';
  const body = rawBody ? sanitizeText(rawBody) : (fileId ? defaultAttachBody : '');
  if (!body) {
    throw new ChatActionError(400, 'Сообщение не может быть пустым');
  }
  if (body.length > MAX_MESSAGE_LENGTH) {
    throw new ChatActionError(400, `Сообщение слишком длинное (максимум ${MAX_MESSAGE_LENGTH} символов)`);
  }

  const firstUrl = !fileId && !input.pollDraft ? extractFirstHttpUrl(body) : null;
  const cachedPreview = firstUrl ? getCachedLinkPreview(firstUrl) : null;
  const voiceDurationSec = resolvedMsgType === 'voice' ? normalizeVoiceDurationSec(input.voiceDurationSec) : null;

  const now = nowIso();
  const messageId = ++db.seq.message;
  const forwardedFrom =
    input.forwardedFrom !== undefined && input.forwardedFrom !== null ? Number(input.forwardedFrom) : null;
  const msg: MessageRecord = {
    id: messageId,
    chat_id: chatId,
    sender_id: userId,
    body,
    msg_type: resolvedMsgType,
    file_id: fileId,
    reply_to: replyTo,
    forwarded_from: forwardedFrom,
    link_preview: cachedPreview,
    voice_duration_sec: voiceDurationSec,
    created_at: now,
    edited_at: null,
    read_at: null,
    delivered_at: now,
    is_deleted: 0,
    deleted_by: null,
  };
  addMessage(msg);
  syncMessage(msg);
  if (firstUrl && !cachedPreview) {
    scheduleLinkPreviewEnrichment(msg);
  }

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
      res.status(400).json({ detail: 'kind должен быть direct, group, topic или channel' });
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
      pinned_message_id: null,
      pinned_message_ids: [],
      avatar_path: null,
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

function getOrCreateDirectOrSavedChat(userId: number, targetUserId: number, ip: string): ChatRecord {
  const targetUser = db.users.get(targetUserId);
  if (!targetUser || !targetUser.is_active) {
    throw new ChatActionError(404, 'Пользователь не найден');
  }

  for (const cid of getUserChatIds(userId)) {
    const c = db.chats.get(cid);
    if (!c || c.kind !== 'direct' || c.is_archived) continue;
    const members = getChatMembers(cid);
    if (targetUserId === userId) {
      if (members.length === 1 && members[0].user_id === userId) {
        if (c.title !== 'Избранное') {
          c.title = 'Избранное';
          syncChat(c);
        }
        return c;
      }
    } else if (members.length === 2 && members.some((m) => m.user_id === targetUserId)) {
      return c;
    }
  }

  const chatId = ++db.seq.chat;
  const now = nowIso();
  const title =
    targetUserId === userId
      ? 'Избранное'
      : targetUser.display_name || targetUser.username;
  const chat: ChatRecord = {
    id: chatId,
    kind: 'direct',
    title,
    description: null,
    topic: null,
    is_private: 1,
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
  if (targetUserId !== userId) {
    const peerMember = {
      chat_id: chatId,
      user_id: targetUserId,
      role: 'member',
      joined_at: now,
      last_read_at: null,
    };
    addChatMember(peerMember);
    syncChatMember(peerMember);
  }
  invalidateChatCache(chatId);
  schedulePersistenceFlush(true);
  logAction(
    userId,
    targetUserId === userId ? 'saved_chat_created' : 'direct_chat_created',
    `chat_id=${chatId} target=${targetUserId}`,
    ip
  );
  return chat;
}

chatRouter.post('/saved', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  try {
    const chat = getOrCreateDirectOrSavedChat(userId, userId, req.ip || '');
    res.json({ ...sanitizeChatPublic(chat), is_saved: true });
  } catch (err) {
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: 'Не удалось открыть «Избранное»' });
  }
});

chatRouter.post('/direct', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const targetUserId = Number(req.body?.user_id);
  if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
    res.status(400).json({ detail: 'Укажите корректный user_id' });
    return;
  }
  try {
    const chat = getOrCreateDirectOrSavedChat(userId, targetUserId, req.ip || '');
    const members = getChatMembers(chat.id);
    const isSaved = isSavedMessagesChat(chat, members, userId);
    res.json({
      ...sanitizeChatPublic(chat),
      title: resolveChatTitleForViewer(chat, members, userId),
      is_saved: isSaved,
    });
  } catch (err) {
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: 'Не удалось открыть личный чат' });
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
  const resolvedEntries: Array<{ chat: ChatRecord; resolvedTitle: string | null }> = [];
  for (const cid of userChatIds) {
    const c = db.chats.get(cid);
    if (!c) continue;
    if (c.is_archived !== archived) continue;
    const chatMembersList = getChatMembers(c.id);
    const resolvedTitle = resolveChatTitleForViewer(c, chatMembersList, userId);
    if (q && !(resolvedTitle || '').toLowerCase().includes(q)) continue;
    resolvedEntries.push({ chat: c, resolvedTitle });
  }

  const comparePrimary = (
    a: { chat: ChatRecord; resolvedTitle: string | null },
    b: { chat: ChatRecord; resolvedTitle: string | null }
  ): number => {
    if (sort === 'title') {
      return (a.resolvedTitle || '').localeCompare(b.resolvedTitle || '');
    }
    if (sort === 'created') {
      return b.chat.created_at.localeCompare(a.chat.created_at);
    }
    return (b.chat.updated_at || b.chat.created_at).localeCompare(a.chat.updated_at || a.chat.created_at);
  };

  resolvedEntries.sort((a, b) => {
    const ma = getChatMember(a.chat.id, userId);
    const mb = getChatMember(b.chat.id, userId);
    const pinA = ma?.is_pinned ? 1 : 0;
    const pinB = mb?.is_pinned ? 1 : 0;
    if (pinA !== pinB) return pinB - pinA;
    if (pinA === 1 && pinB === 1) {
      const pinDiff = (mb?.pinned_at || '').localeCompare(ma?.pinned_at || '');
      if (pinDiff !== 0) return pinDiff;
    }
    return comparePrimary(a, b);
  });

  const total = resolvedEntries.length;
  const paged = resolvedEntries.slice((page - 1) * perPage, page * perPage).map(({ chat: c, resolvedTitle }) => {
    const member = getChatMember(c.id, userId);
    const chatMembersList = getChatMembers(c.id);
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
        const canSee = Boolean(pu?.privacy_online_visible) || peerMember.user_id === userId || isSystemAdmin(userId);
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
  cacheSet(cacheKey, payload, 60);
  res.json(payload);
});

function getChatPinnedIds(chat: ChatRecord): number[] {
  const raw = Array.isArray(chat.pinned_message_ids)
    ? chat.pinned_message_ids
    : (chat.pinned_message_id ? [chat.pinned_message_id] : []);
  const valid: number[] = [];
  const seen = new Set<number>();
  for (const rawId of raw) {
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    const msg = db.messages.get(id);
    if (!msg || msg.chat_id !== chat.id || msg.is_deleted) continue;
    seen.add(id);
    valid.push(id);
  }
  return valid;
}

function setChatPinnedIds(chat: ChatRecord, ids: number[]): number[] {
  const cleaned = Array.from(
    new Set(ids.map(Number).filter((id) => Number.isInteger(id) && id > 0))
  ).slice(0, 20);
  chat.pinned_message_ids = cleaned;
  chat.pinned_message_id = cleaned[0] ?? null;
  return cleaned;
}

function buildPinnedPreviewById(chatId: number, messageId: number | null | undefined) {
  if (!messageId) return null;
  const pinned = db.messages.get(messageId);
  if (!pinned || pinned.chat_id !== chatId || pinned.is_deleted) return null;
  const sender = db.users.get(pinned.sender_id);
  return {
    id: pinned.id,
    body: pinned.body.slice(0, 160),
    msg_type: pinned.msg_type,
    sender_username: sender ? sender.display_name || sender.username : null,
    created_at: pinned.created_at,
  };
}

function buildPinnedPreview(chat: ChatRecord) {
  const ids = getChatPinnedIds(chat);
  return buildPinnedPreviewById(chat.id, ids[0] ?? null);
}

function buildPinnedMessagesList(chat: ChatRecord) {
  const ids = getChatPinnedIds(chat);
  return ids
    .map((id) => buildPinnedPreviewById(chat.id, id))
    .filter((item): item is NonNullable<ReturnType<typeof buildPinnedPreviewById>> => Boolean(item));
}

function buildChatMembersPayload(chatId: number, viewerId: number) {
  const viewerIsAdmin = isSystemAdmin(viewerId);
  return getChatMembers(chatId).map((m) => {
    const u = db.users.get(m.user_id);
    const p = db.presence.get(m.user_id);
    const canSeePresence = m.user_id === viewerId || viewerIsAdmin || Boolean(u?.privacy_online_visible);
    return {
      user_id: m.user_id,
      role: m.role,
      joined_at: m.joined_at,
      username: u?.username || '',
      display_name: u?.display_name || null,
      avatar_path: u?.avatar_path || null,
      is_online: canSeePresence ? (p?.is_online || 0) : 0,
      last_seen_at: canSeePresence ? (p?.last_seen_at || u?.last_login_at || null) : null,
    };
  });
}

chatRouter.get('/:chat_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const member = getChatMember(chatId, userId);
  const myMuted = member?.muted || 0;
  const myPinned = member?.is_pinned || 0;
  const myPinnedAt = member?.pinned_at || null;
  const myLastReadAt = member?.last_read_at || null;

  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }

  const rawMembers = getChatMembers(chatId);
  const members = buildChatMembersPayload(chatId, userId);
  const myRole = getChatRole(chatId, userId);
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
    muted: myMuted,
    is_pinned: myPinned,
    pinned_at: myPinnedAt,
    last_read_at: myLastReadAt,
  });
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
  const action = String(req.body?.action || (req.body?.unpin ? 'unpin' : 'pin')).toLowerCase();

  if (rawId === null || rawId === undefined || rawId === '') {
    setChatPinnedIds(chat, []);
    chat.updated_at = nowIso();
    syncChat(chat);
    invalidateChatCache(chatId);
    const pinPayload = {
      pinned_message_id: null,
      pinned_message_ids: [] as number[],
      pinned_message: null,
      pinned_messages: [],
    };
    broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, ...pinPayload }, 0);
    schedulePersistenceFlush();
    logAction(userId, 'message_unpinned', `chat_id=${chatId}`, req.ip || '');
    res.json(pinPayload);
    return;
  }

  const messageId = Number(rawId);
  if (action === 'unpin') {
    const remaining = getChatPinnedIds(chat).filter((id) => id !== messageId);
    const pinnedIds = setChatPinnedIds(chat, remaining);
    chat.updated_at = nowIso();
    syncChat(chat);
    const pinnedMessages = buildPinnedMessagesList(chat);
    const pinnedMessage = pinnedMessages[0] ?? null;
    invalidateChatCache(chatId);
    const pinPayload = {
      pinned_message_id: chat.pinned_message_id ?? null,
      pinned_message_ids: pinnedIds,
      pinned_message: pinnedMessage,
      pinned_messages: pinnedMessages,
    };
    broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, ...pinPayload }, 0);
    schedulePersistenceFlush();
    logAction(userId, 'message_unpinned', `chat_id=${chatId} message_id=${messageId}`, req.ip || '');
    res.json(pinPayload);
    return;
  }

  const msg = db.messages.get(messageId);
  if (!msg || msg.chat_id !== chatId || msg.is_deleted) {
    res.status(404).json({ detail: 'Сообщение для закрепления не найдено в этом чате' });
    return;
  }

  const currentIds = getChatPinnedIds(chat).filter((id) => id !== messageId);
  const nextIds = action === 'replace' ? [messageId] : [messageId, ...currentIds];
  const pinnedIds = setChatPinnedIds(chat, nextIds);
  chat.updated_at = nowIso();
  syncChat(chat);
  const pinnedMessages = buildPinnedMessagesList(chat);
  const pinnedMessage = pinnedMessages[0] ?? null;
  invalidateChatCache(chatId);
  const pinPayload = {
    pinned_message_id: chat.pinned_message_id ?? null,
    pinned_message_ids: pinnedIds,
    pinned_message: pinnedMessage,
    pinned_messages: pinnedMessages,
  };
  broadcastChat(chatId, { event: 'chat_pinned', chat_id: chatId, ...pinPayload }, 0);
  schedulePersistenceFlush();
  logAction(userId, 'message_pinned', `chat_id=${chatId} message_id=${messageId}`, req.ip || '');
  res.json(pinPayload);
});

chatRouter.post(
  '/:chat_id/avatar',
  requireUser,
  uploadAvatarMiddleware,
  async (req: AuthenticatedRequest, res: Response) => {
    const chatId = Number(req.params.chat_id);
    const userId = req.userId!;
    if (!ensureChatAdmin(chatId, userId, res)) {
      cleanupTempFile(req.file?.path);
      return;
    }

    const chat = db.chats.get(chatId);
    if (!chat) {
      cleanupTempFile(req.file?.path);
      res.status(404).json({ detail: 'Чат не найден' });
      return;
    }

    try {
      let stored: { avatar_path: string; id: number } | null = null;
      if (req.file) {
        stored = await storeAvatarImageFile(
          userId,
          req.file.originalname,
          req.file.mimetype,
          req.file.path,
          req.file.size,
          chatId
        );
      } else if (req.body?.filename && req.body?.content_base64) {
        const buf = Buffer.from(String(req.body.content_base64), 'base64');
        stored = await storeAvatarImageBuffer(
          userId,
          String(req.body.filename),
          String(req.body.mime_type || 'image/png'),
          buf,
          chatId
        );
      } else {
        res.status(400).json({ detail: 'Файл изображения не передан' });
        return;
      }

      const oldPath = chat.avatar_path;
      chat.avatar_path = stored.avatar_path;
      chat.updated_at = nowIso();
      syncChat(chat);
      deleteFileRecordByAvatarPath(oldPath);
      invalidateChatCache(chatId);
      schedulePersistenceFlush(true);
      broadcastChat(chatId, { event: 'chat_updated', chat_id: chatId, chat: sanitizeChatPublic(chat) }, 0);
      logAction(userId, 'chat_avatar_updated', `chat_id=${chatId} file_id=${stored.id}`, req.ip || '');
      res.json({ chat_id: chatId, avatar_path: chat.avatar_path });
    } catch (err) {
      const status = err instanceof FileQuotaError ? err.statusCode : 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Ошибка загрузки аватара чата' });
    } finally {
      cleanupTempFile(req.file?.path);
    }
  }
);

chatRouter.delete('/:chat_id/avatar', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatAdmin(chatId, userId, res)) return;

  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }
  const oldPath = chat.avatar_path;
  chat.avatar_path = null;
  chat.updated_at = nowIso();
  syncChat(chat);
  deleteFileRecordByAvatarPath(oldPath);
  invalidateChatCache(chatId);
  schedulePersistenceFlush(true);
  broadcastChat(chatId, { event: 'chat_updated', chat_id: chatId, chat: sanitizeChatPublic(chat) }, 0);
  logAction(userId, 'chat_avatar_deleted', `chat_id=${chatId}`, req.ip || '');
  res.json({ chat_id: chatId, avatar_path: null });
});

chatRouter.get('/:chat_id/media', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const rawTab = String(req.query.tab || 'all').toLowerCase();
  const tab = ['all', 'media', 'files', 'voice', 'links'].includes(rawTab) ? rawTab : 'all';
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 60)));
  const beforeIdRaw = req.query.before_id !== undefined ? Number(req.query.before_id) : null;
  const beforeId = beforeIdRaw !== null && Number.isFinite(beforeIdRaw) && beforeIdRaw > 0 ? beforeIdRaw : null;

  const isImageFile = (mimeType: string, filename: string) =>
    (mimeType || '').toLowerCase().startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(filename || '');

  const counts = { media: 0, files: 0, voice: 0, links: 0 };
  const matched: Array<{
    id: string;
    message_id: number;
    kind: 'media' | 'files' | 'voice' | 'links';
    created_at: string;
    sender_id: number;
    sender_username: string | null;
    body: string;
    file: { id: number; filename: string; mime_type: string; size: number } | null;
    voice_duration_sec: number | null;
    url: string | null;
    link_preview: MessageRecord['link_preview'];
  }> = [];

  const list = getChatMessages(chatId);
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m.is_deleted) continue;
    const sender = db.users.get(m.sender_id);
    const senderName = sender ? sender.display_name || sender.username : null;
    const file = m.file_id ? db.files.get(m.file_id) : undefined;
    const fileMeta = file
      ? { id: file.id, filename: file.filename, mime_type: file.mime_type, size: file.size }
      : null;

    if (m.msg_type === 'voice') {
      counts.voice += 1;
      if ((tab === 'all' || tab === 'voice') && (beforeId === null || m.id < beforeId)) {
        matched.push({
          id: `voice-${m.id}`,
          message_id: m.id,
          kind: 'voice',
          created_at: m.created_at,
          sender_id: m.sender_id,
          sender_username: senderName,
          body: m.body,
          file: fileMeta,
          voice_duration_sec: m.voice_duration_sec ?? null,
          url: null,
          link_preview: null,
        });
      }
    } else if (file && isImageFile(file.mime_type, file.filename)) {
      counts.media += 1;
      if ((tab === 'all' || tab === 'media') && (beforeId === null || m.id < beforeId)) {
        matched.push({
          id: `media-${m.id}`,
          message_id: m.id,
          kind: 'media',
          created_at: m.created_at,
          sender_id: m.sender_id,
          sender_username: senderName,
          body: m.body,
          file: fileMeta,
          voice_duration_sec: null,
          url: null,
          link_preview: null,
        });
      }
    } else if (file) {
      counts.files += 1;
      if ((tab === 'all' || tab === 'files') && (beforeId === null || m.id < beforeId)) {
        matched.push({
          id: `files-${m.id}`,
          message_id: m.id,
          kind: 'files',
          created_at: m.created_at,
          sender_id: m.sender_id,
          sender_username: senderName,
          body: m.body,
          file: fileMeta,
          voice_duration_sec: null,
          url: null,
          link_preview: null,
        });
      }
    }

    const urls = extractAllHttpUrls(m.body);
    if (urls.length > 0) {
      counts.links += urls.length;
      if ((tab === 'all' || tab === 'links') && (beforeId === null || m.id < beforeId)) {
        urls.forEach((url, idx) => {
          matched.push({
            id: `links-${m.id}-${idx}`,
            message_id: m.id,
            kind: 'links',
            created_at: m.created_at,
            sender_id: m.sender_id,
            sender_username: senderName,
            body: m.body,
            file: null,
            voice_duration_sec: null,
            url,
            link_preview: idx === 0 && m.link_preview?.url === url ? m.link_preview : null,
          });
        });
      }
    }
  }

  res.json({
    chat_id: chatId,
    tab,
    items: matched.slice(0, limit),
    counts,
  });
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

chatRouter.post('/:chat_id/pin-chat', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatMember(chatId, userId, res)) return;

  const member = getChatMember(chatId, userId);
  if (!member) {
    res.status(404).json({ detail: 'Участник чата не найден' });
    return;
  }
  const nextPinned = req.body?.pinned === undefined ? (member.is_pinned ? 0 : 1) : (req.body.pinned ? 1 : 0);
  member.is_pinned = nextPinned;
  member.pinned_at = nextPinned ? nowIso() : null;
  syncChatMember(member);
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  res.json({ chat_id: chatId, is_pinned: nextPinned, pinned_at: member.pinned_at });
});

chatRouter.post('/:chat_id/invite', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatAdmin(chatId, userId, res)) return;

  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }
  if (chat.kind === 'direct') {
    res.status(400).json({ detail: 'Для личного чата нельзя создать ссылку-приглашение' });
    return;
  }
  if (chat.is_archived) {
    res.status(400).json({ detail: 'Нельзя создать приглашение для архивного чата' });
    return;
  }

  const rotate = Boolean(req.body?.rotate);
  if (!chat.invite_token || rotate) {
    let token = '';
    do {
      token = crypto.randomBytes(16).toString('base64url');
    } while (findChatByInviteToken(token));
    chat.invite_token = token;
    chat.updated_at = nowIso();
    syncChat(chat);
    invalidateChatCache(chatId);
    schedulePersistenceFlush();
    logAction(userId, rotate ? 'invite_link_rotated' : 'invite_link_created', `chat_id=${chatId}`, req.ip || '');
  }

  res.json({
    chat_id: chatId,
    invite_token: chat.invite_token,
    invite_path: `/?invite=${chat.invite_token}`,
  });
});

chatRouter.delete('/:chat_id/invite', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!ensureChatAdmin(chatId, userId, res)) return;

  const chat = db.chats.get(chatId);
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }
  chat.invite_token = null;
  chat.updated_at = nowIso();
  syncChat(chat);
  invalidateChatCache(chatId);
  schedulePersistenceFlush();
  logAction(userId, 'invite_link_revoked', `chat_id=${chatId}`, req.ip || '');
  res.json({ chat_id: chatId, invite_token: null, revoked: true });
});

chatRouter.get('/:chat_id/members', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const viewerId = req.userId!;
  if (!ensureChatMember(chatId, viewerId, res)) return;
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
    if (chat) {
      const currentPinned = getChatPinnedIds(chat);
      const hadDeletedPin =
        (chat.pinned_message_id && deletedIds.has(chat.pinned_message_id)) ||
        (Array.isArray(chat.pinned_message_ids) && chat.pinned_message_ids.some((id) => deletedIds.has(id)));
      if (hadDeletedPin) {
        const nextPinnedIds = setChatPinnedIds(chat, currentPinned);
        chat.updated_at = nowIso();
        syncChat(chat);
        const pinnedMessages = buildPinnedMessagesList(chat);
        broadcastChat(
          chatId,
          {
            event: 'chat_pinned',
            chat_id: chatId,
            pinned_message_id: chat.pinned_message_id ?? null,
            pinned_message_ids: nextPinnedIds,
            pinned_message: pinnedMessages[0] ?? null,
            pinned_messages: pinnedMessages,
          },
          0
        );
      }
    }
    invalidateChatCache(chatId);
    broadcastChat(chatId, { event: 'messages_deleted', chat_id: chatId, message_ids: Array.from(deletedIds) }, 0);
    schedulePersistenceFlush();
    logAction(userId, 'messages_bulk_deleted', `chat_id=${chatId} count=${deleted}`, req.ip || '');
  }
  res.json({ deleted });
});

chatRouter.post('/:chat_id/messages/bulk-forward', requireUser, (req: AuthenticatedRequest, res: Response) => {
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
    logAction(userId, 'messages_bulk_forwarded', `from=${chatId} to=${targetChatId} count=${created.length}`, req.ip || '');
    res.json({ forwarded: created, count: created.length });
  } catch (err) {
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка пересылки сообщений' });
  }
});

chatRouter.put('/:chat_id/messages/:message_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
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
  if (chat) {
    const hadPin =
      chat.pinned_message_id === messageId ||
      (Array.isArray(chat.pinned_message_ids) && chat.pinned_message_ids.includes(messageId));
    if (hadPin) {
      const nextPinnedIds = setChatPinnedIds(chat, getChatPinnedIds(chat));
      chat.updated_at = nowIso();
      syncChat(chat);
      const pinnedMessages = buildPinnedMessagesList(chat);
      broadcastChat(
        chatId,
        {
          event: 'chat_pinned',
          chat_id: chatId,
          pinned_message_id: chat.pinned_message_id ?? null,
          pinned_message_ids: nextPinnedIds,
          pinned_message: pinnedMessages[0] ?? null,
          pinned_messages: pinnedMessages,
        },
        0
      );
    }
  }
  invalidateChatCache(chatId);
  broadcastChat(chatId, { event: 'message_deleted', chat_id: chatId, message_id: messageId }, 0);
  schedulePersistenceFlush();
  logAction(userId, 'message_deleted', `chat_id=${chatId} message_id=${messageId}`, req.ip || '');
  res.json({ message: 'Сообщение удалено' });
});

chatRouter.get('/:chat_id/messages/:message_id/readers', requireUser, (req: AuthenticatedRequest, res: Response) => {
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
    }
    syncChatMember(member);
    invalidateChatCache(chatId);
    schedulePersistenceFlush();
  }
  if (marked > 0 || memberReadAdvanced) {
    broadcastChat(
      chatId,
      {
        event: 'messages_read',
        chat_id: chatId,
        reader_id: userId,
        message_ids: ids,
        last_read_at: member?.last_read_at || effectiveLastRead,
      },
      userId
    );
  }
  res.json({ marked });
});

chatRouter.post('/:chat_id/typing', requireUser, (req: AuthenticatedRequest, res: Response) => {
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

chatRouter.use(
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
      voiceDurationSec: sourceMsg.voice_duration_sec ?? null,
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

inviteRouter.get('/:token', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const token = String(req.params.token || '').trim();
  if (!isValidInviteTokenSyntax(token)) {
    res.status(404).json({ detail: 'Пригласительная ссылка недействительна или устарела' });
    return;
  }
  const chat = findChatByInviteToken(token);
  if (!chat || chat.kind === 'direct' || chat.is_archived) {
    res.status(404).json({ detail: 'Пригласительная ссылка недействительна или устарела' });
    return;
  }
  res.json({
    chat: sanitizeChatPublic(chat),
    member_count: getChatMembers(chat.id).length,
    already_member: isChatMember(chat.id, req.userId!),
  });
});

inviteRouter.post('/:token/join', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const token = String(req.params.token || '').trim();
  if (!isValidInviteTokenSyntax(token)) {
    res.status(404).json({ detail: 'Пригласительная ссылка недействительна или устарела' });
    return;
  }
  const chat = findChatByInviteToken(token);
  if (!chat || chat.kind === 'direct' || chat.is_archived) {
    res.status(404).json({ detail: 'Пригласительная ссылка недействительна или устарела' });
    return;
  }

  const already = isChatMember(chat.id, userId);
  if (!already) {
    const now = nowIso();
    const member: ChatMemberRecord = {
      chat_id: chat.id,
      user_id: userId,
      role: 'member',
      joined_at: now,
      last_read_at: null,
    };
    addChatMember(member);
    syncChatMember(member);
    invalidateChatCache(chat.id);
    schedulePersistenceFlush(true);
    logAction(userId, 'chat_joined_by_invite', `chat_id=${chat.id}`, req.ip || '');
    dispatchWebhook('member_added', { chat_id: chat.id, user_id: userId, via: 'invite' });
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
  const accessibleChatIds: number[] = [];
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

  for (const cid of getUserChatIds(userId)) {
    const c = db.chats.get(cid);
    if (!c || c.is_archived) continue;
    accessibleChatIds.push(cid);
    const membersList = getChatMembers(cid);
    const peerUser =
      c.kind === 'direct'
        ? db.users.get((membersList.find((m) => m.user_id !== userId) || membersList[0])?.user_id || 0)
        : undefined;
    const resolvedTitle = resolveChatTitleForViewer(c, membersList, userId);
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

  if (isDbPersistenceActive() && accessibleChatIds.length > 0) {
    const dbMsgIds = await searchGlobalMessagesInDb(accessibleChatIds, query, limit);
    for (const id of dbMsgIds) {
      const m = db.messages.get(id);
      if (m && !m.is_deleted && accessibleSet.has(m.chat_id)) {
        matchedMsgMap.set(m.id, m);
      }
    }
  }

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

  const matchedMessages = Array.from(matchedMsgMap.values())
    .sort((a, b) => b.id - a.id)
    .slice(0, limit)
    .map((m) => {
      const chat = db.chats.get(m.chat_id);
      const chatMembersList = chat ? getChatMembers(chat.id) : [];
      const sender = db.users.get(m.sender_id);
      const chatTitle = chat ? resolveChatTitleForViewer(chat, chatMembersList, userId) : null;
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
