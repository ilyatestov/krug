import type { chatMembers, chats, messages, users } from './schema.ts';
import {
  addMessage,
  db as memDb,
  type ChatMemberRecord,
  type ChatRecord,
  type LinkPreviewRecord,
  type MessageRecord,
  type UserRecord,
} from '../store.ts';

export function parseLinkPreviewJson(raw: string | null | undefined): LinkPreviewRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as LinkPreviewRecord;
    return parsed && typeof parsed === 'object' && parsed.url ? parsed : null;
  } catch {
    return null;
  }
}

export function parsePinnedIdsJson(raw: string | null | undefined, fallbackId: number | null | undefined): number[] {
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return Array.from(
          new Set(parsed.map(Number).filter((id) => Number.isInteger(id) && id > 0))
        );
      }
    } catch {
      // Fallback below
    }
  }
  return fallbackId && Number.isInteger(fallbackId) && fallbackId > 0 ? [fallbackId] : [];
}

export function toIso(d: Date | string | null | undefined): string {
  if (!d) return new Date().toISOString();
  return d instanceof Date ? d.toISOString() : String(d);
}

export function toIsoOrNull(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  return d instanceof Date ? d.toISOString() : String(d);
}

export function mapUserRow(u: typeof users.$inferSelect): UserRecord {
  return {
    id: u.id,
    username: u.username,
    password_hash: u.passwordHash,
    salt: u.salt,
    role: u.role,
    display_name: u.displayName,
    avatar_path: u.avatarPath,
    bio: u.bio,
    email: u.email,
    phone: u.phone,
    privacy_show_email: u.privacyShowEmail,
    privacy_show_phone: u.privacyShowPhone,
    privacy_online_visible: u.privacyOnlineVisible,
    theme: u.theme,
    notify_enabled: u.notifyEnabled,
    notify_push: u.notifyPush,
    notify_email: u.notifyEmail,
    two_factor_secret: u.twoFactorSecret,
    two_factor_enabled: u.twoFactorEnabled,
    created_at: toIso(u.createdAt),
    last_login_at: toIsoOrNull(u.lastLoginAt),
    is_active: u.isActive,
  };
}

export function mapChatRow(c: typeof chats.$inferSelect): ChatRecord {
  const pinnedIds = parsePinnedIdsJson(c.pinnedMessageIds, c.pinnedMessageId);
  return {
    id: c.id,
    kind: c.kind,
    title: c.title,
    description: c.description,
    topic: c.topic,
    is_private: c.isPrivate,
    is_archived: c.isArchived,
    pinned_message_id: c.pinnedMessageId ?? (pinnedIds[0] ?? null),
    pinned_message_ids: pinnedIds,
    avatar_path: c.avatarPath ?? null,
    invite_token: c.inviteToken ?? null,
    created_by: c.createdBy,
    created_at: toIso(c.createdAt),
    updated_at: toIsoOrNull(c.updatedAt),
  };
}

export function mapChatMemberRow(m: typeof chatMembers.$inferSelect): ChatMemberRecord {
  return {
    chat_id: m.chatId,
    user_id: m.userId,
    role: m.role,
    muted: m.muted ?? 0,
    is_pinned: m.isPinned ?? 0,
    pinned_at: toIsoOrNull(m.pinnedAt),
    joined_at: toIso(m.joinedAt),
    last_read_at: toIsoOrNull(m.lastReadAt),
  };
}

export function mapMessageRow(m: typeof messages.$inferSelect): MessageRecord {
  return {
    id: m.id,
    chat_id: m.chatId,
    sender_id: m.senderId,
    body: m.body,
    msg_type: m.msgType,
    file_id: m.fileId,
    reply_to: m.replyTo,
    forwarded_from: m.forwardedFrom ?? null,
    link_preview: parseLinkPreviewJson(m.linkPreviewJson),
    voice_duration_sec: m.voiceDurationSec ?? null,
    created_at: toIso(m.createdAt),
    edited_at: toIsoOrNull(m.editedAt),
    read_at: toIsoOrNull(m.readAt),
    delivered_at: toIsoOrNull(m.deliveredAt),
    is_deleted: m.isDeleted,
    deleted_by: m.deletedBy,
  };
}

export function mergeUserIntoMemDb(rec: UserRecord): UserRecord {
  const prev = memDb.users.get(rec.id);
  if (prev && prev.username !== rec.username) {
    memDb.usersByUsername.delete(prev.username);
  }
  memDb.users.set(rec.id, rec);
  memDb.usersByUsername.set(rec.username, rec.id);
  if (rec.id > memDb.seq.user) memDb.seq.user = rec.id;
  return rec;
}

export function mergeChatIntoMemDb(chat: ChatRecord): ChatRecord {
  memDb.chats.set(chat.id, chat);
  if (chat.id > memDb.seq.chat) memDb.seq.chat = chat.id;
  return chat;
}

export function mergeMessageIntoMemDb(msg: MessageRecord): void {
  const existing = memDb.messages.get(msg.id);
  if (existing) {
    Object.assign(existing, msg);
  } else {
    addMessage(msg);
  }
  if (msg.id > memDb.seq.message) memDb.seq.message = msg.id;
}
