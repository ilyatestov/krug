import type { Response } from 'express';
import { sanitizeText } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { cacheDeleteByPrefix } from './cache.ts';
import {
  areAuthoritativePostgresReadsEnabled,
  DatabasePersistenceError,
  createDirectOrSavedChatTx,
  createMessageTx,
  fetchChatAndMembersFromDb,
  fetchMessageByIdFromDb,
  fetchUserByIdFromDb,
  hydrateChatsForUserFromDb,
  isDbPersistenceActive,
  isChatAdminFromDb,
  isChatMemberOrAdminFromDb,
  persistChatAsync,
  persistMessageUpdateAsync,
  type NotificationDraftInput,
} from './db/repository.ts';
import { extractFirstHttpUrl, fetchLinkPreview, getCachedLinkPreview } from './linkPreview.ts';
import { logAction } from './logging.ts';
import { notifyMentionEmails } from './mailer.ts';
import { buildPollView } from './polls.ts';
import { dispatchWebPushToUser } from './push.ts';
import {
  db,
  getChatMember,
  getChatMembers,
  getChatMessages,
  getMessageReactions,
  getPollByMessageId,
  getThreadReplies,
  getUserChatIds,
  isChatMember,
  nowIso,
  resolveThreadRootId,
  type ChatMemberRecord,
  type ChatRecord,
  type MessageRecord,
} from './store.ts';
import { dispatchWebhook } from './webhooks.ts';
import { broadcastChat, notifyNewMessage } from './ws.ts';

export const VALID_CHAT_KINDS = new Set(['direct', 'group', 'topic', 'channel']);
export const MAX_MESSAGE_LENGTH = 4000;

export class ChatActionError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function getChatRole(chatId: number, userId: number): string | null {
  return getChatMember(chatId, userId)?.role ?? null;
}

export function isSystemAdmin(userId: number): boolean {
  return db.users.get(userId)?.role === 'admin';
}

export function canPostInChat(chat: ChatRecord | undefined, userId: number): boolean {
  if (!chat) return false;
  if (chat.kind !== 'channel') return true;
  const role = getChatRole(chat.id, userId);
  return role === 'owner' || role === 'admin' || isSystemAdmin(userId);
}

export function ensureChatMember(chatId: number, userId: number, res: Response): boolean {
  if (!isChatMember(chatId, userId) && !isSystemAdmin(userId)) {
    res.status(403).json({ detail: 'Доступ запрещен' });
    return false;
  }
  return true;
}

export async function ensureChatMemberAsync(chatId: number, userId: number, res: Response): Promise<boolean> {
  if (areAuthoritativePostgresReadsEnabled()) {
    try {
      const databaseAccess = await isChatMemberOrAdminFromDb(chatId, userId);
      if (databaseAccess === false) {
        res.status(403).json({ detail: 'Доступ запрещен' });
        return false;
      }
      if (databaseAccess === true) {
        if (!isChatMember(chatId, userId) && !isSystemAdmin(userId)) {
          await fetchChatAndMembersFromDb(chatId);
        }
        return true;
      }
    } catch {
      res.status(503).json({ detail: 'Не удалось проверить доступ к чату' });
      return false;
    }
  }
  if (isChatMember(chatId, userId) || isSystemAdmin(userId)) {
    return true;
  }
  if (isDbPersistenceActive()) {
    await fetchChatAndMembersFromDb(chatId);
    if (isChatMember(chatId, userId)) {
      return true;
    }
  }
  res.status(403).json({ detail: 'Доступ запрещен' });
  return false;
}

export function ensureChatAdmin(chatId: number, userId: number, res: Response): boolean {
  const role = getChatRole(chatId, userId);
  if (role === 'owner' || role === 'admin' || isSystemAdmin(userId)) {
    return true;
  }
  res.status(403).json({ detail: 'Требуются права администратора чата' });
  return false;
}

export async function ensureChatAdminAsync(chatId: number, userId: number, res: Response): Promise<boolean> {
  if (areAuthoritativePostgresReadsEnabled()) {
    try {
      const databaseAccess = await isChatAdminFromDb(chatId, userId);
      if (databaseAccess === false) {
        res.status(403).json({ detail: 'Требуются права администратора чата' });
        return false;
      }
      if (databaseAccess === true) {
        const localRole = getChatRole(chatId, userId);
        if (localRole !== 'owner' && localRole !== 'admin' && !isSystemAdmin(userId)) {
          await fetchChatAndMembersFromDb(chatId);
        }
        return true;
      }
    } catch {
      res.status(503).json({ detail: 'Не удалось проверить права администратора чата' });
      return false;
    }
  }
  if (isDbPersistenceActive() && !db.chats.has(chatId)) {
    await fetchChatAndMembersFromDb(chatId);
  }
  return ensureChatAdmin(chatId, userId, res);
}

export function invalidateChatCache(chatId: number): void {
  cacheDeleteByPrefix(`chat:${chatId}:`);
  cacheDeleteByPrefix('chatslist:');
}

export function isSavedMessagesChat(chat: ChatRecord, members: ChatMemberRecord[], userId: number): boolean {
  return chat.kind === 'direct' && members.length === 1 && members[0].user_id === userId;
}

export function sanitizeChatPublic(chat: ChatRecord): Omit<ChatRecord, 'invite_token'> {
  const { invite_token: _inviteToken, ...pub } = chat;
  return pub;
}

export function resolveChatTitleForViewer(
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

export function findChatByInviteToken(token: string): ChatRecord | null {
  for (const chat of db.chats.values()) {
    if (chat.invite_token && chat.invite_token === token) {
      return chat;
    }
  }
  return null;
}

export function isValidInviteTokenSyntax(raw: string): boolean {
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
  const threadReplies = getThreadReplies(m.id);
  const threadRootId = resolveThreadRootId(m);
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
    thread_root_id: threadRootId,
    thread_reply_count: threadReplies.length,
    thread_last_reply_at: threadReplies.length > 0 ? threadReplies[threadReplies.length - 1].created_at : null,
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
  requireCurrentPostAccess?: boolean;
  scheduledMessageClaim?: { id: number; token: string };
}

function normalizeVoiceDurationSec(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(3600, Math.round(n));
}

export function scheduleLinkPreviewEnrichment(msg: MessageRecord): void {
  if (process.env['KRUG_DISABLE_LINK_PREVIEW'] === '1') return;
  const firstUrl = extractFirstHttpUrl(msg.body);
  if (!firstUrl) return;
  const expectedBody = msg.body;
  void fetchLinkPreview(firstUrl)
    .then(async (preview) => {
      if (!preview) return;
      const latest = db.messages.get(msg.id);
      if (!latest || latest.is_deleted || latest.body !== expectedBody) return;
      latest.link_preview = preview;
      await persistMessageUpdateAsync(latest).catch(() => {});
      invalidateChatCache(latest.chat_id);
      schedulePersistenceFlush();
      broadcastChat(latest.chat_id, { event: 'message_edited', chat_id: latest.chat_id, message: enrichMessage(latest) }, 0);
    })
    .catch(() => {});
}

export async function createChatMessage(input: CreateChatMessageInput) {
  const { chatId, userId } = input;
  if (!isChatMember(chatId, userId) && !isSystemAdmin(userId)) {
    if (isDbPersistenceActive()) {
      await fetchChatAndMembersFromDb(chatId);
    }
    if (!isChatMember(chatId, userId) && !isSystemAdmin(userId)) {
      throw new ChatActionError(403, 'Доступ запрещен');
    }
  }
  if (!db.chats.has(chatId) && isDbPersistenceActive()) {
    await fetchChatAndMembersFromDb(chatId);
  }
  const targetChat = db.chats.get(chatId);
  if (!targetChat) {
    throw new ChatActionError(404, 'Чат не найден');
  }
  // In authoritative PostgreSQL mode the transaction below owns the final
  // membership/channel-role decision. A stale local role must not deny a
  // current administrator or grant a revoked member access.
  if (!areAuthoritativePostgresReadsEnabled() && !canPostInChat(targetChat, userId)) {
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
    let replyTarget = db.messages.get(replyTo);
    if (!replyTarget && isDbPersistenceActive()) {
      replyTarget = (await fetchMessageByIdFromDb(replyTo)) ?? undefined;
    }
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
  const forwardedFrom =
    input.forwardedFrom !== undefined && input.forwardedFrom !== null ? Number(input.forwardedFrom) : null;

  const now = nowIso();
  const sender = db.users.get(userId);
  const senderName = sender?.display_name || sender?.username || `#${userId}`;
  const mentionedLower = new Set(extractMentionedUsernames(body));
  const members = getChatMembers(chatId);
  let recipientIds: number[] = [];
  const notifDrafts: NotificationDraftInput[] = [];
  let pushTargets: Array<{ userId: number; isMentioned: boolean }> = [];

  for (const m of members) {
    if (m.user_id !== userId) {
      const memberUser = db.users.get(m.user_id);
      const isMentioned = Boolean(memberUser && mentionedLower.has(memberUser.username.toLowerCase()));
      if (m.muted === 1 && !isMentioned) {
        continue;
      }
      recipientIds.push(m.user_id);
      if (!memberUser || memberUser.notify_enabled || isMentioned) {
        notifDrafts.push({
          user_id: m.user_id,
          type: isMentioned ? 'mention' : 'message',
          chat_id: chatId,
          text: isMentioned
            ? `@${sender?.username || senderName} упомянул(а) вас в чате «${targetChat?.title || '#' + chatId}»`
            : `Новое сообщение в чате #${chatId}`,
        });
        pushTargets.push({ userId: m.user_id, isMentioned });
      }
    }
  }

  let msg: MessageRecord;
  try {
    const created = await createMessageTx({
      chat: targetChat,
      chatId,
      userId,
      body,
      msgType: resolvedMsgType,
      fileId,
      replyTo,
      forwardedFrom,
      linkPreview: cachedPreview,
      voiceDurationSec,
      now,
      pollDraft: input.pollDraft,
      notifDrafts,
      requireCurrentPostAccess: areAuthoritativePostgresReadsEnabled() || input.requireCurrentPostAccess === true,
      scheduledMessageClaim: input.scheduledMessageClaim,
    });
    msg = created.message;
    if (created.currentMemberIds) {
      const currentMemberIds = new Set(created.currentMemberIds);
      recipientIds = recipientIds.filter((recipientId) => currentMemberIds.has(recipientId));
      pushTargets = pushTargets.filter((target) => currentMemberIds.has(target.userId));
    }
  } catch (error) {
    if (error instanceof DatabasePersistenceError && error.statusCode === 403) {
      throw new ChatActionError(403, error.message);
    }
    throw error;
  }

  if (firstUrl && !cachedPreview) {
    scheduleLinkPreviewEnrichment(msg);
  }

  for (const target of pushTargets) {
    void dispatchWebPushToUser(target.userId, {
      title: target.isMentioned
        ? `${senderName} упомянул(а) вас`
        : targetChat?.title || 'Круг',
      body: `${senderName}: ${body.slice(0, 120)}`,
      url: '/',
      tag: `chat-${chatId}`,
    }).catch(() => {});
  }

  notifyMentionEmails(chatId, senderName, body, recipientIds);
  invalidateChatCache(chatId);
  const payload = enrichMessage(msg, userId);
  notifyNewMessage(chatId, payload, userId);
  const threadRootId = resolveThreadRootId(msg);
  if (threadRootId !== null) {
    const replies = getThreadReplies(threadRootId);
    broadcastChat(
      chatId,
      {
        event: 'thread_updated',
        chat_id: chatId,
        root_message_id: threadRootId,
        thread_reply_count: replies.length,
        thread_last_reply_at: replies.length > 0 ? replies[replies.length - 1].created_at : null,
        reply: payload,
      },
      0
    );
  }
  dispatchWebhook('new_message', payload);
  schedulePersistenceFlush(true);
  return payload;
}

export async function getOrCreateDirectOrSavedChat(
  userId: number,
  targetUserId: number,
  ip: string
): Promise<ChatRecord> {
  let targetUser = db.users.get(targetUserId);
  if (!targetUser && isDbPersistenceActive()) {
    targetUser = (await fetchUserByIdFromDb(targetUserId)) ?? undefined;
  }
  if (!targetUser || !targetUser.is_active) {
    throw new ChatActionError(404, 'Пользователь не найден');
  }

  if (isDbPersistenceActive()) {
    await hydrateChatsForUserFromDb(userId);
  }

  for (const cid of getUserChatIds(userId)) {
    const c = db.chats.get(cid);
    if (!c || c.kind !== 'direct' || c.is_archived) continue;
    const members = getChatMembers(cid);
    if (targetUserId === userId) {
      if (members.length === 1 && members[0].user_id === userId) {
        if (c.title !== 'Избранное') {
          const updated: ChatRecord = { ...c, title: 'Избранное' };
          await persistChatAsync(updated);
          c.title = 'Избранное';
        }
        return c;
      }
    } else if (members.length === 2 && members.some((m) => m.user_id === targetUserId)) {
      return c;
    }
  }

  const now = nowIso();
  const title =
    targetUserId === userId
      ? 'Избранное'
      : targetUser.display_name || targetUser.username;
  const { chat } = await createDirectOrSavedChatTx({
    userId,
    targetUserId,
    title,
    now,
  });

  invalidateChatCache(chat.id);
  schedulePersistenceFlush(true);
  logAction(
    userId,
    targetUserId === userId ? 'saved_chat_created' : 'direct_chat_created',
    `chat_id=${chat.id} target=${targetUserId}`,
    ip
  );
  return chat;
}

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

export function getLastChatPreview(chatId: number) {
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

export function getChatPinnedIds(chat: ChatRecord): number[] {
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

export function setChatPinnedIds(chat: ChatRecord, ids: number[]): number[] {
  const cleaned = Array.from(
    new Set(ids.map(Number).filter((id) => Number.isInteger(id) && id > 0))
  ).slice(0, 20);
  chat.pinned_message_ids = cleaned;
  chat.pinned_message_id = cleaned[0] ?? null;
  return cleaned;
}

export function buildPinnedPreviewById(chatId: number, messageId: number | null | undefined) {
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

export function buildPinnedMessagesList(chat: ChatRecord) {
  const ids = getChatPinnedIds(chat);
  return ids
    .map((id) => buildPinnedPreviewById(chat.id, id))
    .filter((item): item is NonNullable<ReturnType<typeof buildPinnedPreviewById>> => Boolean(item));
}

export function buildPinBroadcastPayload(chat: ChatRecord) {
  const pinnedIds = getChatPinnedIds(chat);
  const pinnedMessages = buildPinnedMessagesList(chat);
  return {
    pinned_message_id: chat.pinned_message_id ?? null,
    pinned_message_ids: pinnedIds,
    pinned_message: pinnedMessages[0] ?? null,
    pinned_messages: pinnedMessages,
  };
}

export function buildChatMembersPayload(chatId: number, viewerId: number, membersList?: ChatMemberRecord[]) {
  const viewerIsAdmin = isSystemAdmin(viewerId);
  return (membersList || getChatMembers(chatId)).map((m) => {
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
