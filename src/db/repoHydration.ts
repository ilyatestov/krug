import { asc, desc, sql } from 'drizzle-orm';
import { db as pgDb } from './index.ts';
import { runPendingMigrations } from './migrate.ts';
import { mapChatMemberRow, mapChatRow, mapMessageRow, mapUserRow, toIso, toIsoOrNull } from './repoMappers.ts';
import { getCustomDbBackendForTests, isDbPersistenceActive } from './repoTypes.ts';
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
  reactions,
  sessions,
  userGroups,
  users,
  webhookDeliveries,
  webhooks,
} from './schema.ts';
import { db as memDb, rebuildIndexes, type PollOptionRecord } from '../store.ts';

let hydrated = false;
let hydrationPromise: Promise<void> | null = null;

export function markDbHydrated(value: boolean): void {
  hydrated = value;
  hydrationPromise = null;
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
  if (getCustomDbBackendForTests()) {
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
          storage_key: f.storageKey || null,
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
