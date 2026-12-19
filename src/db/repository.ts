import crypto from 'node:crypto';
import { and, asc, desc, eq, gt, gte, ilike, inArray, lt, lte, sql } from 'drizzle-orm';
import { db as pgDb, isDatabaseConfigured } from './index.ts';
import { runPendingMigrations } from './migrate.ts';
import {
  auditLog,
  chatMembers,
  chats,
  files,
  groupMembers,
  messageEdits,
  messages,
  notifications,
  polls,
  pollVotes,
  pushSubscriptions,
  reactions,
  sessions,
  userGroups,
  users,
  webhookDeliveries,
  webhooks,
} from './schema.ts';
import {
  addChatMember,
  addGroupMemberRecord,
  addMessage,
  addNotification,
  addPoll,
  db as memDb,
  getChatMembers,
  isChatMember,
  markNotificationReadInStore,
  nowIso,
  rebuildIndexes,
  removeAllChatMembers,
  removeChatMember,
  setMessageDeletedFlag,
  setPollVotesForUser,
  toggleMessageReaction,
  type AuditLogRecord,
  type ChatMemberRecord,
  type ChatRecord,
  type FileRecord,
  type GroupMemberRecord,
  type LinkPreviewRecord,
  type MessageEditRecord,
  type MessageRecord,
  type NotificationRecord,
  type PollOptionRecord,
  type PollRecord,
  type PollVoteRecord,
  type SessionRecord,
  type UserGroupRecord,
  type UserRecord,
  type WebhookDeliveryRecord,
  type WebhookRecord,
} from '../store.ts';

export class DatabasePersistenceError extends Error {
  statusCode: number;

  constructor(message = 'Ошибка сохранения в базу данных', statusCode = 503, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DatabasePersistenceError';
    this.statusCode = statusCode;
  }
}

export class DuplicateUsernameError extends Error {
  constructor(message = 'Пользователь с таким именем уже существует') {
    super(message);
    this.name = 'DuplicateUsernameError';
  }
}

export type SeqTableName =
  | 'users'
  | 'sessions'
  | 'chats'
  | 'chat_members'
  | 'messages'
  | 'message_edits'
  | 'files'
  | 'polls'
  | 'notifications'
  | 'user_groups'
  | 'webhooks'
  | 'webhook_deliveries'
  | 'audit_log';

export interface UserSyncExtra {
  uid?: string;
  oauthProvider?: string;
  oauthSubject?: string;
}

export interface DbTxContext {
  nextId(table: SeqTableName): Promise<number>;
  findUserByUsername(username: string): Promise<UserRecord | null>;
  findUserById(userId: number): Promise<UserRecord | null>;
  upsertUser(user: UserRecord, extra?: UserSyncExtra): Promise<void>;
  insertSession(session: SessionRecord): Promise<void>;
  deleteSessionByHash(tokenHashStr: string): Promise<void>;
  deleteSessionsByUserId(userId: number): Promise<void>;
  findChatById(chatId: number): Promise<ChatRecord | null>;
  listChatMembers(chatId: number): Promise<ChatMemberRecord[]>;
  listUserChatIds(userId: number): Promise<number[]>;
  findFirstActiveWelcomeChat(): Promise<ChatRecord | null>;
  upsertChat(chat: ChatRecord): Promise<void>;
  deleteChat(chatId: number): Promise<void>;
  upsertChatMember(member: ChatMemberRecord): Promise<void>;
  deleteChatMember(chatId: number, userId: number): Promise<void>;
  findMessageById(messageId: number): Promise<MessageRecord | null>;
  queryChatMessages?(opts: DbMessagesQueryOptions): Promise<MessageRecord[]>;
  upsertMessage(msg: MessageRecord): Promise<void>;
  insertMessageEdit(edit: MessageEditRecord): Promise<void>;
  syncReaction(messageId: number, userId: number, emoji: string, added: boolean): Promise<void>;
  upsertPoll(poll: PollRecord): Promise<void>;
  replacePollVotes(pollId: number, userId: number, votes: PollVoteRecord[]): Promise<void>;
  upsertFile(file: FileRecord, storageKey: string | null): Promise<void>;
  deleteFile(fileId: number): Promise<void>;
  insertNotifications(notifs: NotificationRecord[]): Promise<void>;
  upsertNotification(notif: NotificationRecord): Promise<void>;
  upsertUserGroup(group: UserGroupRecord): Promise<void>;
  insertGroupMember(member: GroupMemberRecord): Promise<void>;
  deleteGroupMember(groupId: number, userId: number): Promise<void>;
  upsertWebhook(w: WebhookRecord, channel?: string): Promise<void>;
  deleteWebhook(id: number): Promise<void>;
}

export interface DbBackend {
  transaction<T>(fn: (tx: DbTxContext) => Promise<T>): Promise<T>;
  read<T>(fn: (ctx: DbTxContext) => Promise<T>): Promise<T>;
}

type DrizzleExecutor = Pick<typeof pgDb, 'select' | 'insert' | 'delete' | 'execute'>;

let customDbBackendForTests: DbBackend | null = null;

export function setDbBackendForTests(backend: DbBackend | null): void {
  customDbBackendForTests = backend;
}

export function buildUserUpsertConflictSet(user: UserRecord, extra?: UserSyncExtra) {
  return {
    username: user.username,
    passwordHash: user.password_hash,
    salt: user.salt,
    role: user.role,
    displayName: user.display_name,
    avatarPath: user.avatar_path,
    bio: user.bio,
    email: user.email,
    phone: user.phone,
    privacyShowEmail: user.privacy_show_email,
    privacyShowPhone: user.privacy_show_phone,
    privacyOnlineVisible: user.privacy_online_visible,
    theme: user.theme,
    notifyEnabled: user.notify_enabled,
    notifyPush: user.notify_push,
    notifyEmail: user.notify_email,
    twoFactorSecret: user.two_factor_secret,
    twoFactorEnabled: user.two_factor_enabled,
    oauthProvider: extra?.oauthProvider || undefined,
    oauthSubject: extra?.oauthSubject || undefined,
    lastLoginAt: user.last_login_at ? new Date(user.last_login_at) : null,
    isActive: user.is_active,
  };
}

function parseLinkPreviewJson(raw: string | null | undefined): LinkPreviewRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as LinkPreviewRecord;
    return parsed && typeof parsed === 'object' && parsed.url ? parsed : null;
  } catch {
    return null;
  }
}

function parsePinnedIdsJson(raw: string | null | undefined, fallbackId: number | null | undefined): number[] {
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

let hydrated = false;
let hydrationPromise: Promise<void> | null = null;

export function isDbPersistenceActive(): boolean {
  if (customDbBackendForTests) return true;
  if (!isDatabaseConfigured()) return false;
  if (process.env['KRUG_DISABLE_DB'] === '1') return false;
  if (process.env['KRUG_ENABLE_DB_TESTS'] === '1') return true;
  if (process.argv.some((arg) => arg.includes('.test.'))) return false;
  return true;
}

export function markDbHydrated(value: boolean): void {
  hydrated = value;
  hydrationPromise = null;
}

function toIso(d: Date | string | null | undefined): string {
  if (!d) return new Date().toISOString();
  return d instanceof Date ? d.toISOString() : String(d);
}

function toIsoOrNull(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  return d instanceof Date ? d.toISOString() : String(d);
}

function mapUserRow(u: typeof users.$inferSelect): UserRecord {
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

function mapChatRow(c: typeof chats.$inferSelect): ChatRecord {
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

function mapChatMemberRow(m: typeof chatMembers.$inferSelect): ChatMemberRecord {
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

function mapMessageRow(m: typeof messages.$inferSelect): MessageRecord {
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

const NEXT_SEQ_SQL: Record<SeqTableName, ReturnType<typeof sql>> = {
  users: sql`SELECT nextval(pg_get_serial_sequence('users', 'id'))::int AS id`,
  sessions: sql`SELECT nextval(pg_get_serial_sequence('sessions', 'id'))::int AS id`,
  chats: sql`SELECT nextval(pg_get_serial_sequence('chats', 'id'))::int AS id`,
  chat_members: sql`SELECT nextval(pg_get_serial_sequence('chat_members', 'id'))::int AS id`,
  messages: sql`SELECT nextval(pg_get_serial_sequence('messages', 'id'))::int AS id`,
  message_edits: sql`SELECT nextval(pg_get_serial_sequence('message_edits', 'id'))::int AS id`,
  files: sql`SELECT nextval(pg_get_serial_sequence('files', 'id'))::int AS id`,
  polls: sql`SELECT nextval(pg_get_serial_sequence('polls', 'id'))::int AS id`,
  notifications: sql`SELECT nextval(pg_get_serial_sequence('notifications', 'id'))::int AS id`,
  user_groups: sql`SELECT nextval(pg_get_serial_sequence('user_groups', 'id'))::int AS id`,
  webhooks: sql`SELECT nextval(pg_get_serial_sequence('webhooks', 'id'))::int AS id`,
  webhook_deliveries: sql`SELECT nextval(pg_get_serial_sequence('webhook_deliveries', 'id'))::int AS id`,
  audit_log: sql`SELECT nextval(pg_get_serial_sequence('audit_log', 'id'))::int AS id`,
};

function serializePinnedIds(chat: ChatRecord): string | null {
  const pinnedIds = Array.isArray(chat.pinned_message_ids)
    ? chat.pinned_message_ids
    : (chat.pinned_message_id ? [chat.pinned_message_id] : []);
  return pinnedIds.length > 0 ? JSON.stringify(pinnedIds) : null;
}

function createDrizzleTxContext(exec: DrizzleExecutor): DbTxContext {
  return {
    async nextId(table: SeqTableName): Promise<number> {
      const res = await exec.execute(NEXT_SEQ_SQL[table]);
      const row = res.rows?.[0] as { id?: number | string } | undefined;
      const id = Number(row?.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new Error(`Failed to allocate PostgreSQL sequence id for ${table}`);
      }
      return id;
    },
    async findUserByUsername(username: string): Promise<UserRecord | null> {
      const rows = await exec.select().from(users).where(eq(users.username, username)).limit(1);
      return rows[0] ? mapUserRow(rows[0]) : null;
    },
    async findUserById(userId: number): Promise<UserRecord | null> {
      const rows = await exec.select().from(users).where(eq(users.id, userId)).limit(1);
      return rows[0] ? mapUserRow(rows[0]) : null;
    },
    async upsertUser(user: UserRecord, extra?: UserSyncExtra): Promise<void> {
      await exec
        .insert(users)
        .values({
          id: user.id,
          uid: extra?.uid || null,
          username: user.username,
          passwordHash: user.password_hash,
          salt: user.salt,
          role: user.role,
          displayName: user.display_name,
          avatarPath: user.avatar_path,
          bio: user.bio,
          email: user.email,
          phone: user.phone,
          privacyShowEmail: user.privacy_show_email,
          privacyShowPhone: user.privacy_show_phone,
          privacyOnlineVisible: user.privacy_online_visible,
          theme: user.theme,
          notifyEnabled: user.notify_enabled,
          notifyPush: user.notify_push,
          notifyEmail: user.notify_email,
          twoFactorSecret: user.two_factor_secret,
          twoFactorEnabled: user.two_factor_enabled,
          oauthProvider: extra?.oauthProvider || null,
          oauthSubject: extra?.oauthSubject || null,
          createdAt: new Date(user.created_at),
          lastLoginAt: user.last_login_at ? new Date(user.last_login_at) : null,
          isActive: user.is_active,
        })
        .onConflictDoUpdate({
          target: users.id,
          set: buildUserUpsertConflictSet(user, extra),
        });
    },
    async insertSession(session: SessionRecord): Promise<void> {
      await exec
        .insert(sessions)
        .values({
          id: session.id,
          userId: session.user_id,
          tokenHash: session.token_hash,
          createdAt: new Date(session.created_at),
          expiresAt: new Date(session.expires_at),
          ipAddress: session.ip_address,
          userAgent: session.user_agent,
        })
        .onConflictDoNothing();
    },
    async deleteSessionByHash(tokenHashStr: string): Promise<void> {
      await exec.delete(sessions).where(eq(sessions.tokenHash, tokenHashStr));
    },
    async deleteSessionsByUserId(userId: number): Promise<void> {
      await exec.delete(sessions).where(eq(sessions.userId, userId));
    },
    async findChatById(chatId: number): Promise<ChatRecord | null> {
      const rows = await exec.select().from(chats).where(eq(chats.id, chatId)).limit(1);
      return rows[0] ? mapChatRow(rows[0]) : null;
    },
    async listChatMembers(chatId: number): Promise<ChatMemberRecord[]> {
      const rows = await exec.select().from(chatMembers).where(eq(chatMembers.chatId, chatId)).orderBy(asc(chatMembers.id));
      return rows.map(mapChatMemberRow);
    },
    async listUserChatIds(userId: number): Promise<number[]> {
      const rows = await exec.select({ chatId: chatMembers.chatId }).from(chatMembers).where(eq(chatMembers.userId, userId));
      return rows.map((r) => r.chatId);
    },
    async findFirstActiveWelcomeChat(): Promise<ChatRecord | null> {
      const rows = await exec
        .select()
        .from(chats)
        .where(eq(chats.isArchived, 0))
        .orderBy(asc(chats.id))
        .limit(50);
      const list = rows.map(mapChatRow);
      if (list.length === 0) {
        const anyRows = await exec.select().from(chats).orderBy(asc(chats.id)).limit(1);
        return anyRows[0] ? mapChatRow(anyRows[0]) : null;
      }
      return (
        list.find((c) => c.title === 'Общий круг') ||
        list.find((c) => !c.is_private) ||
        list[0]
      );
    },
    async upsertChat(chat: ChatRecord): Promise<void> {
      const pinnedJson = serializePinnedIds(chat);
      await exec
        .insert(chats)
        .values({
          id: chat.id,
          kind: chat.kind,
          title: chat.title,
          description: chat.description,
          topic: chat.topic,
          isPrivate: chat.is_private,
          isArchived: chat.is_archived,
          pinnedMessageId: chat.pinned_message_id ?? null,
          pinnedMessageIds: pinnedJson,
          avatarPath: chat.avatar_path ?? null,
          inviteToken: chat.invite_token ?? null,
          createdBy: chat.created_by,
          createdAt: new Date(chat.created_at),
          updatedAt: chat.updated_at ? new Date(chat.updated_at) : null,
        })
        .onConflictDoUpdate({
          target: chats.id,
          set: {
            title: chat.title,
            description: chat.description,
            topic: chat.topic,
            isPrivate: chat.is_private,
            isArchived: chat.is_archived,
            pinnedMessageId: chat.pinned_message_id ?? null,
            pinnedMessageIds: pinnedJson,
            avatarPath: chat.avatar_path ?? null,
            inviteToken: chat.invite_token ?? null,
            updatedAt: chat.updated_at ? new Date(chat.updated_at) : new Date(),
          },
        });
    },
    async deleteChat(chatId: number): Promise<void> {
      await exec.delete(chats).where(eq(chats.id, chatId));
    },
    async upsertChatMember(member: ChatMemberRecord): Promise<void> {
      await exec
        .insert(chatMembers)
        .values({
          chatId: member.chat_id,
          userId: member.user_id,
          role: member.role,
          muted: member.muted ?? 0,
          isPinned: member.is_pinned ?? 0,
          pinnedAt: member.pinned_at ? new Date(member.pinned_at) : null,
          joinedAt: new Date(member.joined_at),
          lastReadAt: member.last_read_at ? new Date(member.last_read_at) : null,
        })
        .onConflictDoUpdate({
          target: [chatMembers.chatId, chatMembers.userId],
          set: {
            role: member.role,
            muted: member.muted ?? 0,
            isPinned: member.is_pinned ?? 0,
            pinnedAt: member.pinned_at ? new Date(member.pinned_at) : null,
            lastReadAt: member.last_read_at ? new Date(member.last_read_at) : null,
          },
        });
    },
    async deleteChatMember(chatId: number, userId: number): Promise<void> {
      await exec.delete(chatMembers).where(and(eq(chatMembers.chatId, chatId), eq(chatMembers.userId, userId)));
    },
    async findMessageById(messageId: number): Promise<MessageRecord | null> {
      const rows = await exec.select().from(messages).where(eq(messages.id, messageId)).limit(1);
      return rows[0] ? mapMessageRow(rows[0]) : null;
    },
    async upsertMessage(msg: MessageRecord): Promise<void> {
      await exec
        .insert(messages)
        .values({
          id: msg.id,
          chatId: msg.chat_id,
          senderId: msg.sender_id,
          body: msg.body,
          msgType: msg.msg_type,
          fileId: msg.file_id,
          replyTo: msg.reply_to,
          forwardedFrom: msg.forwarded_from ?? null,
          linkPreviewJson: msg.link_preview ? JSON.stringify(msg.link_preview) : null,
          voiceDurationSec: msg.voice_duration_sec ?? null,
          createdAt: new Date(msg.created_at),
          editedAt: msg.edited_at ? new Date(msg.edited_at) : null,
          readAt: msg.read_at ? new Date(msg.read_at) : null,
          deliveredAt: msg.delivered_at ? new Date(msg.delivered_at) : null,
          isDeleted: msg.is_deleted,
          deletedBy: msg.deleted_by,
        })
        .onConflictDoUpdate({
          target: messages.id,
          set: {
            body: msg.body,
            linkPreviewJson: msg.link_preview ? JSON.stringify(msg.link_preview) : null,
            editedAt: msg.edited_at ? new Date(msg.edited_at) : null,
            readAt: msg.read_at ? new Date(msg.read_at) : null,
            isDeleted: msg.is_deleted,
            deletedBy: msg.deleted_by,
          },
        });
    },
    async insertMessageEdit(edit: MessageEditRecord): Promise<void> {
      await exec
        .insert(messageEdits)
        .values({
          id: edit.id,
          messageId: edit.message_id,
          oldBody: edit.old_body,
          editedAt: new Date(edit.edited_at),
        })
        .onConflictDoNothing();
    },
    async syncReaction(messageId: number, userId: number, emoji: string, added: boolean): Promise<void> {
      if (added) {
        await exec.insert(reactions).values({ messageId, userId, emoji }).onConflictDoNothing();
      } else {
        await exec
          .delete(reactions)
          .where(and(eq(reactions.messageId, messageId), eq(reactions.userId, userId), eq(reactions.emoji, emoji)));
      }
    },
    async upsertPoll(poll: PollRecord): Promise<void> {
      await exec
        .insert(polls)
        .values({
          id: poll.id,
          chatId: poll.chat_id,
          messageId: poll.message_id,
          creatorId: poll.creator_id,
          question: poll.question,
          optionsJson: JSON.stringify(poll.options),
          allowsMultiple: poll.allows_multiple,
          isClosed: poll.is_closed,
          createdAt: new Date(poll.created_at),
          closedAt: poll.closed_at ? new Date(poll.closed_at) : null,
        })
        .onConflictDoUpdate({
          target: polls.id,
          set: {
            isClosed: poll.is_closed,
            closedAt: poll.closed_at ? new Date(poll.closed_at) : null,
          },
        });
    },
    async replacePollVotes(pollId: number, userId: number, votes: PollVoteRecord[]): Promise<void> {
      await exec.delete(pollVotes).where(and(eq(pollVotes.pollId, pollId), eq(pollVotes.userId, userId)));
      if (votes.length > 0) {
        await exec
          .insert(pollVotes)
          .values(
            votes.map((v) => ({
              pollId: v.poll_id,
              userId: v.user_id,
              optionId: v.option_id,
              createdAt: new Date(v.created_at),
            }))
          )
          .onConflictDoNothing();
      }
    },
    async upsertFile(file: FileRecord, storageKey: string | null): Promise<void> {
      await exec
        .insert(files)
        .values({
          id: file.id,
          uploaderId: file.uploader_id,
          chatId: file.chat_id,
          filename: file.filename,
          mimeType: file.mime_type,
          size: file.size,
          storedSize: file.stored_size,
          compressed: file.compressed,
          encrypted: file.encrypted,
          keyId: file.key_id || 'v1',
          ivB64: file.iv.toString('base64'),
          authTagB64: file.auth_tag.toString('base64'),
          checksum: file.checksum,
          scanStatus: file.scan_status,
          storageKey: storageKey || null,
          dataB64: storageKey ? null : file.data.toString('base64'),
          createdAt: new Date(file.created_at),
          expiresAt: file.expires_at ? new Date(file.expires_at) : null,
        })
        .onConflictDoUpdate({
          target: files.id,
          set: {
            storedSize: file.stored_size,
            keyId: file.key_id || 'v1',
            ivB64: file.iv.toString('base64'),
            authTagB64: file.auth_tag.toString('base64'),
            storageKey: storageKey || null,
            dataB64: storageKey ? null : file.data.toString('base64'),
          },
        });
    },
    async deleteFile(fileId: number): Promise<void> {
      await exec.delete(files).where(eq(files.id, fileId));
    },
    async insertNotifications(notifs: NotificationRecord[]): Promise<void> {
      if (notifs.length === 0) return;
      await exec
        .insert(notifications)
        .values(
          notifs.map((n) => ({
            id: n.id,
            userId: n.user_id,
            type: n.type,
            chatId: n.chat_id,
            messageId: n.message_id,
            text: n.text,
            isRead: n.is_read,
            createdAt: new Date(n.created_at),
          }))
        )
        .onConflictDoNothing();
    },
    async upsertNotification(n: NotificationRecord): Promise<void> {
      await exec
        .insert(notifications)
        .values({
          id: n.id,
          userId: n.user_id,
          type: n.type,
          chatId: n.chat_id,
          messageId: n.message_id,
          text: n.text,
          isRead: n.is_read,
          createdAt: new Date(n.created_at),
        })
        .onConflictDoUpdate({
          target: notifications.id,
          set: { isRead: n.is_read },
        });
    },
    async upsertUserGroup(group: UserGroupRecord): Promise<void> {
      await exec
        .insert(userGroups)
        .values({
          id: group.id,
          name: group.name,
          description: group.description,
          createdBy: group.created_by,
          createdAt: new Date(group.created_at),
        })
        .onConflictDoUpdate({
          target: userGroups.id,
          set: { name: group.name, description: group.description },
        });
    },
    async insertGroupMember(member: GroupMemberRecord): Promise<void> {
      await exec
        .insert(groupMembers)
        .values({
          groupId: member.group_id,
          userId: member.user_id,
          joinedAt: new Date(member.joined_at),
        })
        .onConflictDoNothing();
    },
    async deleteGroupMember(groupId: number, userId: number): Promise<void> {
      await exec
        .delete(groupMembers)
        .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)));
    },
    async upsertWebhook(w: WebhookRecord, channel?: string): Promise<void> {
      const resolvedChannel = channel || w.channel || 'generic';
      await exec
        .insert(webhooks)
        .values({
          id: w.id,
          url: w.url,
          event: w.event,
          channel: resolvedChannel,
          secret: w.secret,
          isActive: w.is_active,
          createdBy: w.created_by,
          createdAt: new Date(w.created_at),
        })
        .onConflictDoUpdate({
          target: webhooks.id,
          set: { isActive: w.is_active, channel: resolvedChannel },
        });
    },
    async deleteWebhook(id: number): Promise<void> {
      await exec.delete(webhooks).where(eq(webhooks.id, id));
    },
  };
}

const drizzleDbBackend: DbBackend = {
  async transaction<T>(fn: (tx: DbTxContext) => Promise<T>): Promise<T> {
    return pgDb.transaction(async (drizzleTx) => fn(createDrizzleTxContext(drizzleTx)));
  },
  async read<T>(fn: (ctx: DbTxContext) => Promise<T>): Promise<T> {
    return fn(createDrizzleTxContext(pgDb));
  },
};

function getActiveBackend(): DbBackend {
  return customDbBackendForTests ?? drizzleDbBackend;
}

export async function runDbTransaction<T>(fn: (tx: DbTxContext) => Promise<T>): Promise<T> {
  try {
    return await getActiveBackend().transaction(fn);
  } catch (error) {
    if (error instanceof DuplicateUsernameError || error instanceof DatabasePersistenceError) {
      throw error;
    }
    console.error('PostgreSQL transaction failed:', error);
    throw new DatabasePersistenceError('Ошибка сохранения транзакции в PostgreSQL', 503, { cause: error });
  }
}

export async function runDbRead<T>(fn: (ctx: DbTxContext) => Promise<T>): Promise<T> {
  return getActiveBackend().read(fn);
}

async function alignPostgresSequences(): Promise<void> {
  await Promise.all([
    pgDb.execute(
      sql`SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM users), 0), ${memDb.seq.user}, 1), (EXISTS (SELECT 1 FROM users) OR ${memDb.seq.user} > 0))`
    ),
    pgDb.execute(
      sql`SELECT setval(pg_get_serial_sequence('sessions', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM sessions), 0), ${memDb.seq.session}, 1), (EXISTS (SELECT 1 FROM sessions) OR ${memDb.seq.session} > 0))`
    ),
    pgDb.execute(
      sql`SELECT setval(pg_get_serial_sequence('chats', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM chats), 0), ${memDb.seq.chat}, 1), (EXISTS (SELECT 1 FROM chats) OR ${memDb.seq.chat} > 0))`
    ),
    pgDb.execute(
      sql`SELECT setval(pg_get_serial_sequence('chat_members', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM chat_members), 0), 1), EXISTS (SELECT 1 FROM chat_members))`
    ),
    pgDb.execute(
      sql`SELECT setval(pg_get_serial_sequence('files', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM files), 0), ${memDb.seq.file}, 1), (EXISTS (SELECT 1 FROM files) OR ${memDb.seq.file} > 0))`
    ),
    pgDb.execute(
      sql`SELECT setval(pg_get_serial_sequence('messages', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM messages), 0), ${memDb.seq.message}, 1), (EXISTS (SELECT 1 FROM messages) OR ${memDb.seq.message} > 0))`
    ),
    pgDb.execute(
      sql`SELECT setval(pg_get_serial_sequence('message_edits', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM message_edits), 0), ${memDb.seq.messageEdit}, 1), (EXISTS (SELECT 1 FROM message_edits) OR ${memDb.seq.messageEdit} > 0))`
    ),
    pgDb.execute(
      sql`SELECT setval(pg_get_serial_sequence('notifications', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM notifications), 0), ${memDb.seq.notification}, 1), (EXISTS (SELECT 1 FROM notifications) OR ${memDb.seq.notification} > 0))`
    ),
    pgDb.execute(
      sql`SELECT setval(pg_get_serial_sequence('user_groups', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM user_groups), 0), ${memDb.seq.group}, 1), (EXISTS (SELECT 1 FROM user_groups) OR ${memDb.seq.group} > 0))`
    ),
    pgDb.execute(
      sql`SELECT setval(pg_get_serial_sequence('webhooks', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM webhooks), 0), ${memDb.seq.webhook}, 1), (EXISTS (SELECT 1 FROM webhooks) OR ${memDb.seq.webhook} > 0))`
    ),
    pgDb.execute(
      sql`SELECT setval(pg_get_serial_sequence('webhook_deliveries', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM webhook_deliveries), 0), ${memDb.seq.webhookDelivery}, 1), (EXISTS (SELECT 1 FROM webhook_deliveries) OR ${memDb.seq.webhookDelivery} > 0))`
    ),
    pgDb.execute(
      sql`SELECT setval(pg_get_serial_sequence('audit_log', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM audit_log), 0), ${memDb.seq.audit}, 1), (EXISTS (SELECT 1 FROM audit_log) OR ${memDb.seq.audit} > 0))`
    ),
    pgDb
      .execute(
        sql`SELECT setval(pg_get_serial_sequence('polls', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM polls), 0), ${memDb.seq.poll}, 1), (EXISTS (SELECT 1 FROM polls) OR ${memDb.seq.poll} > 0))`
      )
      .catch(() => {}),
  ]);
}

export async function ensureHydratedFromDb(): Promise<void> {
  if (!isDbPersistenceActive() || hydrated) return;
  if (customDbBackendForTests) {
    hydrated = true;
    return;
  }
  if (hydrationPromise) return hydrationPromise;

  hydrationPromise = (async () => {
    try {
      await runPendingMigrations();

      const [
        userRows,
        sessionRows,
        chatRows,
        memberRows,
        fileRows,
        messageRows,
        editRows,
        reactionRows,
        notifRows,
        groupRows,
        groupMemberRows,
        webhookRows,
        deliveryRows,
        auditRows,
        pollRows,
        pollVoteRows,
      ] = await Promise.all([
        pgDb.select().from(users).orderBy(asc(users.id)),
        pgDb.select().from(sessions).orderBy(asc(sessions.id)),
        pgDb.select().from(chats).orderBy(asc(chats.id)),
        pgDb.select().from(chatMembers).orderBy(asc(chatMembers.id)),
        pgDb.select().from(files).orderBy(asc(files.id)),
        pgDb.select().from(messages).orderBy(asc(messages.id)),
        pgDb.select().from(messageEdits).orderBy(asc(messageEdits.id)),
        pgDb.select().from(reactions).orderBy(asc(reactions.id)),
        pgDb.select().from(notifications).orderBy(asc(notifications.id)),
        pgDb.select().from(userGroups).orderBy(asc(userGroups.id)),
        pgDb.select().from(groupMembers).orderBy(asc(groupMembers.id)),
        pgDb.select().from(webhooks).orderBy(asc(webhooks.id)),
        pgDb.select().from(webhookDeliveries).orderBy(asc(webhookDeliveries.id)),
        pgDb.select().from(auditLog).orderBy(desc(auditLog.id)).limit(2000),
        pgDb.select().from(polls).orderBy(asc(polls.id)).catch(() => []),
        pgDb.select().from(pollVotes).orderBy(asc(pollVotes.id)).catch(() => []),
      ]);

      memDb.users.clear();
      memDb.usersByUsername.clear();
      for (const u of userRows) {
        const rec = mapUserRow(u);
        memDb.users.set(rec.id, rec);
        memDb.usersByUsername.set(rec.username, rec.id);
        if (rec.id > memDb.seq.user) memDb.seq.user = rec.id;
      }

      memDb.sessions.clear();
      memDb.sessionsByTokenHash.clear();
      const nowMs = Date.now();
      for (const s of sessionRows) {
        if (s.id > memDb.seq.session) memDb.seq.session = s.id;
        const expMs = s.expiresAt.getTime();
        if (expMs <= nowMs) continue;
        memDb.sessions.set(s.id, {
          id: s.id,
          user_id: s.userId,
          token_hash: s.tokenHash,
          created_at: toIso(s.createdAt),
          expires_at: expMs,
          ip_address: s.ipAddress,
          user_agent: s.userAgent,
        });
        memDb.sessionsByTokenHash.set(s.tokenHash, s.id);
      }

      memDb.chats.clear();
      for (const c of chatRows) {
        const rec = mapChatRow(c);
        memDb.chats.set(rec.id, rec);
        if (rec.id > memDb.seq.chat) memDb.seq.chat = rec.id;
      }

      memDb.chatMembers.length = 0;
      for (const m of memberRows) {
        memDb.chatMembers.push(mapChatMemberRow(m));
      }

      memDb.files.clear();
      for (const f of fileRows) {
        memDb.files.set(f.id, {
          id: f.id,
          uploader_id: f.uploaderId,
          chat_id: f.chatId,
          filename: f.filename,
          mime_type: f.mimeType,
          size: f.size,
          stored_size: f.storedSize,
          compressed: f.compressed,
          encrypted: f.encrypted,
          key_id: f.keyId || 'v1',
          iv: Buffer.from(f.ivB64, 'base64'),
          auth_tag: Buffer.from(f.authTagB64, 'base64'),
          checksum: f.checksum,
          scan_status: f.scanStatus,
          data: Buffer.from(f.dataB64 || '', 'base64'),
          created_at: toIso(f.createdAt),
          expires_at: f.expiresAt ? f.expiresAt.getTime() : null,
        });
        if (f.id > memDb.seq.file) memDb.seq.file = f.id;
      }

      memDb.messages.clear();
      for (const m of messageRows) {
        const rec = mapMessageRow(m);
        memDb.messages.set(rec.id, rec);
        if (rec.id > memDb.seq.message) memDb.seq.message = rec.id;
      }

      memDb.messageEdits.length = 0;
      for (const e of editRows) {
        memDb.messageEdits.push({
          id: e.id,
          message_id: e.messageId,
          old_body: e.oldBody,
          edited_at: toIso(e.editedAt),
        });
        if (e.id > memDb.seq.messageEdit) memDb.seq.messageEdit = e.id;
      }

      memDb.reactions.length = 0;
      for (const r of reactionRows) {
        memDb.reactions.push({
          message_id: r.messageId,
          user_id: r.userId,
          emoji: r.emoji,
          created_at: toIso(r.createdAt),
        });
      }

      memDb.notifications.length = 0;
      for (const n of notifRows) {
        memDb.notifications.push({
          id: n.id,
          user_id: n.userId,
          type: n.type,
          chat_id: n.chatId,
          message_id: n.messageId,
          text: n.text,
          is_read: n.isRead,
          created_at: toIso(n.createdAt),
        });
        if (n.id > memDb.seq.notification) memDb.seq.notification = n.id;
      }

      memDb.userGroups.clear();
      for (const g of groupRows) {
        memDb.userGroups.set(g.id, {
          id: g.id,
          name: g.name,
          description: g.description,
          created_by: g.createdBy,
          created_at: toIso(g.createdAt),
        });
        if (g.id > memDb.seq.group) memDb.seq.group = g.id;
      }

      memDb.groupMembers.length = 0;
      for (const gm of groupMemberRows) {
        memDb.groupMembers.push({
          group_id: gm.groupId,
          user_id: gm.userId,
          joined_at: toIso(gm.joinedAt),
        });
      }

      memDb.webhooks.clear();
      for (const w of webhookRows) {
        memDb.webhooks.set(w.id, {
          id: w.id,
          url: w.url,
          event: w.event,
          channel: w.channel || 'generic',
          secret: w.secret,
          is_active: w.isActive,
          created_by: w.createdBy,
          created_at: toIso(w.createdAt),
        });
        if (w.id > memDb.seq.webhook) memDb.seq.webhook = w.id;
      }

      memDb.webhookDeliveries.length = 0;
      for (const wd of deliveryRows) {
        memDb.webhookDeliveries.push({
          id: wd.id,
          webhook_id: wd.webhookId,
          event: wd.event,
          status_code: wd.statusCode,
          ok: wd.ok,
          error: wd.error,
          created_at: toIso(wd.createdAt),
        });
        if (wd.id > memDb.seq.webhookDelivery) memDb.seq.webhookDelivery = wd.id;
      }

      memDb.auditLog.length = 0;
      for (const a of auditRows.reverse()) {
        memDb.auditLog.push({
          id: a.id,
          user_id: a.userId,
          action: a.action,
          details: a.details,
          ip_address: a.ipAddress,
          created_at: toIso(a.createdAt),
        });
        if (a.id > memDb.seq.audit) memDb.seq.audit = a.id;
      }

      memDb.polls.clear();
      for (const p of pollRows) {
        let parsedOptions: PollOptionRecord[] = [];
        try {
          parsedOptions = JSON.parse(p.optionsJson) as PollOptionRecord[];
        } catch {
          parsedOptions = [];
        }
        memDb.polls.set(p.id, {
          id: p.id,
          chat_id: p.chatId,
          message_id: p.messageId,
          creator_id: p.creatorId,
          question: p.question,
          options: parsedOptions,
          allows_multiple: p.allowsMultiple,
          is_closed: p.isClosed,
          created_at: toIso(p.createdAt),
          closed_at: toIsoOrNull(p.closedAt),
        });
        if (p.id > memDb.seq.poll) memDb.seq.poll = p.id;
      }

      memDb.pollVotes.length = 0;
      for (const v of pollVoteRows) {
        memDb.pollVotes.push({
          poll_id: v.pollId,
          user_id: v.userId,
          option_id: v.optionId,
          created_at: toIso(v.createdAt),
        });
      }

      rebuildIndexes();
      await alignPostgresSequences();
      hydrated = true;
    } catch (error) {
      console.error('Database hydration failed:', error);
      throw new Error('Database initialization failed. Please try again later.', { cause: error });
    } finally {
      hydrationPromise = null;
    }
  })();

  return hydrationPromise;
}

function runWriteBehind(label: string, op: () => Promise<void>): void {
  if (!isDbPersistenceActive() || customDbBackendForTests) return;
  void op().catch((err) => {
    console.error(`PostgreSQL persistence error (${label}):`, err);
  });
}

function mergeUserIntoMemDb(rec: UserRecord): UserRecord {
  const prev = memDb.users.get(rec.id);
  if (prev && prev.username !== rec.username) {
    memDb.usersByUsername.delete(prev.username);
  }
  memDb.users.set(rec.id, rec);
  memDb.usersByUsername.set(rec.username, rec.id);
  if (rec.id > memDb.seq.user) memDb.seq.user = rec.id;
  return rec;
}

function mergeChatIntoMemDb(chat: ChatRecord): ChatRecord {
  memDb.chats.set(chat.id, chat);
  if (chat.id > memDb.seq.chat) memDb.seq.chat = chat.id;
  return chat;
}

function mergeMessageIntoMemDb(msg: MessageRecord): void {
  const existing = memDb.messages.get(msg.id);
  if (existing) {
    Object.assign(existing, msg);
  } else {
    addMessage(msg);
  }
  if (msg.id > memDb.seq.message) memDb.seq.message = msg.id;
}

export async function upsertFirebaseUser(
  uid: string,
  email: string,
  displayName?: string | null,
  provider = 'google'
): Promise<UserRecord> {
  const safeBase = (email.split('@')[0] || 'user')
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .slice(0, 24);
  const candidateUsername = safeBase.length >= 3 ? safeBase : `u_${uid.slice(0, 8)}`;

  if (isDbPersistenceActive() && !customDbBackendForTests) {
    try {
      const existingByUid = await pgDb.select().from(users).where(eq(users.uid, uid)).limit(1);
      let uniqueUsername = existingByUid[0]?.username || candidateUsername;
      if (!existingByUid[0]) {
        const collision = await pgDb
          .select({ id: users.id })
          .from(users)
          .where(eq(users.username, uniqueUsername))
          .limit(1);
        if (collision.length > 0) {
          uniqueUsername = `${candidateUsername.slice(0, 20)}_${uid.slice(0, 6)}`;
        }
      }

      const placeholderSalt = crypto.randomBytes(16).toString('hex');
      const placeholderHash = crypto.randomBytes(32).toString('hex');
      const now = new Date();

      await pgDb.execute(
        sql`SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM users), 0), ${memDb.seq.user}, 1), (EXISTS (SELECT 1 FROM users) OR ${memDb.seq.user} > 0))`
      );

      const rows = await pgDb
        .insert(users)
        .values({
          uid,
          username: uniqueUsername,
          passwordHash: placeholderHash,
          salt: placeholderSalt,
          email,
          displayName: displayName || null,
          oauthProvider: provider,
          oauthSubject: uid,
          lastLoginAt: now,
        })
        .onConflictDoUpdate({
          target: users.uid,
          set: {
            email,
            displayName: displayName || undefined,
            lastLoginAt: now,
          },
        })
        .returning();

      return mergeUserIntoMemDb(mapUserRow(rows[0]));
    } catch (error) {
      console.error('Database user upsert failed:', error);
      throw new DatabasePersistenceError('Database query failed. Please try again later.', 503, { cause: error });
    }
  }

  // Fallback in-memory / mock path
  const existingId = memDb.usersByUsername.get(candidateUsername);
  if (existingId && memDb.users.get(existingId)) {
    const existing = memDb.users.get(existingId)!;
    const updated: UserRecord = {
      ...existing,
      email,
      display_name: displayName || existing.display_name,
      last_login_at: nowIso(),
    };
    if (isDbPersistenceActive()) {
      await runDbTransaction(async (tx) => {
        await tx.upsertUser(updated, { uid, oauthProvider: provider, oauthSubject: uid });
      });
    }
    return mergeUserIntoMemDb(updated);
  }

  const now = nowIso();
  const buildUser = (id: number): UserRecord => ({
    id,
    username: candidateUsername,
    password_hash: crypto.randomBytes(32).toString('hex'),
    salt: crypto.randomBytes(16).toString('hex'),
    role: 'member',
    display_name: displayName || null,
    avatar_path: null,
    bio: null,
    email,
    phone: null,
    privacy_show_email: 0,
    privacy_show_phone: 0,
    privacy_online_visible: 1,
    theme: 'light',
    notify_enabled: 1,
    notify_push: 1,
    notify_email: 0,
    two_factor_secret: null,
    two_factor_enabled: 0,
    created_at: now,
    last_login_at: now,
    is_active: 1,
  });

  if (isDbPersistenceActive()) {
    const rec = await runDbTransaction(async (tx) => {
      const id = await tx.nextId('users');
      const created = buildUser(id);
      await tx.upsertUser(created, { uid, oauthProvider: provider, oauthSubject: uid });
      return created;
    });
    return mergeUserIntoMemDb(rec);
  }

  const id = ++memDb.seq.user;
  return mergeUserIntoMemDb(buildUser(id));
}

// ---------------- Transactional / Critical Operations (ARCH-01 + DEF-05) ----------------

async function applyWelcomeChatInTx(
  tx: DbTxContext,
  userId: number,
  now: string
): Promise<{ createdChat?: ChatRecord; createdMessage?: MessageRecord; addedMember?: ChatMemberRecord }> {
  const existingWelcome = await tx.findFirstActiveWelcomeChat();
  if (!existingWelcome) {
    const chatId = await tx.nextId('chats');
    const chat: ChatRecord = {
      id: chatId,
      kind: 'group',
      title: 'Общий круг',
      description: 'Общий чат сообщества Круг',
      topic: 'Добро пожаловать',
      is_private: 0,
      is_archived: 0,
      created_by: userId,
      created_at: now,
      updated_at: now,
    };
    await tx.upsertChat(chat);
    const ownerMember: ChatMemberRecord = {
      chat_id: chatId,
      user_id: userId,
      role: 'owner',
      joined_at: now,
      last_read_at: null,
    };
    await tx.upsertChatMember(ownerMember);
    const msgId = await tx.nextId('messages');
    const msg: MessageRecord = {
      id: msgId,
      chat_id: chatId,
      sender_id: userId,
      body: 'Добро пожаловать в чат «Общий круг»!',
      msg_type: 'text',
      file_id: null,
      reply_to: null,
      created_at: now,
      edited_at: null,
      read_at: null,
      delivered_at: now,
      is_deleted: 0,
      deleted_by: null,
    };
    await tx.upsertMessage(msg);
    return { createdChat: chat, createdMessage: msg, addedMember: ownerMember };
  }

  const members = await tx.listChatMembers(existingWelcome.id);
  if (!members.some((m) => m.user_id === userId)) {
    const member: ChatMemberRecord = {
      chat_id: existingWelcome.id,
      user_id: userId,
      role: 'member',
      joined_at: now,
      last_read_at: null,
    };
    await tx.upsertChatMember(member);
    return { createdChat: existingWelcome, addedMember: member };
  }
  return { createdChat: existingWelcome };
}

export async function registerUserWithWelcomeChatAsync(opts: {
  username: string;
  passwordHash: string;
  salt: string;
  email: string | null;
  now: string;
}): Promise<UserRecord> {
  if (!isDbPersistenceActive()) {
    if (memDb.usersByUsername.has(opts.username)) {
      throw new DuplicateUsernameError();
    }
    const id = ++memDb.seq.user;
    const user: UserRecord = {
      id,
      username: opts.username,
      password_hash: opts.passwordHash,
      salt: opts.salt,
      role: 'member',
      display_name: null,
      avatar_path: null,
      bio: null,
      email: opts.email,
      phone: null,
      privacy_show_email: 0,
      privacy_show_phone: 0,
      privacy_online_visible: 1,
      theme: 'light',
      notify_enabled: 1,
      notify_push: 1,
      notify_email: 0,
      two_factor_secret: null,
      two_factor_enabled: 0,
      created_at: opts.now,
      last_login_at: null,
      is_active: 1,
    };
    mergeUserIntoMemDb(user);
    ensureWelcomeChatStandalone(id, opts.now);
    return user;
  }

  const result = await runDbTransaction(async (tx) => {
    const existing = await tx.findUserByUsername(opts.username);
    if (existing) {
      throw new DuplicateUsernameError();
    }
    const userId = await tx.nextId('users');
    const user: UserRecord = {
      id: userId,
      username: opts.username,
      password_hash: opts.passwordHash,
      salt: opts.salt,
      role: 'member',
      display_name: null,
      avatar_path: null,
      bio: null,
      email: opts.email,
      phone: null,
      privacy_show_email: 0,
      privacy_show_phone: 0,
      privacy_online_visible: 1,
      theme: 'light',
      notify_enabled: 1,
      notify_push: 1,
      notify_email: 0,
      two_factor_secret: null,
      two_factor_enabled: 0,
      created_at: opts.now,
      last_login_at: null,
      is_active: 1,
    };
    await tx.upsertUser(user);
    const welcome = await applyWelcomeChatInTx(tx, userId, opts.now);
    return { user, welcome };
  });

  // Commit into memDb only after PostgreSQL transaction commits
  mergeUserIntoMemDb(result.user);
  if (result.welcome.createdChat) {
    mergeChatIntoMemDb(result.welcome.createdChat);
  }
  if (result.welcome.addedMember) {
    addChatMember(result.welcome.addedMember);
  }
  if (result.welcome.createdMessage) {
    mergeMessageIntoMemDb(result.welcome.createdMessage);
  }
  return result.user;
}

export function ensureWelcomeChatStandalone(userId: number, now = nowIso()): void {
  if (memDb.chats.size === 0) {
    const chatId = ++memDb.seq.chat;
    const chat: ChatRecord = {
      id: chatId,
      kind: 'group',
      title: 'Общий круг',
      description: 'Общий чат сообщества Круг',
      topic: 'Добро пожаловать',
      is_private: 0,
      is_archived: 0,
      created_by: userId,
      created_at: now,
      updated_at: now,
    };
    memDb.chats.set(chatId, chat);
    const member: ChatMemberRecord = {
      chat_id: chatId,
      user_id: userId,
      role: 'owner',
      joined_at: now,
      last_read_at: null,
    };
    addChatMember(member);
    const msgId = ++memDb.seq.message;
    const msg: MessageRecord = {
      id: msgId,
      chat_id: chatId,
      sender_id: userId,
      body: 'Добро пожаловать в чат «Общий круг»!',
      msg_type: 'text',
      file_id: null,
      reply_to: null,
      created_at: now,
      edited_at: null,
      read_at: null,
      delivered_at: now,
      is_deleted: 0,
      deleted_by: null,
    };
    addMessage(msg);
  } else {
    const allChats = Array.from(memDb.chats.values());
    const welcomeChat =
      allChats.find((c) => c.is_archived === 0 && c.title === 'Общий круг') ||
      allChats.find((c) => c.is_archived === 0 && !c.is_private) ||
      allChats.find((c) => c.is_archived === 0) ||
      allChats[0];
    if (welcomeChat && !isChatMember(welcomeChat.id, userId)) {
      addChatMember({
        chat_id: welcomeChat.id,
        user_id: userId,
        role: 'member',
        joined_at: now,
        last_read_at: null,
      });
    }
  }
}

export async function ensureWelcomeChatForUserAsync(userId: number): Promise<void> {
  if (!isDbPersistenceActive()) {
    ensureWelcomeChatStandalone(userId);
    return;
  }
  const now = nowIso();
  const welcome = await runDbTransaction((tx) => applyWelcomeChatInTx(tx, userId, now));
  if (welcome.createdChat) mergeChatIntoMemDb(welcome.createdChat);
  if (welcome.addedMember) addChatMember(welcome.addedMember);
  if (welcome.createdMessage) mergeMessageIntoMemDb(welcome.createdMessage);
}

export async function persistUserAsync(user: UserRecord, extra?: UserSyncExtra): Promise<void> {
  if (isDbPersistenceActive()) {
    await runDbTransaction((tx) => tx.upsertUser(user, extra));
  }
  mergeUserIntoMemDb(user);
}

export async function blockUserTx(target: UserRecord, block: number): Promise<void> {
  const updated: UserRecord = { ...target, is_active: 1 - block };
  if (isDbPersistenceActive()) {
    await runDbTransaction(async (tx) => {
      await tx.upsertUser(updated);
      if (block) {
        await tx.deleteSessionsByUserId(target.id);
      }
    });
  }
  Object.assign(target, updated);
  mergeUserIntoMemDb(target);
}

export async function createSessionRecordAsync(
  userId: number,
  tokenHashStr: string,
  createdAtMs: number,
  expiresAtMs: number,
  ip: string,
  ua: string
): Promise<SessionRecord> {
  if (!isDbPersistenceActive()) {
    const id = ++memDb.seq.session;
    const rec: SessionRecord = {
      id,
      user_id: userId,
      token_hash: tokenHashStr,
      created_at: new Date(createdAtMs).toISOString(),
      expires_at: expiresAtMs,
      ip_address: ip,
      user_agent: ua,
    };
    memDb.sessions.set(id, rec);
    memDb.sessionsByTokenHash.set(tokenHashStr, id);
    return rec;
  }

  const rec = await runDbTransaction(async (tx) => {
    const id = await tx.nextId('sessions');
    const session: SessionRecord = {
      id,
      user_id: userId,
      token_hash: tokenHashStr,
      created_at: new Date(createdAtMs).toISOString(),
      expires_at: expiresAtMs,
      ip_address: ip,
      user_agent: ua,
    };
    await tx.insertSession(session);
    return session;
  });

  memDb.sessions.set(rec.id, rec);
  memDb.sessionsByTokenHash.set(rec.token_hash, rec.id);
  if (rec.id > memDb.seq.session) memDb.seq.session = rec.id;
  return rec;
}

export async function deleteSessionInDbAsync(tokenHashStr: string): Promise<void> {
  if (!isDbPersistenceActive()) return;
  await runDbTransaction((tx) => tx.deleteSessionByHash(tokenHashStr));
}

export async function deleteUserSessionsInDbAsync(userId: number): Promise<void> {
  if (!isDbPersistenceActive()) return;
  await runDbTransaction((tx) => tx.deleteSessionsByUserId(userId));
}

export async function createChatWithMembersTx(opts: {
  kind: string;
  title: string | null;
  description: string | null;
  topic: string | null;
  isPrivate: number;
  userId: number;
  memberIds?: number[];
  now?: string;
}): Promise<{ chat: ChatRecord; members: ChatMemberRecord[] }> {
  const now = opts.now || nowIso();
  const extraMemberIds = Array.from(
    new Set((opts.memberIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0 && id !== opts.userId))
  );

  if (!isDbPersistenceActive()) {
    const chatId = ++memDb.seq.chat;
    const chat: ChatRecord = {
      id: chatId,
      kind: opts.kind,
      title: opts.title,
      description: opts.description,
      topic: opts.topic,
      is_private: opts.isPrivate,
      is_archived: 0,
      pinned_message_id: null,
      pinned_message_ids: [],
      avatar_path: null,
      created_by: opts.userId,
      created_at: now,
      updated_at: now,
    };
    memDb.chats.set(chatId, chat);
    const createdMembers: ChatMemberRecord[] = [];
    const ownerMember: ChatMemberRecord = {
      chat_id: chatId,
      user_id: opts.userId,
      role: 'owner',
      joined_at: now,
      last_read_at: null,
    };
    addChatMember(ownerMember);
    createdMembers.push(ownerMember);
    for (const targetId of extraMemberIds) {
      if (memDb.users.has(targetId) && !isChatMember(chatId, targetId)) {
        const m: ChatMemberRecord = {
          chat_id: chatId,
          user_id: targetId,
          role: 'member',
          joined_at: now,
          last_read_at: null,
        };
        addChatMember(m);
        createdMembers.push(m);
      }
    }
    return { chat, members: createdMembers };
  }

  const committed = await runDbTransaction(async (tx) => {
    const chatId = await tx.nextId('chats');
    const chat: ChatRecord = {
      id: chatId,
      kind: opts.kind,
      title: opts.title,
      description: opts.description,
      topic: opts.topic,
      is_private: opts.isPrivate,
      is_archived: 0,
      pinned_message_id: null,
      pinned_message_ids: [],
      avatar_path: null,
      created_by: opts.userId,
      created_at: now,
      updated_at: now,
    };
    await tx.upsertChat(chat);
    const ownerMember: ChatMemberRecord = {
      chat_id: chatId,
      user_id: opts.userId,
      role: 'owner',
      joined_at: now,
      last_read_at: null,
    };
    await tx.upsertChatMember(ownerMember);
    const createdMembers: ChatMemberRecord[] = [ownerMember];
    const resolvedUsers: UserRecord[] = [];

    for (const targetId of extraMemberIds) {
      const targetUser = memDb.users.get(targetId) || (await tx.findUserById(targetId));
      if (targetUser) {
        resolvedUsers.push(targetUser);
        const m: ChatMemberRecord = {
          chat_id: chatId,
          user_id: targetId,
          role: 'member',
          joined_at: now,
          last_read_at: null,
        };
        await tx.upsertChatMember(m);
        createdMembers.push(m);
      }
    }
    return { chat, members: createdMembers, resolvedUsers };
  });

  for (const u of committed.resolvedUsers) mergeUserIntoMemDb(u);
  mergeChatIntoMemDb(committed.chat);
  for (const m of committed.members) addChatMember(m);
  return { chat: committed.chat, members: committed.members };
}

export async function createDirectOrSavedChatTx(opts: {
  userId: number;
  targetUserId: number;
  title: string | null;
  now?: string;
}): Promise<{ chat: ChatRecord; members: ChatMemberRecord[] }> {
  const now = opts.now || nowIso();
  const memberIds = opts.targetUserId !== opts.userId ? [opts.targetUserId] : [];
  return createChatWithMembersTx({
    kind: 'direct',
    title: opts.title,
    description: null,
    topic: null,
    isPrivate: 1,
    userId: opts.userId,
    memberIds,
    now,
  });
}

export async function persistChatAsync(chat: ChatRecord): Promise<void> {
  if (isDbPersistenceActive()) {
    await runDbTransaction((tx) => tx.upsertChat(chat));
  }
  mergeChatIntoMemDb(chat);
}

export async function deleteChatAsync(chatId: number): Promise<void> {
  if (isDbPersistenceActive()) {
    await runDbTransaction((tx) => tx.deleteChat(chatId));
  }
}

export async function persistChatMemberAsync(member: ChatMemberRecord): Promise<void> {
  if (isDbPersistenceActive()) {
    await runDbTransaction((tx) => tx.upsertChatMember(member));
  }
}

export async function deleteChatMemberAsync(chatId: number, userId: number): Promise<void> {
  if (isDbPersistenceActive()) {
    await runDbTransaction((tx) => tx.deleteChatMember(chatId, userId));
  }
}

export async function addChatMemberWithNotificationTx(opts: {
  member: ChatMemberRecord;
  notifDraft?: { userId: number; type: string; chatId: number; text: string; now: string };
}): Promise<NotificationRecord | null> {
  if (!isDbPersistenceActive()) {
    addChatMember(opts.member);
    if (!opts.notifDraft) return null;
    const notif: NotificationRecord = {
      id: ++memDb.seq.notification,
      user_id: opts.notifDraft.userId,
      type: opts.notifDraft.type,
      chat_id: opts.notifDraft.chatId,
      message_id: null,
      text: opts.notifDraft.text,
      is_read: 0,
      created_at: opts.notifDraft.now,
    };
    addNotification(notif);
    return notif;
  }

  const notif = await runDbTransaction(async (tx) => {
    await tx.upsertChatMember(opts.member);
    if (!opts.notifDraft) return null;
    const id = await tx.nextId('notifications');
    const created: NotificationRecord = {
      id,
      user_id: opts.notifDraft.userId,
      type: opts.notifDraft.type,
      chat_id: opts.notifDraft.chatId,
      message_id: null,
      text: opts.notifDraft.text,
      is_read: 0,
      created_at: opts.notifDraft.now,
    };
    await tx.upsertNotification(created);
    return created;
  });

  addChatMember(opts.member);
  if (notif) {
    addNotification(notif);
    if (notif.id > memDb.seq.notification) memDb.seq.notification = notif.id;
  }
  return notif;
}

export interface NotificationDraftInput {
  user_id: number;
  type: string;
  chat_id: number;
  text: string;
}

export interface CreateMessageTxInput {
  chat: ChatRecord | undefined;
  chatId: number;
  userId: number;
  body: string;
  msgType: string;
  fileId: number | null;
  replyTo: number | null;
  forwardedFrom: number | null;
  linkPreview: LinkPreviewRecord | null;
  voiceDurationSec: number | null;
  now: string;
  pollDraft?: {
    question: string;
    options: string[];
    allowsMultiple: boolean;
  };
  notifDrafts: NotificationDraftInput[];
}

export async function createMessageTx(input: CreateMessageTxInput): Promise<{
  message: MessageRecord;
  poll: PollRecord | null;
  notifications: NotificationRecord[];
}> {
  if (!isDbPersistenceActive()) {
    const messageId = ++memDb.seq.message;
    const msg: MessageRecord = {
      id: messageId,
      chat_id: input.chatId,
      sender_id: input.userId,
      body: input.body,
      msg_type: input.msgType,
      file_id: input.fileId,
      reply_to: input.replyTo,
      forwarded_from: input.forwardedFrom,
      link_preview: input.linkPreview,
      voice_duration_sec: input.voiceDurationSec,
      created_at: input.now,
      edited_at: null,
      read_at: null,
      delivered_at: input.now,
      is_deleted: 0,
      deleted_by: null,
    };
    addMessage(msg);

    let pollRec: PollRecord | null = null;
    if (input.pollDraft) {
      const pollId = ++memDb.seq.poll;
      pollRec = {
        id: pollId,
        chat_id: input.chatId,
        message_id: messageId,
        creator_id: input.userId,
        question: input.pollDraft.question,
        options: input.pollDraft.options.map((text, idx) => ({ id: idx + 1, text })),
        allows_multiple: input.pollDraft.allowsMultiple,
        is_closed: false,
        created_at: input.now,
        closed_at: null,
      };
      addPoll(pollRec);
    }

    if (input.chat) {
      input.chat.updated_at = input.now;
    }

    const createdNotifs: NotificationRecord[] = [];
    for (const draft of input.notifDrafts) {
      const notif: NotificationRecord = {
        id: ++memDb.seq.notification,
        user_id: draft.user_id,
        type: draft.type,
        chat_id: draft.chat_id,
        message_id: messageId,
        text: draft.text,
        is_read: 0,
        created_at: input.now,
      };
      addNotification(notif);
      createdNotifs.push(notif);
    }

    return { message: msg, poll: pollRec, notifications: createdNotifs };
  }

  const committed = await runDbTransaction(async (tx) => {
    const messageId = await tx.nextId('messages');
    const msg: MessageRecord = {
      id: messageId,
      chat_id: input.chatId,
      sender_id: input.userId,
      body: input.body,
      msg_type: input.msgType,
      file_id: input.fileId,
      reply_to: input.replyTo,
      forwarded_from: input.forwardedFrom,
      link_preview: input.linkPreview,
      voice_duration_sec: input.voiceDurationSec,
      created_at: input.now,
      edited_at: null,
      read_at: null,
      delivered_at: input.now,
      is_deleted: 0,
      deleted_by: null,
    };
    await tx.upsertMessage(msg);

    let pollRec: PollRecord | null = null;
    if (input.pollDraft) {
      const pollId = await tx.nextId('polls');
      pollRec = {
        id: pollId,
        chat_id: input.chatId,
        message_id: messageId,
        creator_id: input.userId,
        question: input.pollDraft.question,
        options: input.pollDraft.options.map((text, idx) => ({ id: idx + 1, text })),
        allows_multiple: input.pollDraft.allowsMultiple,
        is_closed: false,
        created_at: input.now,
        closed_at: null,
      };
      await tx.upsertPoll(pollRec);
    }

    const updatedChat: ChatRecord | null = input.chat
      ? { ...input.chat, updated_at: input.now }
      : await tx.findChatById(input.chatId);
    if (updatedChat) {
      updatedChat.updated_at = input.now;
      await tx.upsertChat(updatedChat);
    }

    const createdNotifs: NotificationRecord[] = [];
    for (const draft of input.notifDrafts) {
      const notifId = await tx.nextId('notifications');
      createdNotifs.push({
        id: notifId,
        user_id: draft.user_id,
        type: draft.type,
        chat_id: draft.chat_id,
        message_id: messageId,
        text: draft.text,
        is_read: 0,
        created_at: input.now,
      });
    }
    if (createdNotifs.length > 0) {
      await tx.insertNotifications(createdNotifs);
    }

    return { msg, pollRec, updatedChat, createdNotifs };
  });

  // Update memDb only after DB transaction commit
  mergeMessageIntoMemDb(committed.msg);
  if (committed.pollRec) {
    addPoll(committed.pollRec);
    if (committed.pollRec.id > memDb.seq.poll) memDb.seq.poll = committed.pollRec.id;
  }
  if (committed.updatedChat && input.chat) {
    input.chat.updated_at = committed.updatedChat.updated_at;
    mergeChatIntoMemDb(input.chat);
  }
  for (const n of committed.createdNotifs) {
    addNotification(n);
    if (n.id > memDb.seq.notification) memDb.seq.notification = n.id;
  }

  return {
    message: committed.msg,
    poll: committed.pollRec,
    notifications: committed.createdNotifs,
  };
}

export async function persistMessageUpdateAsync(msg: MessageRecord): Promise<void> {
  if (isDbPersistenceActive()) {
    await runDbTransaction((tx) => tx.upsertMessage(msg));
  }
}

export async function editMessageTx(opts: {
  msg: MessageRecord;
  newBody: string;
  linkPreview: LinkPreviewRecord | null;
  now: string;
}): Promise<MessageEditRecord> {
  const candidateMsg: MessageRecord = {
    ...opts.msg,
    body: opts.newBody,
    edited_at: opts.now,
    link_preview: opts.linkPreview,
  };

  if (!isDbPersistenceActive()) {
    const editRec: MessageEditRecord = {
      id: ++memDb.seq.messageEdit,
      message_id: opts.msg.id,
      old_body: opts.msg.body,
      edited_at: opts.now,
    };
    memDb.messageEdits.push(editRec);
    Object.assign(opts.msg, candidateMsg);
    return editRec;
  }

  const editRec = await runDbTransaction(async (tx) => {
    const editId = await tx.nextId('message_edits');
    const rec: MessageEditRecord = {
      id: editId,
      message_id: opts.msg.id,
      old_body: opts.msg.body,
      edited_at: opts.now,
    };
    await tx.insertMessageEdit(rec);
    await tx.upsertMessage(candidateMsg);
    return rec;
  });

  memDb.messageEdits.push(editRec);
  if (editRec.id > memDb.seq.messageEdit) memDb.seq.messageEdit = editRec.id;
  Object.assign(opts.msg, candidateMsg);
  return editRec;
}

export async function deleteMessagesTx(opts: {
  targetMessages: MessageRecord[];
  userId: number;
  updatedChat?: ChatRecord | null;
}): Promise<void> {
  const updatedMsgs = opts.targetMessages.map((m) => ({
    ...m,
    is_deleted: 1,
    deleted_by: opts.userId,
    body: '',
  }));

  if (isDbPersistenceActive()) {
    await runDbTransaction(async (tx) => {
      for (const m of updatedMsgs) {
        await tx.upsertMessage(m);
      }
      if (opts.updatedChat) {
        await tx.upsertChat(opts.updatedChat);
      }
    });
  }

  for (let i = 0; i < opts.targetMessages.length; i++) {
    const target = opts.targetMessages[i];
    setMessageDeletedFlag(target, 1);
    target.deleted_by = updatedMsgs[i].deleted_by;
    target.body = updatedMsgs[i].body;
  }
}

export async function markMessagesReadTx(opts: {
  updatedMessages: MessageRecord[];
  updatedMember?: ChatMemberRecord | null;
}): Promise<void> {
  if (opts.updatedMessages.length === 0 && !opts.updatedMember) return;
  if (isDbPersistenceActive()) {
    await runDbTransaction(async (tx) => {
      for (const m of opts.updatedMessages) {
        await tx.upsertMessage(m);
      }
      if (opts.updatedMember) {
        await tx.upsertChatMember(opts.updatedMember);
      }
    });
  }
}

export async function toggleReactionTx(messageId: number, userId: number, emoji: string): Promise<boolean> {
  if (!isDbPersistenceActive()) {
    return toggleMessageReaction(messageId, userId, emoji);
  }
  const already = memDb.reactions.some(
    (r) => r.message_id === messageId && r.user_id === userId && r.emoji === emoji
  );
  const nextAdded = !already;
  await runDbTransaction((tx) => tx.syncReaction(messageId, userId, emoji, nextAdded));
  return toggleMessageReaction(messageId, userId, emoji);
}

export async function votePollTx(
  pollId: number,
  userId: number,
  nextOptionIds: number[],
  now = nowIso()
): Promise<PollVoteRecord[]> {
  const uniqueIds = Array.from(new Set(nextOptionIds));
  const candidateVotes: PollVoteRecord[] = uniqueIds.map((optionId) => ({
    poll_id: pollId,
    user_id: userId,
    option_id: optionId,
    created_at: now,
  }));
  if (isDbPersistenceActive()) {
    await runDbTransaction((tx) => tx.replacePollVotes(pollId, userId, candidateVotes));
  }
  return setPollVotesForUser(pollId, userId, uniqueIds);
}

export async function closePollTx(poll: PollRecord, now = nowIso()): Promise<void> {
  if (poll.is_closed) return;
  const candidate: PollRecord = { ...poll, is_closed: true, closed_at: now };
  if (isDbPersistenceActive()) {
    await runDbTransaction((tx) => tx.upsertPoll(candidate));
  }
  poll.is_closed = true;
  poll.closed_at = now;
}

export async function allocateFileIdAsync(): Promise<number> {
  if (!isDbPersistenceActive()) {
    return ++memDb.seq.file;
  }
  const id = await runDbTransaction((tx) => tx.nextId('files'));
  if (id > memDb.seq.file) memDb.seq.file = id;
  return id;
}

export async function persistFileAsync(file: FileRecord, storageKey: string | null): Promise<void> {
  if (isDbPersistenceActive()) {
    await runDbTransaction((tx) => tx.upsertFile(file, storageKey));
  }
}

export async function deleteFileAsync(fileId: number): Promise<void> {
  if (isDbPersistenceActive()) {
    await runDbTransaction((tx) => tx.deleteFile(fileId));
  }
}

export async function createUserGroupTx(opts: {
  name: string;
  description: string | null;
  createdBy: number;
  now?: string;
}): Promise<UserGroupRecord> {
  const now = opts.now || nowIso();
  if (!isDbPersistenceActive()) {
    const id = ++memDb.seq.group;
    const group: UserGroupRecord = {
      id,
      name: opts.name,
      description: opts.description,
      created_by: opts.createdBy,
      created_at: now,
    };
    memDb.userGroups.set(id, group);
    return group;
  }
  const group = await runDbTransaction(async (tx) => {
    const id = await tx.nextId('user_groups');
    const created: UserGroupRecord = {
      id,
      name: opts.name,
      description: opts.description,
      created_by: opts.createdBy,
      created_at: now,
    };
    await tx.upsertUserGroup(created);
    return created;
  });
  memDb.userGroups.set(group.id, group);
  if (group.id > memDb.seq.group) memDb.seq.group = group.id;
  return group;
}

export async function addGroupMemberAsync(gm: GroupMemberRecord): Promise<void> {
  if (isDbPersistenceActive()) {
    await runDbTransaction((tx) => tx.insertGroupMember(gm));
  }
  addGroupMemberRecord(gm);
}

export async function deleteGroupMemberAsync(groupId: number, userId: number): Promise<void> {
  if (isDbPersistenceActive()) {
    await runDbTransaction((tx) => tx.deleteGroupMember(groupId, userId));
  }
}

export async function markNotificationsReadTx(targets: NotificationRecord[]): Promise<void> {
  if (targets.length === 0) return;
  const updated = targets.map((n) => ({ ...n, is_read: 1 }));
  if (isDbPersistenceActive()) {
    await runDbTransaction(async (tx) => {
      for (const n of updated) {
        await tx.upsertNotification(n);
      }
    });
  }
  for (const n of targets) {
    markNotificationReadInStore(n);
  }
}

// ---------------- Cross-Instance Read Sync Helpers (ARCH-01) ----------------

type UserByIdLookupFn = (userId: number) => Promise<UserRecord | null>;
let customUserLookupForTests: UserByIdLookupFn | null = null;

export function setUserLookupForTests(fn: UserByIdLookupFn | null): void {
  customUserLookupForTests = fn;
}

export async function fetchUserByIdFromDb(userId: number): Promise<UserRecord | null> {
  if (!Number.isInteger(userId) || userId <= 0) return null;

  if (customUserLookupForTests) {
    try {
      const rec = await customUserLookupForTests(userId);
      if (rec) mergeUserIntoMemDb(rec);
      return rec;
    } catch {
      return null;
    }
  }

  if (!isDbPersistenceActive()) return null;
  try {
    const rec = await runDbRead((ctx) => ctx.findUserById(userId));
    if (rec) mergeUserIntoMemDb(rec);
    return rec;
  } catch (error) {
    console.error('Database user lookup failed:', error);
    return null;
  }
}

export async function fetchUserByUsernameFromDb(username: string): Promise<UserRecord | null> {
  if (!username || !isDbPersistenceActive()) return null;
  try {
    const rec = await runDbRead((ctx) => ctx.findUserByUsername(username));
    if (rec) mergeUserIntoMemDb(rec);
    return rec;
  } catch (error) {
    console.error('Database username lookup failed:', error);
    return null;
  }
}

export async function fetchChatAndMembersFromDb(
  chatId: number
): Promise<{ chat: ChatRecord; members: ChatMemberRecord[] } | null> {
  if (!Number.isInteger(chatId) || chatId <= 0 || !isDbPersistenceActive()) return null;
  try {
    const loaded = await runDbRead(async (ctx) => {
      const chat = await ctx.findChatById(chatId);
      if (!chat) return null;
      const members = await ctx.listChatMembers(chatId);
      const memberUsers: UserRecord[] = [];
      for (const m of members) {
        if (!memDb.users.has(m.user_id)) {
          const u = await ctx.findUserById(m.user_id);
          if (u) memberUsers.push(u);
        }
      }
      return { chat, members, memberUsers };
    });
    if (!loaded) return null;
    for (const u of loaded.memberUsers) mergeUserIntoMemDb(u);
    mergeChatIntoMemDb(loaded.chat);
    for (const m of loaded.members) {
      if (!isChatMember(chatId, m.user_id)) {
        addChatMember(m);
      } else {
        const existing = memDb.membersByChat.get(chatId)?.get(m.user_id);
        if (existing) Object.assign(existing, m);
      }
    }
    return { chat: loaded.chat, members: loaded.members };
  } catch (error) {
    console.error('Database chat hydration failed:', error);
    return null;
  }
}

export async function hydrateChatsForUserFromDb(userId: number): Promise<void> {
  if (!isDbPersistenceActive()) return;
  try {
    const chatIds = await runDbRead((ctx) => ctx.listUserChatIds(userId));
    for (const cid of chatIds) {
      if (!memDb.chats.has(cid) || !isChatMember(cid, userId)) {
        await fetchChatAndMembersFromDb(cid);
      }
    }
  } catch (error) {
    console.error('Database user chats hydration failed:', error);
  }
}

export async function ensureSendersLoadedFromDb(senderIds: number[]): Promise<void> {
  if (!isDbPersistenceActive()) return;
  const missing = Array.from(new Set(senderIds)).filter((id) => Number.isInteger(id) && id > 0 && !memDb.users.has(id));
  if (missing.length === 0) return;
  await Promise.all(missing.map((id) => fetchUserByIdFromDb(id)));
}

export async function fetchMessageByIdFromDb(messageId: number): Promise<MessageRecord | null> {
  if (!Number.isInteger(messageId) || messageId <= 0 || !isDbPersistenceActive()) return null;
  try {
    const msg = await runDbRead((ctx) => ctx.findMessageById(messageId));
    if (msg) mergeMessageIntoMemDb(msg);
    return msg;
  } catch {
    return null;
  }
}

// ---------------- Legacy / Write-Behind Wrappers ----------------

export function syncUser(user: UserRecord, extra?: UserSyncExtra): void {
  runWriteBehind('syncUser', () => createDrizzleTxContext(pgDb).upsertUser(user, extra));
}

export function syncSession(id: number, userId: number, hash: string, expiresAtMs: number, ip: string, ua: string): void {
  runWriteBehind('syncSession', () =>
    createDrizzleTxContext(pgDb).insertSession({
      id,
      user_id: userId,
      token_hash: hash,
      created_at: nowIso(),
      expires_at: expiresAtMs,
      ip_address: ip,
      user_agent: ua,
    })
  );
}

export function deleteSessionInDb(tokenHashStr: string): void {
  runWriteBehind('deleteSession', () => createDrizzleTxContext(pgDb).deleteSessionByHash(tokenHashStr));
}

export function deleteUserSessionsInDb(userId: number): void {
  runWriteBehind('deleteUserSessions', () => createDrizzleTxContext(pgDb).deleteSessionsByUserId(userId));
}

export function syncChat(chat: ChatRecord): void {
  runWriteBehind('syncChat', () => createDrizzleTxContext(pgDb).upsertChat(chat));
}

export function deleteChatInDb(chatId: number): void {
  runWriteBehind('deleteChat', () => createDrizzleTxContext(pgDb).deleteChat(chatId));
}

export function syncChatMember(member: ChatMemberRecord): void {
  runWriteBehind('syncChatMember', () => createDrizzleTxContext(pgDb).upsertChatMember(member));
}

export function deleteChatMemberInDb(chatId: number, userId: number): void {
  runWriteBehind('deleteChatMember', () => createDrizzleTxContext(pgDb).deleteChatMember(chatId, userId));
}

export function syncMessage(msg: MessageRecord): void {
  runWriteBehind('syncMessage', () => createDrizzleTxContext(pgDb).upsertMessage(msg));
}

export function syncMessageEdit(edit: MessageEditRecord): void {
  runWriteBehind('syncMessageEdit', () => createDrizzleTxContext(pgDb).insertMessageEdit(edit));
}

export function syncReaction(messageId: number, userId: number, emoji: string, added: boolean): void {
  runWriteBehind('syncReaction', () => createDrizzleTxContext(pgDb).syncReaction(messageId, userId, emoji, added));
}

export function syncPoll(poll: PollRecord): void {
  runWriteBehind('syncPoll', () => createDrizzleTxContext(pgDb).upsertPoll(poll));
}

export function syncPollVotes(pollId: number, userId: number, votes: PollVoteRecord[]): void {
  runWriteBehind('syncPollVotes', () => createDrizzleTxContext(pgDb).replacePollVotes(pollId, userId, votes));
}

export function syncFile(file: FileRecord, storageKey?: string | null): void {
  runWriteBehind('syncFile', () => createDrizzleTxContext(pgDb).upsertFile(file, storageKey || null));
}

export function deleteFileInDb(fileId: number): void {
  runWriteBehind('deleteFile', () => createDrizzleTxContext(pgDb).deleteFile(fileId));
}

export function syncNotification(n: NotificationRecord): void {
  runWriteBehind('syncNotification', () => createDrizzleTxContext(pgDb).upsertNotification(n));
}

export function syncUserGroup(group: UserGroupRecord): void {
  runWriteBehind('syncUserGroup', () => createDrizzleTxContext(pgDb).upsertUserGroup(group));
}

export function syncGroupMember(member: GroupMemberRecord): void {
  runWriteBehind('syncGroupMember', () => createDrizzleTxContext(pgDb).insertGroupMember(member));
}

export function deleteGroupMemberInDb(groupId: number, userId: number): void {
  runWriteBehind('deleteGroupMember', () => createDrizzleTxContext(pgDb).deleteGroupMember(groupId, userId));
}

export function syncWebhook(w: WebhookRecord, channel?: string): void {
  runWriteBehind('syncWebhook', () => createDrizzleTxContext(pgDb).upsertWebhook(w, channel));
}

export function deleteWebhookInDb(id: number): void {
  runWriteBehind('deleteWebhook', () => createDrizzleTxContext(pgDb).deleteWebhook(id));
}

export function syncWebhookDelivery(d: WebhookDeliveryRecord): void {
  runWriteBehind('syncWebhookDelivery', async () => {
    await pgDb
      .insert(webhookDeliveries)
      .values({
        id: d.id,
        webhookId: d.webhook_id,
        event: d.event,
        statusCode: d.status_code,
        ok: d.ok,
        error: d.error,
        createdAt: new Date(d.created_at),
      })
      .onConflictDoNothing();
  });
}

export function syncAuditLog(entry: AuditLogRecord): void {
  runWriteBehind('syncAuditLog', async () => {
    await pgDb
      .insert(auditLog)
      .values({
        id: entry.id,
        userId: entry.user_id,
        action: entry.action,
        details: entry.details,
        ipAddress: entry.ip_address,
        createdAt: new Date(entry.created_at),
      })
      .onConflictDoNothing();
  });
}

export async function savePushSubscriptionInDb(
  userId: number,
  endpoint: string,
  p256dh: string,
  auth: string,
  userAgent: string
): Promise<void> {
  if (!isDbPersistenceActive() || customDbBackendForTests) return;
  try {
    await pgDb
      .insert(pushSubscriptions)
      .values({ userId, endpoint, p256dh, auth, userAgent })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: { userId, p256dh, auth, userAgent },
      });
  } catch (error) {
    console.error('Database push subscription save failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function deletePushSubscriptionInDb(userId: number, endpoint?: string): Promise<void> {
  if (!isDbPersistenceActive() || customDbBackendForTests) return;
  try {
    if (endpoint) {
      await pgDb
        .delete(pushSubscriptions)
        .where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint)));
    } else {
      await pgDb.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
    }
  } catch (error) {
    console.error('Database push subscription delete failed:', error);
  }
}

export async function loadPushSubscriptionsFromDb(): Promise<
  Array<{ user_id: number; endpoint: string; p256dh: string; auth: string; user_agent: string; created_at: string }>
> {
  if (!isDbPersistenceActive() || customDbBackendForTests) return [];
  try {
    const rows = await pgDb.select().from(pushSubscriptions);
    return rows.map((r) => ({
      user_id: r.userId,
      endpoint: r.endpoint,
      p256dh: r.p256dh,
      auth: r.auth,
      user_agent: r.userAgent,
      created_at: toIso(r.createdAt),
    }));
  } catch {
    return [];
  }
}

export async function searchMessagesRussianFts(chatId: number, query: string): Promise<number[]> {
  if (!isDbPersistenceActive() || customDbBackendForTests) return [];
  try {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const rows = await pgDb
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.chatId, chatId),
          eq(messages.isDeleted, 0),
          sql`(to_tsvector('russian', ${messages.body}) @@ plainto_tsquery('russian', ${trimmed}) OR ${ilike(messages.body, `%${trimmed}%`)})`
        )
      )
      .orderBy(desc(messages.id))
      .limit(200);
    return rows.map((r) => r.id);
  } catch (error) {
    console.error('Full-text search failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function searchGlobalMessagesInDb(chatIds: number[], query: string, limit = 30): Promise<number[]> {
  if (!isDbPersistenceActive() || customDbBackendForTests || chatIds.length === 0) return [];
  try {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const safeLimit = Math.min(100, Math.max(1, limit));
    const rows = await pgDb
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          inArray(messages.chatId, chatIds),
          eq(messages.isDeleted, 0),
          sql`(to_tsvector('russian', ${messages.body}) @@ plainto_tsquery('russian', ${trimmed}) OR ${ilike(messages.body, `%${trimmed}%`)})`
        )
      )
      .orderBy(desc(messages.id))
      .limit(safeLimit);
    return rows.map((r) => r.id);
  } catch (error) {
    console.error('Global message search failed:', error);
    return [];
  }
}

export interface DbMessagesQueryOptions {
  chatId: number;
  limit: number;
  offset?: number;
  beforeId?: number | null;
  afterId?: number | null;
  order?: 'asc' | 'desc';
  senderId?: number | null;
  dateFrom?: string | null;
  dateTo?: string | null;
}

export async function queryChatMessagesFromDb(opts: DbMessagesQueryOptions): Promise<MessageRecord[] | null> {
  if (!isDbPersistenceActive()) return null;
  if (customDbBackendForTests) {
    try {
      const mapped = await runDbRead((ctx) =>
        ctx.queryChatMessages ? ctx.queryChatMessages(opts) : Promise.resolve(null as MessageRecord[] | null)
      );
      if (!mapped) return null;
      for (const m of mapped) {
        mergeMessageIntoMemDb(m);
      }
      return mapped;
    } catch (error) {
      console.error('Mock DB message query failed:', error);
      return null;
    }
  }
  try {
    const conditions = [eq(messages.chatId, opts.chatId), eq(messages.isDeleted, 0)];
    if (opts.beforeId !== undefined && opts.beforeId !== null) {
      conditions.push(lt(messages.id, opts.beforeId));
    }
    if (opts.afterId !== undefined && opts.afterId !== null) {
      conditions.push(gt(messages.id, opts.afterId));
    }
    if (opts.senderId !== undefined && opts.senderId !== null && Number.isFinite(opts.senderId)) {
      conditions.push(eq(messages.senderId, opts.senderId));
    }
    if (opts.dateFrom) {
      const fromDate = new Date(opts.dateFrom);
      if (!Number.isNaN(fromDate.getTime())) {
        conditions.push(gte(messages.createdAt, fromDate));
      }
    }
    if (opts.dateTo) {
      const toDate = new Date(opts.dateTo);
      if (!Number.isNaN(toDate.getTime())) {
        conditions.push(lte(messages.createdAt, toDate));
      }
    }

    const orderExpr = opts.order === 'asc' ? asc(messages.id) : desc(messages.id);
    const limit = Math.min(200, Math.max(1, Number(opts.limit || 50)));
    const offset = Math.max(0, Number(opts.offset || 0));

    const rows = await pgDb
      .select()
      .from(messages)
      .where(and(...conditions))
      .orderBy(orderExpr)
      .limit(limit)
      .offset(offset);

    const mapped = rows.map(mapMessageRow);
    for (const m of mapped) {
      mergeMessageIntoMemDb(m);
    }
    return mapped;
  } catch (error) {
    console.error('Direct SQL message query failed:', error);
    return null;
  }
}

export async function queryAuditLogFromDb(opts: { limit: number; userId?: number }): Promise<AuditLogRecord[] | null> {
  if (!isDbPersistenceActive() || customDbBackendForTests) return null;
  try {
    const limit = Math.min(1000, Math.max(1, Number(opts.limit || 100)));
    const hasUser = opts.userId !== undefined && Number.isFinite(opts.userId);
    const baseQuery = pgDb.select().from(auditLog);
    const rows = hasUser
      ? await baseQuery.where(eq(auditLog.userId, opts.userId!)).orderBy(desc(auditLog.id)).limit(limit)
      : await baseQuery.orderBy(desc(auditLog.id)).limit(limit);

    return rows.map((a) => ({
      id: a.id,
      user_id: a.userId,
      action: a.action,
      details: a.details,
      ip_address: a.ipAddress,
      created_at: toIso(a.createdAt),
    }));
  } catch (error) {
    console.error('Direct SQL audit query failed:', error);
    return null;
  }
}

export function resetUnusedStoreHelpersNote(): void {
  void getChatMembers;
  void removeAllChatMembers;
  void removeChatMember;
}
