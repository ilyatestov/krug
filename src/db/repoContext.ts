import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { db as pgDb } from './index.ts';
import { mapChatMemberRow, mapChatRow, mapMessageRow, mapUserRow } from './repoMappers.ts';
import {
  DatabasePersistenceError,
  DuplicateUsernameError,
  buildUserUpsertConflictSet,
  getCustomDbBackendForTests,
  isDbPersistenceActive,
  type DbBackend,
  type DbTxContext,
  type DrizzleExecutor,
  type SeqTableName,
  type UserSyncExtra,
} from './repoTypes.ts';
import {
  chatMembers,
  chats,
  files,
  groupMembers,
  messageEdits,
  messages,
  notifications,
  polls,
  pollVotes,
  reactions,
  sessions,
  userGroups,
  users,
  webhooks,
} from './schema.ts';
import type {
  ChatMemberRecord,
  ChatRecord,
  FileRecord,
  GroupMemberRecord,
  MessageEditRecord,
  MessageRecord,
  NotificationRecord,
  PollRecord,
  PollVoteRecord,
  SessionRecord,
  UserGroupRecord,
  UserRecord,
  WebhookRecord,
} from '../store.ts';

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

function extractAvatarFileId(avatarPath: string | null | undefined): number | null {
  const match = /^\/files\/(\d+)(?:\?.*)?$/.exec(String(avatarPath || '').trim());
  const fileId = Number(match?.[1]);
  return Number.isInteger(fileId) && fileId > 0 ? fileId : null;
}

async function lockNewAvatarReference(
  exec: DrizzleExecutor,
  currentPath: string | null | undefined,
  nextPath: string | null | undefined
): Promise<void> {
  if ((currentPath || null) === (nextPath || null)) return;
  const currentFileId = extractAvatarFileId(currentPath);
  const nextFileId = extractAvatarFileId(nextPath);
  const lockIds = Array.from(new Set([currentFileId, nextFileId]
    .filter((id): id is number => id !== null))).sort((a, b) => a - b);

  // Serialize both sides of an avatar-reference change. Locking only the new
  // path left removals/moves invisible to a concurrent transactional reader.
  // Stable ordering prevents deadlocks when one update moves between two files.
  for (const fileId of lockIds) {
    await exec.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`krug:avatar-file:${fileId}`}))`);
  }

  if (nextFileId === null) return;
  // Validate and retain the new file while the avatar path is being written.
  const result = await exec.execute(sql`SELECT id FROM public.files WHERE id = ${nextFileId} FOR KEY SHARE`);
  if (!result.rows?.length) {
    throw new DatabasePersistenceError('Файл аватара не найден', 409);
  }
}

function serializePinnedIds(chat: ChatRecord): string | null {
  const pinnedIds = Array.isArray(chat.pinned_message_ids)
    ? chat.pinned_message_ids
    : (chat.pinned_message_id ? [chat.pinned_message_id] : []);
  return pinnedIds.length > 0 ? JSON.stringify(pinnedIds) : null;
}

export function createDrizzleTxContext(exec: DrizzleExecutor): DbTxContext {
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
      const currentAvatar = await exec.execute(sql`SELECT avatar_path FROM public.users WHERE id = ${user.id} FOR UPDATE`);
      const currentAvatarPath = (currentAvatar.rows?.[0] as { avatar_path?: string | null } | undefined)?.avatar_path ?? null;
      await lockNewAvatarReference(exec, currentAvatarPath, user.avatar_path);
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
    async listChatMembersForShare(chatId: number): Promise<ChatMemberRecord[]> {
      const rows = await exec.select().from(chatMembers)
        .where(eq(chatMembers.chatId, chatId))
        .orderBy(asc(chatMembers.id))
        .for('share');
      return rows.map(mapChatMemberRow);
    },
    async getChatPostAccessForShare(chatId: number, userId: number) {
      const userChatResult = await exec.execute(sql`
        SELECT u.is_active, u.role AS user_role, c.kind AS chat_kind
        FROM public.users u
        INNER JOIN public.chats c ON c.id = ${chatId}
        WHERE u.id = ${userId}
        FOR SHARE OF u, c
      `);
      const userChat = userChatResult.rows?.[0] as
        | { is_active: number | boolean; user_role: string; chat_kind: string }
        | undefined;
      if (!userChat) return null;

      const memberResult = await exec.execute(sql`
        SELECT role
        FROM public.chat_members
        WHERE chat_id = ${chatId} AND user_id = ${userId}
        FOR SHARE
      `);
      const member = memberResult.rows?.[0] as { role: string } | undefined;
      return {
        isActiveUser: Number(userChat.is_active) === 1,
        isSystemAdmin: userChat.user_role === 'admin',
        isChatMember: Boolean(member),
        chatKind: userChat.chat_kind,
        memberRole: member?.role ?? null,
      };
    },
    async getFileUploadAccessForShare(chatId: number, userId: number) {
      const userChatResult = await exec.execute(sql`
        SELECT u.is_active, u.role AS user_role
        FROM public.users u
        INNER JOIN public.chats c ON c.id = ${chatId}
        WHERE u.id = ${userId}
        FOR SHARE OF u, c
      `);
      const userChat = userChatResult.rows?.[0] as
        | { is_active: number | boolean; user_role: string }
        | undefined;
      if (!userChat) return null;

      const memberResult = await exec.execute(sql`
        SELECT role
        FROM public.chat_members
        WHERE chat_id = ${chatId} AND user_id = ${userId}
        /* file-upload-acl-lock */
        FOR SHARE
      `);
      return {
        isActiveUser: Number(userChat.is_active) === 1,
        isSystemAdmin: userChat.user_role === 'admin',
        isChatMember: (memberResult.rows?.length ?? 0) > 0,
      };
    },
    async markScheduledMessageSent(input) {
      const result = await exec.execute(sql`
        UPDATE public.scheduled_messages
        SET status = 'sent', sent_message_id = ${input.messageId}, error = NULL,
            claim_token = NULL, lease_until = NULL, updated_at = ${new Date(input.now)}
        WHERE id = ${input.id} AND chat_id = ${input.chatId} AND sender_id = ${input.senderId}
          AND status = 'processing' AND claim_token = ${input.claimToken}
        RETURNING id
      `);
      return (result.rows?.length ?? 0) === 1;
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
      const currentAvatar = await exec.execute(sql`SELECT avatar_path FROM public.chats WHERE id = ${chat.id} FOR UPDATE`);
      const currentAvatarPath = (currentAvatar.rows?.[0] as { avatar_path?: string | null } | undefined)?.avatar_path ?? null;
      await lockNewAvatarReference(exec, currentAvatarPath, chat.avatar_path);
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
    async insertFileWithinQuota(
      file: FileRecord,
      actorUserId: number,
      storageKey: string | null,
      userQuotaBytes: number,
      chatQuotaBytes: number,
      now: Date
    ): Promise<'inserted' | 'user_quota' | 'chat_quota'> {
      if (actorUserId !== file.uploader_id) {
        throw new DatabasePersistenceError('Загрузчик файла не совпадает с текущим пользователем', 403);
      }

      // Authorize while holding the same live ACL locks used by chat writes.
      // Lock order: actor user -> chat -> membership -> quota advisory locks.
      if (file.chat_id !== null) {
        if (!this.getFileUploadAccessForShare) {
          throw new DatabasePersistenceError('Не удалось проверить актуальные права загрузки', 503);
        }
        const access = await this.getFileUploadAccessForShare(file.chat_id, actorUserId);
        if (!access || !access.isActiveUser || (!access.isSystemAdmin && !access.isChatMember)) {
          throw new DatabasePersistenceError('Доступ к чату отозван', 403);
        }
      } else {
        const actor = await exec.execute(sql`SELECT is_active FROM public.users WHERE id = ${actorUserId} FOR SHARE`);
        const row = actor.rows?.[0] as { is_active?: number | boolean } | undefined;
        if (!row || Number(row.is_active) !== 1) {
          throw new DatabasePersistenceError('Пользователь неактивен или не найден', 403);
        }
      }

      // Serialize quota decisions across replicas without a drift-prone counter.
      await exec.execute(sql`SELECT pg_advisory_xact_lock(hashtext('krug:file:user'), ${file.uploader_id})`);
      if (file.chat_id !== null) {
        await exec.execute(sql`SELECT pg_advisory_xact_lock(hashtext('krug:file:chat'), ${file.chat_id})`);
      }

      if (userQuotaBytes > 0) {
        const usage = await exec.execute(sql`
          SELECT COALESCE(SUM(size), 0)::bigint AS total
          FROM public.files
          WHERE uploader_id = ${file.uploader_id}
            AND (expires_at IS NULL OR expires_at > ${now})
        `);
        const total = Number((usage.rows?.[0] as { total?: number | string } | undefined)?.total ?? 0);
        if (total + file.size > userQuotaBytes) return 'user_quota';
      }

      if (file.chat_id !== null && chatQuotaBytes > 0) {
        const usage = await exec.execute(sql`
          SELECT COALESCE(SUM(size), 0)::bigint AS total
          FROM public.files
          WHERE chat_id = ${file.chat_id}
            AND (expires_at IS NULL OR expires_at > ${now})
        `);
        const total = Number((usage.rows?.[0] as { total?: number | string } | undefined)?.total ?? 0);
        if (total + file.size > chatQuotaBytes) return 'chat_quota';
      }

      const inserted = await exec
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
          storageKey: storageKey ?? file.storage_key ?? null,
          dataB64: (storageKey ?? file.storage_key) ? null : file.data.toString('base64'),
          createdAt: new Date(file.created_at),
          expiresAt: file.expires_at ? new Date(file.expires_at) : null,
        })
        .onConflictDoNothing()
        .returning({ id: files.id });
      if (inserted.length !== 1) throw new Error('Не удалось создать запись файла');
      return 'inserted';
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
          storageKey: storageKey ?? file.storage_key ?? null,
          dataB64: (storageKey ?? file.storage_key) ? null : file.data.toString('base64'),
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
            storageKey: storageKey ?? file.storage_key ?? null,
            dataB64: (storageKey ?? file.storage_key) ? null : file.data.toString('base64'),
          },
        });
    },
    async updateFileIfUnchanged(
      file: FileRecord,
      expected: { storageKey: string | null; keyId: string; ivB64: string; authTagB64: string; checksum: string },
      storageKey: string | null
    ): Promise<boolean> {
      const storageKeyCondition = expected.storageKey === null
        ? isNull(files.storageKey)
        : eq(files.storageKey, expected.storageKey);
      const previousStorageKey = expected.storageKey || `file_${file.id}_${expected.checksum.slice(0, 12)}.enc`;
      // Rotation and garbage collection serialize on the immutable object key.
      await exec.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${previousStorageKey}))`);
      const result = await exec
        .update(files)
        .set({
          storedSize: file.stored_size,
          keyId: file.key_id || 'v1',
          ivB64: file.iv.toString('base64'),
          authTagB64: file.auth_tag.toString('base64'),
          storageKey: storageKey ?? file.storage_key ?? null,
          dataB64: (storageKey ?? file.storage_key) ? null : file.data.toString('base64'),
        })
        .where(and(
          eq(files.id, file.id),
          storageKeyCondition,
          eq(files.keyId, expected.keyId),
          eq(files.ivB64, expected.ivB64),
          eq(files.authTagB64, expected.authTagB64),
          eq(files.checksum, expected.checksum)
        ))
        .returning({ id: files.id });
      if (result.length !== 1) return false;
      await exec.execute(sql`
        INSERT INTO public.file_storage_gc (storage_key, not_before, next_attempt_at)
        VALUES (${previousStorageKey}, ${new Date(Date.now() + 10 * 60 * 1000)}, now())
        ON CONFLICT (storage_key) DO UPDATE
        SET not_before = GREATEST(file_storage_gc.not_before, EXCLUDED.not_before),
            next_attempt_at = LEAST(file_storage_gc.next_attempt_at, EXCLUDED.next_attempt_at)
      `);
      return true;
    },
    async processNextFileStorageGc(
      deleteObject: (storageKey: string) => Promise<void>,
      now: Date
    ): Promise<'deleted' | 'active' | 'empty' | 'retry'> {
      // Read a candidate without locking its queue row, then acquire the
      // per-object lock before FOR UPDATE. Rotation uses the same lock before
      // touching the file row/queue, keeping lock order consistent.
      const candidate = await exec.execute(sql`
        SELECT storage_key
        FROM public.file_storage_gc
        WHERE not_before <= ${now} AND next_attempt_at <= ${now}
        ORDER BY next_attempt_at, created_at
        LIMIT 1
      `);
      const storageKey = (candidate as unknown as { rows?: Array<{ storage_key: string }> }).rows?.[0]?.storage_key;
      if (!storageKey) return 'empty';
      await exec.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${storageKey}))`);
      const claimed = await exec.execute(sql`
        SELECT storage_key
        FROM public.file_storage_gc
        WHERE storage_key = ${storageKey}
          AND not_before <= ${now}
          AND next_attempt_at <= ${now}
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      `);
      const lockedKey = (claimed as unknown as { rows?: Array<{ storage_key: string }> }).rows?.[0]?.storage_key;
      if (!lockedKey) return 'empty';
      // Hold the same key lock through the object-store operation. A rotation
      // cannot make this key active between the reference check and deletion.
      const active = await exec.execute(sql`
        SELECT 1
        FROM public.files
        WHERE COALESCE(storage_key, 'file_' || id::text || '_' || left(checksum, 12) || '.enc') = ${storageKey}
        LIMIT 1
      `);
      const activeRows = (active as { rows?: unknown[] }).rows ?? [];
      if (activeRows.length > 0) {
        await exec.execute(sql`DELETE FROM public.file_storage_gc WHERE storage_key = ${storageKey}`);
        return 'active';
      }
      try {
        await deleteObject(storageKey);
        await exec.execute(sql`DELETE FROM public.file_storage_gc WHERE storage_key = ${storageKey}`);
        return 'deleted';
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await exec.execute(sql`
          UPDATE public.file_storage_gc
          SET attempts = attempts + 1,
              last_error = ${message.slice(0, 1000)},
              next_attempt_at = now() + (interval '1 minute' * LEAST(60, power(2, LEAST(attempts, 6)))),
              updated_at = now()
          WHERE storage_key = ${storageKey}
        `);
        return 'retry';
      }
    },
    async deleteFileIfUnreferencedReturning(fileId: number): Promise<{ storageKey: string | null; checksum: string } | null> {
      if (!Number.isInteger(fileId) || fileId <= 0) return null;
      await exec.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`krug:avatar-file:${fileId}`}))`);
      const locked = await exec.execute(sql`SELECT id FROM public.files WHERE id = ${fileId} FOR UPDATE`);
      if (!locked.rows?.length) return null;

      const references = await exec.execute(sql`
        SELECT
          EXISTS (
            SELECT 1 FROM public.users
            WHERE avatar_path = ${`/files/${fileId}`}
               OR avatar_path LIKE ${`/files/${fileId}?%`}
          )
          OR EXISTS (
            SELECT 1 FROM public.chats
            WHERE avatar_path = ${`/files/${fileId}`}
               OR avatar_path LIKE ${`/files/${fileId}?%`}
          )
          OR EXISTS (
            SELECT 1 FROM public.messages
            WHERE file_id = ${fileId}
          ) AS is_referenced
      `);
      const isReferenced = Boolean((references.rows?.[0] as { is_referenced?: boolean } | undefined)?.is_referenced);
      if (isReferenced) return null;

      const rows = await exec.delete(files).where(eq(files.id, fileId)).returning({
        storageKey: files.storageKey,
        checksum: files.checksum,
      });
      const row = rows[0];
      if (!row) return null;
      const storageKey = row.storageKey || `file_${fileId}_${row.checksum.slice(0, 12)}.enc`;
      await exec.execute(sql`
        INSERT INTO public.file_storage_gc (storage_key, not_before, next_attempt_at)
        VALUES (${storageKey}, ${new Date(Date.now() + 10 * 60 * 1000)}, now())
        ON CONFLICT (storage_key) DO UPDATE
        SET not_before = GREATEST(file_storage_gc.not_before, EXCLUDED.not_before),
            next_attempt_at = LEAST(file_storage_gc.next_attempt_at, EXCLUDED.next_attempt_at)
      `);
      return { storageKey: row.storageKey ?? null, checksum: row.checksum };
    },
    async deleteFileWithAccessReturning(fileId: number, actorUserId: number): Promise<{ storageKey: string | null; checksum: string } | null> {
      if (!Number.isInteger(fileId) || fileId <= 0 || !Number.isInteger(actorUserId) || actorUserId <= 0) {
        throw new DatabasePersistenceError('Некорректный запрос на удаление файла', 400);
      }

      // Keep the same user-row -> avatar-advisory -> file-row lock order as
      // upsertUser/lockNewAvatarReference. Taking the user lock after the
      // advisory lock could deadlock against a concurrent user-avatar update.
      const actorResult = await exec.execute(sql`
        SELECT role, is_active
        FROM public.users
        WHERE id = ${actorUserId}
        FOR SHARE
      `);
      const actor = actorResult.rows?.[0] as { role: string; is_active: number | boolean } | undefined;
      if (!actor || Number(actor.is_active) !== 1) {
        throw new DatabasePersistenceError('Доступ запрещен', 403);
      }
      const isAdmin = actor.role === 'admin';

      // Message attachments are serialized by the files.id foreign-key key-share lock.
      // User/chat avatar writers share this advisory key after locking their owner row.
      await exec.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`krug:avatar-file:${fileId}`}))`);
      const fileResult = await exec.execute(sql`
        SELECT id, uploader_id, chat_id, storage_key, checksum
        FROM public.files
        WHERE id = ${fileId}
        FOR UPDATE
      `);
      const file = fileResult.rows?.[0] as
        | { id: number; uploader_id: number; chat_id: number | null; storage_key: string | null; checksum: string }
        | undefined;
      if (!file) throw new DatabasePersistenceError('Файл не найден', 404);
      if (!isAdmin && Number(file.uploader_id) !== actorUserId) {
        throw new DatabasePersistenceError('Доступ запрещен', 403);
      }

      const avatarResult = await exec.execute(sql`
        SELECT id
        FROM public.chats
        WHERE avatar_path = ${`/files/${fileId}`}
           OR avatar_path LIKE ${`/files/${fileId}?%`}
        ORDER BY id
      `);
      const chatAvatarIds = (avatarResult.rows ?? []).map((row) =>
        Number((row as { id: number | string }).id)
      );
      if (!isAdmin && chatAvatarIds.length > 0) {
        throw new DatabasePersistenceError('Удаление аватара чата доступно через настройки чата', 403);
      }

      const referencesResult = await exec.execute(sql`
        SELECT chat_id
        FROM public.files
        WHERE id = ${fileId} AND chat_id IS NOT NULL
        UNION
        SELECT chat_id
        FROM public.messages
        WHERE file_id = ${fileId} AND is_deleted = 0
        UNION
        SELECT id AS chat_id
        FROM public.chats
        WHERE avatar_path = ${`/files/${fileId}`}
           OR avatar_path LIKE ${`/files/${fileId}?%`}
      `);
      const associatedChatIds = Array.from(new Set(
        (referencesResult.rows ?? []).map((row) =>
          Number((row as { chat_id: number | string }).chat_id)
        ).filter((id) => Number.isInteger(id) && id > 0)
      )).sort((a, b) => a - b);

      if (!isAdmin && associatedChatIds.length > 0) {
        // FOR SHARE makes membership revocation wait until this delete commits.
        // Sorting gives concurrent multi-chat operations a stable lock order.
        const membershipResult = await exec.execute(sql`
          SELECT chat_id
          FROM public.chat_members
          WHERE chat_id IN (${sql.join(associatedChatIds.map((chatId) => sql`${chatId}`), sql`, `)})
            AND user_id = ${actorUserId}
          ORDER BY chat_id
          FOR SHARE
        `);
        const allowedChatIds = new Set((membershipResult.rows ?? []).map((row) =>
          Number((row as { chat_id: number | string }).chat_id)
        ));
        if (associatedChatIds.some((chatId) => !allowedChatIds.has(chatId))) {
          throw new DatabasePersistenceError('Доступ запрещен', 403);
        }
      }

      const rows = await exec.delete(files).where(eq(files.id, fileId)).returning({
        storageKey: files.storageKey,
        checksum: files.checksum,
      });
      const row = rows[0];
      if (!row) throw new DatabasePersistenceError('Файл не найден', 404);
      const storageKey = row.storageKey || `file_${fileId}_${row.checksum.slice(0, 12)}.enc`;
      await exec.execute(sql`
        INSERT INTO public.file_storage_gc (storage_key, not_before, next_attempt_at)
        VALUES (${storageKey}, ${new Date(Date.now() + 10 * 60 * 1000)}, now())
        ON CONFLICT (storage_key) DO UPDATE
        SET not_before = GREATEST(file_storage_gc.not_before, EXCLUDED.not_before),
            next_attempt_at = LEAST(file_storage_gc.next_attempt_at, EXCLUDED.next_attempt_at)
      `);
      return { storageKey: row.storageKey ?? null, checksum: row.checksum };
    },
    async deleteFileReturning(fileId: number): Promise<{ storageKey: string | null; checksum: string } | null> {
      const rows = await exec.delete(files).where(eq(files.id, fileId)).returning({
        storageKey: files.storageKey,
        checksum: files.checksum,
      });
      const row = rows[0];
      if (!row) return null;
      const storageKey = row.storageKey || `file_${fileId}_${row.checksum.slice(0, 12)}.enc`;
      // Keep object cleanup durable in the same transaction as metadata deletion.
      await exec.execute(sql`
        INSERT INTO public.file_storage_gc (storage_key, not_before, next_attempt_at)
        VALUES (${storageKey}, ${new Date(Date.now() + 10 * 60 * 1000)}, now())
        ON CONFLICT (storage_key) DO UPDATE
        SET not_before = GREATEST(file_storage_gc.not_before, EXCLUDED.not_before),
            next_attempt_at = LEAST(file_storage_gc.next_attempt_at, EXCLUDED.next_attempt_at)
      `);
      return { storageKey: row.storageKey ?? null, checksum: row.checksum };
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
  return getCustomDbBackendForTests() ?? drizzleDbBackend;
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

export function runWriteBehind(label: string, op: () => Promise<void>): void {
  if (!isDbPersistenceActive() || getCustomDbBackendForTests()) return;
  void op().catch((err) => {
    console.error(`PostgreSQL persistence error (${label}):`, err);
  });
}
