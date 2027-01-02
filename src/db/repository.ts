import crypto from 'node:crypto';
import { and, eq, ne, sql } from 'drizzle-orm';
import { db as pgDb } from './index.ts';
import { runDbRead, runDbTransaction } from './repoContext.ts';
import { ensureHydratedFromDb, markDbHydrated } from './repoHydration.ts';
import { mapUserRow, mergeChatIntoMemDb, mergeMessageIntoMemDb, mergeUserIntoMemDb } from './repoMappers.ts';
import {
  DatabasePersistenceError,
  DuplicateUsernameError,
  buildUserUpsertConflictSet,
  getCustomDbBackendForTests,
  isDbPersistenceActive,
  setDbBackendForTests,
  type DbBackend,
  type DbMessagesQueryOptions,
  type DbTxContext,
  type SeqTableName,
  type UserSyncExtra,
} from './repoTypes.ts';
import {
  chats,
  chatMembers,
  files,
  messageEdits,
  messages,
  notifications,
  polls,
  reactions,
  sessions,
  userGroups,
  users,
} from './schema.ts';
import { areAuthoritativePostgresReadsEnabled, authorizeFileDownloadFromDb } from './repoReadQueries.ts';
import {
  addChatMember,
  addGroupMemberRecord,
  addMessage,
  addNotification,
  addPoll,
  db as memDb,
  getChatMember,
  getChatMembers,
  isChatMember,
  markNotificationReadInStore,
  nowIso,
  removeAllChatMembers,
  removeChatMember,
  setMessageDeletedFlag,
  setPollVotesForUser,
  toggleMessageReaction,
  type ChatMemberRecord,
  type ChatRecord,
  type FileRecord,
  type GroupMemberRecord,
  type LinkPreviewRecord,
  type MessageEditRecord,
  type MessageRecord,
  type NotificationRecord,
  type PollRecord,
  type PollVoteRecord,
  type SessionRecord,
  type UserGroupRecord,
  type UserRecord,
} from '../store.ts';

export {
  areAuthoritativePostgresReadsEnabled,
  authorizeFileDownloadFromDb,
  DatabasePersistenceError,
  DuplicateUsernameError,
  buildUserUpsertConflictSet,
  ensureHydratedFromDb,
  isDbPersistenceActive,
  markDbHydrated,
  runDbRead,
  runDbTransaction,
  setDbBackendForTests,
  type DbBackend,
  type DbMessagesQueryOptions,
  type DbTxContext,
  type SeqTableName,
  type UserSyncExtra,
};
export {
  deletePushSubscriptionInDb,
  fetchFileFromDb,
  fetchFilesByIdsFromDb,
  deleteExpiredFilesFromDb,
  getFileStorageUsageFromDb,
  getChatFileStorageUsageWithAccessFromDb,
  getFileStorageGcStatsFromDb,
  listFilesFromDb,
  listChatFilesWithAccessFromDb,
  hasActiveUserAvatarFileFromDb,
  getWikiTaskFromDb,
  isChatAdminFromDb,
  isChatMemberFromDb,
  isChatMemberOrAdminFromDb,
  isSystemAdminFromDb,
  findChatByInviteTokenFromDb,
  listChatIdsReferencingFileFromDb,
  listChatMemberIdsFromDb,
  listUserChatIdsFromDb,
  listChatIdsWithAvatarFileFromDb,
  loadPushSubscriptionsFromDb,
  queryAuditLogFromDb,
  queryChatMessagesFromDb,
  savePushSubscriptionInDb,
  searchChatMessagesInDb,
  searchGlobalMessagesInDb,
  searchMessagesRussianFts,
} from './repoReadQueries.ts';
export {
  deleteChatInDb,
  deleteChatMemberInDb,
  deleteFileInDb,
  deleteGroupMemberInDb,
  deleteSessionInDb,
  deleteUserSessionsInDb,
  deleteWebhookInDb,
  syncAuditLog,
  syncChat,
  syncChatMember,
  syncFile,
  syncGroupMember,
  syncMessage,
  syncMessageEdit,
  syncNotification,
  syncPoll,
  syncPollVotes,
  syncReaction,
  syncSession,
  syncUser,
  syncUserGroup,
  syncWebhook,
  syncWebhookDelivery,
} from './repoSync.ts';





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

  if (isDbPersistenceActive() && !getCustomDbBackendForTests()) {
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

export async function updateChatMemberRoleAsync(
  chatId: number,
  userId: number,
  role: 'admin' | 'member'
): Promise<boolean | null> {
  if (!isDbPersistenceActive()) return null;
  if (areAuthoritativePostgresReadsEnabled()) {
    try {
      const updated = await pgDb.update(chatMembers)
        .set({ role })
        .where(and(
          eq(chatMembers.chatId, chatId),
          eq(chatMembers.userId, userId),
          ne(chatMembers.role, 'owner')
        ))
        .returning({ userId: chatMembers.userId });
      if (updated.length === 0) return false;
      const cachedMember = getChatMember(chatId, userId);
      if (cachedMember) cachedMember.role = role;
      return true;
    } catch (error) {
      throw new DatabasePersistenceError('Не удалось обновить роль участника чата', 503, { cause: error });
    }
  }
  const member = getChatMember(chatId, userId);
  if (!member || member.role === 'owner') return false;
  await persistChatMemberAsync({ ...member, role });
  member.role = role;
  return true;
}

export async function updateChatMemberRoleWithAccessTx(
  chatId: number,
  actorUserId: number,
  targetUserId: number,
  role: 'admin' | 'member'
): Promise<boolean> {
  if (!isDbPersistenceActive()) {
    const actor = getChatMember(chatId, actorUserId);
    const target = getChatMember(chatId, targetUserId);
    const systemAdmin = memDb.users.get(actorUserId)?.role === 'admin';
    if (!target || target.role === 'owner') return false;
    if (!systemAdmin && actor?.role !== 'owner' && actor?.role !== 'admin') {
      throw new DatabasePersistenceError('Требуются права администратора чата', 403);
    }
    target.role = role;
    return true;
  }

  const updated = await runDbTransaction(async (tx) => {
    if (!tx.getChatPostAccessForShare) {
      throw new DatabasePersistenceError('Не удалось проверить актуальные права администратора чата', 503);
    }
    const access = await tx.getChatPostAccessForShare(chatId, actorUserId);
    if (!access || !access.isActiveUser) {
      throw new DatabasePersistenceError('Доступ запрещен', 403);
    }
    const members = await (tx.listChatMembersForShare
      ? tx.listChatMembersForShare(chatId)
      : tx.listChatMembers(chatId));
    const actor = members.find((member) => member.user_id === actorUserId);
    const target = members.find((member) => member.user_id === targetUserId);
    if (!target || target.role === 'owner') return false;
    if (!access.isSystemAdmin && actor?.role !== 'owner' && actor?.role !== 'admin') {
      throw new DatabasePersistenceError('Требуются права администратора чата', 403);
    }
    await tx.upsertChatMember({ ...target, role });
    return true;
  });

  if (updated) {
    const cachedMember = getChatMember(chatId, targetUserId);
    if (cachedMember) cachedMember.role = role;
  }
  return updated;
}

export async function deleteChatMemberWithAccessTx(
  chatId: number,
  actorUserId: number,
  targetUserId: number
): Promise<boolean> {
  if (!isDbPersistenceActive()) {
    const actor = getChatMember(chatId, actorUserId);
    const target = getChatMember(chatId, targetUserId);
    if (!target) return false;
    if (target.role === 'owner') throw new DatabasePersistenceError('Владелец не может быть удален из чата', 400);
    const systemAdmin = memDb.users.get(actorUserId)?.role === 'admin';
    if (actorUserId !== targetUserId && !systemAdmin && actor?.role !== 'owner' && actor?.role !== 'admin') {
      throw new DatabasePersistenceError('Требуются права администратора чата', 403);
    }
    removeChatMember(chatId, targetUserId);
    return true;
  }

  const removed = await runDbTransaction(async (tx) => {
    const access = await tx.getChatPostAccessForShare?.(chatId, actorUserId);
    if (!access || !access.isActiveUser) {
      throw new DatabasePersistenceError('Доступ запрещен', 403);
    }
    const members = await (tx.listChatMembersForShare
      ? tx.listChatMembersForShare(chatId)
      : tx.listChatMembers(chatId));
    const actor = members.find((member) => member.user_id === actorUserId);
    const target = members.find((member) => member.user_id === targetUserId);
    if (!target) return false;
    if (target.role === 'owner') {
      throw new DatabasePersistenceError('Владелец не может быть удален из чата', 400);
    }
    if (actorUserId !== targetUserId
      && !access.isSystemAdmin
      && actor?.role !== 'owner'
      && actor?.role !== 'admin') {
      throw new DatabasePersistenceError('Требуются права администратора чата', 403);
    }
    if (actorUserId === targetUserId && !actor) {
      throw new DatabasePersistenceError('Доступ запрещен', 403);
    }
    await tx.deleteChatMember(chatId, targetUserId);
    return true;
  });
  if (removed) removeChatMember(chatId, targetUserId);
  return removed;
}

export async function addChatMemberWithNotificationTx(opts: {
  member: ChatMemberRecord;
  actorUserId?: number;
  notifDraft?: { userId: number; type: string; chatId: number; text: string; now: string };
}): Promise<NotificationRecord | null> {
  if (!isDbPersistenceActive()) {
    if (opts.actorUserId !== undefined) {
      const actor = getChatMember(opts.member.chat_id, opts.actorUserId);
      const isSystemAdmin = memDb.users.get(opts.actorUserId)?.role === 'admin';
      if (!isSystemAdmin && actor?.role !== 'owner' && actor?.role !== 'admin') {
        throw new DatabasePersistenceError('Требуются права администратора чата', 403);
      }
      const targetUser = memDb.users.get(opts.member.user_id);
      if (!targetUser || !targetUser.is_active) {
        throw new DatabasePersistenceError('Пользователь не найден', 404);
      }
      if (isChatMember(opts.member.chat_id, opts.member.user_id)) return null;
    }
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

  const committed = await runDbTransaction(async (tx) => {
    if (opts.actorUserId !== undefined) {
      if (!tx.getChatPostAccessForShare) {
        throw new DatabasePersistenceError('Не удалось проверить актуальные права администратора чата', 503);
      }
      const access = await tx.getChatPostAccessForShare(opts.member.chat_id, opts.actorUserId);
      if (!access || !access.isActiveUser) {
        throw new DatabasePersistenceError('Доступ запрещен', 403);
      }
      const members = await (tx.listChatMembersForShare
        ? tx.listChatMembersForShare(opts.member.chat_id)
        : tx.listChatMembers(opts.member.chat_id));
      const actor = members.find((member) => member.user_id === opts.actorUserId);
      if (!access.isSystemAdmin && actor?.role !== 'owner' && actor?.role !== 'admin') {
        throw new DatabasePersistenceError('Требуются права администратора чата', 403);
      }
      const targetUser = await tx.findUserById(opts.member.user_id);
      if (!targetUser || !targetUser.is_active) {
        throw new DatabasePersistenceError('Пользователь не найден', 404);
      }
      if (members.some((member) => member.user_id === opts.member.user_id)) return null;
    }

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

  // Only update the local replica after the transaction commits. A null result
  // can mean the target was already a member; do not fabricate a new cache row.
  const currentMembers = await runDbRead((tx) => tx.listChatMembers(opts.member.chat_id));
  const committedMember = currentMembers.find((member) => member.user_id === opts.member.user_id);
  if (committedMember) addChatMember(committedMember);
  if (committed) {
    addNotification(committed);
    if (committed.id > memDb.seq.notification) memDb.seq.notification = committed.id;
  }
  return committed;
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
  requireCurrentPostAccess?: boolean;
  scheduledMessageClaim?: { id: number; token: string };
}

export async function createMessageTx(input: CreateMessageTxInput): Promise<{
  message: MessageRecord;
  poll: PollRecord | null;
  notifications: NotificationRecord[];
  currentMemberIds: number[] | null;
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

    return { message: msg, poll: pollRec, notifications: createdNotifs, currentMemberIds: null };
  }

  const committed = await runDbTransaction(async (tx) => {
    if (input.requireCurrentPostAccess) {
      const access = await tx.getChatPostAccessForShare?.(input.chatId, input.userId);
      const allowed = Boolean(
        access &&
          access.isActiveUser &&
          access.chatKind &&
          (access.isSystemAdmin ||
            (access.isChatMember &&
              (access.chatKind !== 'channel' || access.memberRole === 'owner' || access.memberRole === 'admin')))
      );
      if (!allowed) {
        throw new DatabasePersistenceError('Нет актуальных прав на отправку сообщения в этот чат', 403);
      }
    }

    // Lock the authoritative membership rows until commit. A concurrent revocation
    // either commits before this read (and is excluded) or waits until this message
    // and its notifications have committed.
    const currentMembers = input.requireCurrentPostAccess
      ? await (tx.listChatMembersForShare
        ? tx.listChatMembersForShare(input.chatId)
        : tx.listChatMembers(input.chatId))
      : null;
    const currentMemberIds = currentMembers
      ? Array.from(new Set(currentMembers.map((member) => member.user_id)))
      : null;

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
    if (input.scheduledMessageClaim) {
      const finalized = await tx.markScheduledMessageSent?.({
        id: input.scheduledMessageClaim.id,
        claimToken: input.scheduledMessageClaim.token,
        chatId: input.chatId,
        senderId: input.userId,
        messageId,
        now: input.now,
      });
      if (!finalized) {
        throw new DatabasePersistenceError('Отложенное сообщение уже передано другому обработчику', 409);
      }
    }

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
      if (currentMemberIds && !currentMemberIds.includes(draft.user_id)) continue;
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

    return { msg, pollRec, updatedChat, createdNotifs, currentMemberIds };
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
    currentMemberIds: committed.currentMemberIds,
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

export async function persistFileWithQuotaAsync(
  file: FileRecord,
  actorUserId: number,
  storageKey: string | null,
  userQuotaBytes: number,
  chatQuotaBytes: number
): Promise<'inserted' | 'user_quota' | 'chat_quota'> {
  if (!isDbPersistenceActive()) return 'inserted';
  return runDbTransaction(async (tx) => {
    if (tx.insertFileWithinQuota) {
      return tx.insertFileWithinQuota(file, actorUserId, storageKey, userQuotaBytes, chatQuotaBytes, new Date());
    }
    // Older custom test backends retain their historical in-memory precheck path.
    await tx.upsertFile(file, storageKey);
    return 'inserted';
  });
}

export async function persistFileRotationAsync(
  file: FileRecord,
  expected: { storageKey: string | null; keyId: string; ivB64: string; authTagB64: string; checksum: string },
  storageKey: string | null
): Promise<boolean> {
  if (!isDbPersistenceActive()) return true;
  return runDbTransaction(async (tx) => {
    if (tx.updateFileIfUnchanged) {
      return tx.updateFileIfUnchanged(file, expected, storageKey);
    }
    // Custom test backends predating compare-and-swap retain compatibility.
    await tx.upsertFile(file, storageKey);
    return true;
  });
}

export async function enqueueFileStorageGcAsync(storageKey: string | null): Promise<void> {
  if (!storageKey || !isDbPersistenceActive() || getCustomDbBackendForTests()) return;
  const notBefore = new Date(Date.now() + 10 * 60 * 1000);
  await pgDb.transaction(async (tx) => {
    await tx.execute(sql`
      INSERT INTO public.file_storage_gc (storage_key, not_before, next_attempt_at)
      VALUES (${storageKey}, ${notBefore}, now())
      ON CONFLICT (storage_key) DO UPDATE
      SET not_before = GREATEST(file_storage_gc.not_before, EXCLUDED.not_before),
          next_attempt_at = LEAST(file_storage_gc.next_attempt_at, EXCLUDED.next_attempt_at)
    `);
  });
}

export async function processFileStorageGcBatchAsync(
  deleteObject: (storageKey: string) => Promise<void>,
  maxItems = 20
): Promise<{ deleted: number; active: number; retried: number }> {
  if (!isDbPersistenceActive() || getCustomDbBackendForTests()) {
    return { deleted: 0, active: 0, retried: 0 };
  }
  const totals = { deleted: 0, active: 0, retried: 0 };
  const limit = Math.max(1, Math.min(100, Math.trunc(maxItems) || 20));
  for (let i = 0; i < limit; i += 1) {
    const result = await runDbTransaction(async (tx) => {
      if (!tx.processNextFileStorageGc) return 'empty' as const;
      return tx.processNextFileStorageGc(deleteObject, new Date());
    });
    if (result === 'empty') break;
    if (result === 'deleted') totals.deleted += 1;
    else if (result === 'active') totals.active += 1;
    else totals.retried += 1;
  }
  return totals;
}

export async function deleteFileIfUnreferencedFromDb(
  fileId: number
): Promise<{ storageKey: string | null; checksum: string } | null | undefined> {
  if (!areAuthoritativePostgresReadsEnabled()) return undefined;
  return runDbTransaction(async (tx) => {
    if (!tx.deleteFileIfUnreferencedReturning) {
      throw new DatabasePersistenceError('Безопасное удаление файла не поддерживается текущим backend', 503);
    }
    return tx.deleteFileIfUnreferencedReturning(fileId);
  });
}

export async function deleteFileWithAccessAsync(
  fileId: number,
  actorUserId: number
): Promise<{ storageKey: string | null; checksum: string } | null | undefined> {
  if (!areAuthoritativePostgresReadsEnabled()) return undefined;
  return runDbTransaction(async (tx) => {
    if (!tx.deleteFileWithAccessReturning) {
      throw new DatabasePersistenceError('Безопасное удаление файла не поддерживается текущим backend', 503);
    }
    return tx.deleteFileWithAccessReturning(fileId, actorUserId);
  });
}

export async function deleteFileAsync(fileId: number): Promise<{ storageKey: string | null; checksum: string } | null> {
  if (!isDbPersistenceActive()) return null;
  return runDbTransaction(async (tx) => {
    if (tx.deleteFileReturning) return tx.deleteFileReturning(fileId);
    // Older custom test backends retain the original delete contract.
    await tx.deleteFile(fileId);
    return null;
  });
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
    const authoritativeMemberIds = new Set(loaded.members.map((member) => member.user_id));
    for (const cachedMember of getChatMembers(chatId)) {
      if (!authoritativeMemberIds.has(cachedMember.user_id)) {
        removeChatMember(chatId, cachedMember.user_id);
      }
    }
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



export function resetUnusedStoreHelpersNote(): void {
  void getChatMembers;
  void removeAllChatMembers;
  void removeChatMember;
}
