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
  db as memDb,
  rebuildIndexes,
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
  type UserGroupRecord,
  type UserRecord,
  type WebhookDeliveryRecord,
  type WebhookRecord,
} from '../store.ts';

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

export async function ensureHydratedFromDb(): Promise<void> {
  if (!isDbPersistenceActive() || hydrated) return;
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
        const rec: UserRecord = {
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
        memDb.users.set(u.id, rec);
        memDb.usersByUsername.set(u.username, u.id);
        if (u.id > memDb.seq.user) memDb.seq.user = u.id;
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
        const pinnedIds = parsePinnedIdsJson(c.pinnedMessageIds, c.pinnedMessageId);
        memDb.chats.set(c.id, {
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
        });
        if (c.id > memDb.seq.chat) memDb.seq.chat = c.id;
      }

      memDb.chatMembers.length = 0;
      for (const m of memberRows) {
        memDb.chatMembers.push({
          chat_id: m.chatId,
          user_id: m.userId,
          role: m.role,
          muted: m.muted ?? 0,
          is_pinned: m.isPinned ?? 0,
          pinned_at: toIsoOrNull(m.pinnedAt),
          joined_at: toIso(m.joinedAt),
          last_read_at: toIsoOrNull(m.lastReadAt),
        });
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
        memDb.messages.set(m.id, {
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
        });
        if (m.id > memDb.seq.message) memDb.seq.message = m.id;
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
  if (!isDbPersistenceActive()) return;
  void op().catch((err) => {
    console.error(`PostgreSQL persistence error (${label}):`, err);
  });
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

  if (isDbPersistenceActive()) {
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
        sql`SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM users), 0), ${memDb.seq.user}), true)`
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

      const row = rows[0];
      const rec: UserRecord = {
        id: row.id,
        username: row.username,
        password_hash: row.passwordHash,
        salt: row.salt,
        role: row.role,
        display_name: row.displayName,
        avatar_path: row.avatarPath,
        bio: row.bio,
        email: row.email,
        phone: row.phone,
        privacy_show_email: row.privacyShowEmail,
        privacy_show_phone: row.privacyShowPhone,
        privacy_online_visible: row.privacyOnlineVisible,
        theme: row.theme,
        notify_enabled: row.notifyEnabled,
        notify_push: row.notifyPush,
        notify_email: row.notifyEmail,
        two_factor_secret: row.twoFactorSecret,
        two_factor_enabled: row.twoFactorEnabled,
        created_at: toIso(row.createdAt),
        last_login_at: toIsoOrNull(row.lastLoginAt),
        is_active: row.isActive,
      };
      memDb.users.set(rec.id, rec);
      memDb.usersByUsername.set(rec.username, rec.id);
      if (rec.id > memDb.seq.user) memDb.seq.user = rec.id;
      return rec;
    } catch (error) {
      console.error('Database user upsert failed:', error);
      throw new Error('Database query failed. Please try again later.', { cause: error });
    }
  }

  // Fallback in-memory path (used during isolated tests without PostgreSQL)
  const existingId = memDb.usersByUsername.get(candidateUsername);
  if (existingId && memDb.users.get(existingId)) {
    const existing = memDb.users.get(existingId)!;
    existing.email = email;
    if (displayName) existing.display_name = displayName;
    existing.last_login_at = new Date().toISOString();
    return existing;
  }

  const id = ++memDb.seq.user;
  const now = new Date().toISOString();
  const rec: UserRecord = {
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
  };
  memDb.users.set(id, rec);
  memDb.usersByUsername.set(rec.username, id);
  return rec;
}

export function syncUser(user: UserRecord, extra?: { uid?: string; oauthProvider?: string; oauthSubject?: string }): void {
  runWriteBehind('syncUser', async () => {
    await pgDb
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
        set: {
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
        },
      });
  });
}

export function syncSession(id: number, userId: number, hash: string, expiresAtMs: number, ip: string, ua: string): void {
  runWriteBehind('syncSession', async () => {
    await pgDb
      .insert(sessions)
      .values({
        id,
        userId,
        tokenHash: hash,
        expiresAt: new Date(expiresAtMs),
        ipAddress: ip,
        userAgent: ua,
      })
      .onConflictDoNothing();
  });
}

export function deleteSessionInDb(tokenHashStr: string): void {
  runWriteBehind('deleteSession', async () => {
    await pgDb.delete(sessions).where(eq(sessions.tokenHash, tokenHashStr));
  });
}

export function deleteUserSessionsInDb(userId: number): void {
  runWriteBehind('deleteUserSessions', async () => {
    await pgDb.delete(sessions).where(eq(sessions.userId, userId));
  });
}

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
      if (rec) {
        memDb.users.set(rec.id, rec);
        memDb.usersByUsername.set(rec.username, rec.id);
        if (rec.id > memDb.seq.user) memDb.seq.user = rec.id;
      }
      return rec;
    } catch {
      return null;
    }
  }

  if (!isDbPersistenceActive()) return null;
  try {
    const rows = await pgDb.select().from(users).where(eq(users.id, userId)).limit(1);
    const u = rows[0];
    if (!u) return null;
    const rec: UserRecord = {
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
    memDb.users.set(rec.id, rec);
    memDb.usersByUsername.set(rec.username, rec.id);
    if (rec.id > memDb.seq.user) memDb.seq.user = rec.id;
    return rec;
  } catch (error) {
    console.error('Database user lookup failed:', error);
    return null;
  }
}

export function syncChat(chat: ChatRecord): void {
  const pinnedIds = Array.isArray(chat.pinned_message_ids)
    ? chat.pinned_message_ids
    : (chat.pinned_message_id ? [chat.pinned_message_id] : []);
  const pinnedJson = pinnedIds.length > 0 ? JSON.stringify(pinnedIds) : null;
  runWriteBehind('syncChat', async () => {
    await pgDb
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
  });
}

export function deleteChatInDb(chatId: number): void {
  runWriteBehind('deleteChat', async () => {
    await pgDb.delete(chats).where(eq(chats.id, chatId));
  });
}

export function syncChatMember(member: ChatMemberRecord): void {
  runWriteBehind('syncChatMember', async () => {
    await pgDb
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
  });
}

export function deleteChatMemberInDb(chatId: number, userId: number): void {
  runWriteBehind('deleteChatMember', async () => {
    await pgDb.delete(chatMembers).where(and(eq(chatMembers.chatId, chatId), eq(chatMembers.userId, userId)));
  });
}

export function syncMessage(msg: MessageRecord): void {
  runWriteBehind('syncMessage', async () => {
    await pgDb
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
  });
}

export function syncMessageEdit(edit: MessageEditRecord): void {
  runWriteBehind('syncMessageEdit', async () => {
    await pgDb
      .insert(messageEdits)
      .values({
        id: edit.id,
        messageId: edit.message_id,
        oldBody: edit.old_body,
        editedAt: new Date(edit.edited_at),
      })
      .onConflictDoNothing();
  });
}

export function syncReaction(messageId: number, userId: number, emoji: string, added: boolean): void {
  runWriteBehind('syncReaction', async () => {
    if (added) {
      await pgDb.insert(reactions).values({ messageId, userId, emoji }).onConflictDoNothing();
    } else {
      await pgDb
        .delete(reactions)
        .where(and(eq(reactions.messageId, messageId), eq(reactions.userId, userId), eq(reactions.emoji, emoji)));
    }
  });
}

export function syncPoll(poll: PollRecord): void {
  runWriteBehind('syncPoll', async () => {
    await pgDb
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
  });
}

export function syncPollVotes(pollId: number, userId: number, votes: PollVoteRecord[]): void {
  runWriteBehind('syncPollVotes', async () => {
    await pgDb.delete(pollVotes).where(and(eq(pollVotes.pollId, pollId), eq(pollVotes.userId, userId)));
    if (votes.length > 0) {
      await pgDb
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
  });
}

export function syncFile(file: FileRecord, storageKey?: string | null): void {
  runWriteBehind('syncFile', async () => {
    await pgDb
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
  });
}

export function deleteFileInDb(fileId: number): void {
  runWriteBehind('deleteFile', async () => {
    await pgDb.delete(files).where(eq(files.id, fileId));
  });
}

export function syncNotification(n: NotificationRecord): void {
  runWriteBehind('syncNotification', async () => {
    await pgDb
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
  });
}

export function syncUserGroup(group: UserGroupRecord): void {
  runWriteBehind('syncUserGroup', async () => {
    await pgDb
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
  });
}

export function syncGroupMember(member: GroupMemberRecord): void {
  runWriteBehind('syncGroupMember', async () => {
    await pgDb
      .insert(groupMembers)
      .values({
        groupId: member.group_id,
        userId: member.user_id,
        joinedAt: new Date(member.joined_at),
      })
      .onConflictDoNothing();
  });
}

export function deleteGroupMemberInDb(groupId: number, userId: number): void {
  runWriteBehind('deleteGroupMember', async () => {
    await pgDb
      .delete(groupMembers)
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)));
  });
}

export function syncWebhook(w: WebhookRecord, channel?: string): void {
  const resolvedChannel = channel || w.channel || 'generic';
  runWriteBehind('syncWebhook', async () => {
    await pgDb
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
  });
}

export function deleteWebhookInDb(id: number): void {
  runWriteBehind('deleteWebhook', async () => {
    await pgDb.delete(webhooks).where(eq(webhooks.id, id));
  });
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
  if (!isDbPersistenceActive()) return;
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
  if (!isDbPersistenceActive()) return;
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
  if (!isDbPersistenceActive()) return [];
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
  if (!isDbPersistenceActive()) return [];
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
  if (!isDbPersistenceActive() || chatIds.length === 0) return [];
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

    return rows.map((m) => ({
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
    }));
  } catch (error) {
    console.error('Direct SQL message query failed:', error);
    return null;
  }
}

export async function queryAuditLogFromDb(opts: { limit: number; userId?: number }): Promise<AuditLogRecord[] | null> {
  if (!isDbPersistenceActive()) return null;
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
