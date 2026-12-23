import { pool } from './index.ts';
import { runPendingMigrations } from './migrate.ts';
import { DatabasePersistenceError } from './repository.ts';
import type { OrganizationSnapshot } from './organizationRepository.ts';
import type {
  AuditLogRecord,
  ChatMemberRecord,
  ChatRecord,
  ChatTaskRecord,
  FileRecord,
  GroupMemberRecord,
  MessageEditRecord,
  MessageRecord,
  NotificationRecord,
  PollRecord,
  PollVoteRecord,
  PushSubscriptionRecord,
  ReactionRecord,
  ScheduledMessageRecord,
  SessionRecord,
  UserGroupRecord,
  UserRecord,
  WebhookRecord,
  WorkspaceChatRecord,
  WorkspaceMemberRecord,
  WorkspaceRecord,
} from '../store.ts';

export interface SnapshotSeqState {
  user: number;
  session: number;
  chat: number;
  message: number;
  messageEdit: number;
  file: number;
  poll: number;
  notification: number;
  audit: number;
  group: number;
  webhook: number;
  webhookDelivery: number;
  scheduledMessage: number;
  task: number;
  workspace: number;
  wikiPage: number;
  wikiRevision: number;
}

export interface WikiPageSnapshotRecord {
  id: number;
  workspace_id: number;
  parent_id: number | null;
  title: string;
  content: string;
  linked_chat_ids: number[];
  linked_task_ids: number[];
  version: number;
  created_by: number;
  updated_by: number;
  created_at: string;
  updated_at: string;
}

export interface WikiRevisionSnapshotRecord {
  id: number;
  page_id: number;
  version: number;
  title: string;
  content: string;
  editor_id: number;
  created_at: string;
}

export interface PreparedSnapshotState {
  users: UserRecord[];
  sessions: SessionRecord[];
  chats: ChatRecord[];
  chatMembers: ChatMemberRecord[];
  messages: MessageRecord[];
  messageEdits: MessageEditRecord[];
  reactions: ReactionRecord[];
  files: FileRecord[];
  externalStorageFileIds: number[];
  polls: PollRecord[];
  pollVotes: PollVoteRecord[];
  notifications: NotificationRecord[];
  userGroups: UserGroupRecord[];
  groupMembers: GroupMemberRecord[];
  webhooks: WebhookRecord[];
  pushSubscriptions: PushSubscriptionRecord[];
  scheduledMessages: ScheduledMessageRecord[];
  chatTasks: ChatTaskRecord[];
  workspaces: WorkspaceRecord[];
  workspaceMembers: WorkspaceMemberRecord[];
  workspaceChats: WorkspaceChatRecord[];
  wikiPages: WikiPageSnapshotRecord[];
  wikiRevisions: WikiRevisionSnapshotRecord[];
  organizations: OrganizationSnapshot;
  auditLog: AuditLogRecord[];
  seq: SnapshotSeqState;
}

export interface PgQueryResultLike {
  rowCount?: number | null;
  rows: Array<Record<string, unknown>>;
}

export interface PgClientLike {
  query(text: string, values?: unknown[]): Promise<PgQueryResultLike>;
  release(): void;
}

export type BackupRestoreClientFactory = () => Promise<PgClientLike>;

let customClientFactoryForTests: BackupRestoreClientFactory | null = null;

export function setBackupRestoreClientFactoryForTests(factory: BackupRestoreClientFactory | null): void {
  customClientFactoryForTests = factory;
}

export function hasCustomBackupRestoreClientFactory(): boolean {
  return customClientFactoryForTests !== null;
}

const VALID_WORKSPACE_ROLES = new Set(['owner', 'admin', 'member']);

const VALID_SCHEDULED_STATUSES = new Set(['pending', 'processing', 'sent', 'failed']);

const TRUNCATE_RESTORE_SQL = `TRUNCATE TABLE
  public.organization_audit,
  public.organization_workspaces,
  public.organization_members,
  public.organizations,
  public.workspace_chats,
  public.workspace_members,
  public.wiki_revisions,
  public.wiki_pages,
  public.workspaces,
  public.chat_tasks,
  public.scheduled_messages,
  public.poll_votes,
  public.polls,
  public.reactions,
  public.message_edits,
  public.messages,
  public.files,
  public.chat_members,
  public.chats,
  public.group_members,
  public.user_groups,
  public.push_subscriptions,
  public.notifications,
  public.webhook_deliveries,
  public.webhooks,
  public.audit_log,
  public.sessions,
  public.users
CONTINUE IDENTITY CASCADE`;

const SERIAL_SEQUENCE_TABLES: ReadonlyArray<{ table: string; seqKey?: keyof SnapshotSeqState }> = [
  { table: 'users', seqKey: 'user' },
  { table: 'sessions', seqKey: 'session' },
  { table: 'chats', seqKey: 'chat' },
  { table: 'chat_members' },
  { table: 'files', seqKey: 'file' },
  { table: 'messages', seqKey: 'message' },
  { table: 'message_edits', seqKey: 'messageEdit' },
  { table: 'reactions' },
  { table: 'polls', seqKey: 'poll' },
  { table: 'poll_votes' },
  { table: 'notifications', seqKey: 'notification' },
  { table: 'push_subscriptions' },
  { table: 'user_groups', seqKey: 'group' },
  { table: 'group_members' },
  { table: 'webhooks', seqKey: 'webhook' },
  { table: 'webhook_deliveries', seqKey: 'webhookDelivery' },
  { table: 'audit_log', seqKey: 'audit' },
  { table: 'scheduled_messages', seqKey: 'scheduledMessage' },
  { table: 'chat_tasks', seqKey: 'task' },
  { table: 'workspaces', seqKey: 'workspace' },
  { table: 'wiki_pages', seqKey: 'wikiPage' },
  { table: 'wiki_revisions', seqKey: 'wikiRevision' },
  { table: 'organizations' },
  { table: 'organization_audit' },
];

function serializePinnedIds(chat: ChatRecord): string | null {
  const pinnedIds = Array.isArray(chat.pinned_message_ids)
    ? chat.pinned_message_ids
    : (chat.pinned_message_id ? [chat.pinned_message_id] : []);
  return pinnedIds.length > 0 ? JSON.stringify(pinnedIds) : null;
}

function toTimestamp(raw: string | null | undefined, fallbackNow: Date): Date {
  if (!raw) return fallbackNow;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? fallbackNow : parsed;
}

function toTimestampOrNull(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function normalizeIsoDateOrNull(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return null;
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= maxDay ? s : null;
}

function toSafeInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * Restores a prepared (already decrypted & validated) snapshot into PostgreSQL
 * inside a single atomic transaction. Either every table and serial sequence is
 * updated together, or the entire transaction is rolled back leaving existing
 * PostgreSQL rows untouched.
 */
export async function restorePreparedSnapshotToPostgres(state: PreparedSnapshotState): Promise<void> {
  if (!customClientFactoryForTests) {
    await runPendingMigrations();
  }

  let client: PgClientLike | undefined;
  const fallbackNow = new Date();

  try {
    client = customClientFactoryForTests ? await customClientFactoryForTests() : await pool.connect();
    await client.query('BEGIN');
    await client.query(TRUNCATE_RESTORE_SQL);

    const validUserIds = new Set<number>();
    const seenUsernames = new Set<string>();
    for (const u of state.users) {
      if (!Number.isInteger(u.id) || u.id <= 0 || !u.username || seenUsernames.has(u.username)) continue;
      seenUsernames.add(u.username);
      validUserIds.add(u.id);
      await client.query(
        `INSERT INTO public.users (
          id, username, password_hash, salt, role, display_name, avatar_path, bio,
          email, phone, privacy_show_email, privacy_show_phone, privacy_online_visible,
          theme, notify_enabled, notify_push, notify_email,
          two_factor_secret, two_factor_enabled, created_at, last_login_at, is_active
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8,
          $9, $10, $11, $12, $13,
          $14, $15, $16, $17,
          $18, $19, $20, $21, $22
        )`,
        [
          u.id,
          u.username,
          u.password_hash,
          u.salt,
          u.role || 'member',
          u.display_name ?? null,
          u.avatar_path ?? null,
          u.bio ?? null,
          u.email ?? null,
          u.phone ?? null,
          Number(u.privacy_show_email ?? 0),
          Number(u.privacy_show_phone ?? 0),
          Number(u.privacy_online_visible ?? 1),
          u.theme || 'light',
          Number(u.notify_enabled ?? 1),
          Number(u.notify_push ?? 1),
          Number(u.notify_email ?? 0),
          u.two_factor_secret ?? null,
          Number(u.two_factor_enabled ?? 0),
          toTimestamp(u.created_at, fallbackNow),
          toTimestampOrNull(u.last_login_at),
          Number(u.is_active ?? 1),
        ]
      );
    }

    const seenSessionHashes = new Set<string>();
    for (const s of state.sessions) {
      if (
        !Number.isInteger(s.id) ||
        s.id <= 0 ||
        !validUserIds.has(s.user_id) ||
        !s.token_hash ||
        seenSessionHashes.has(s.token_hash)
      ) {
        continue;
      }
      seenSessionHashes.add(s.token_hash);
      await client.query(
        `INSERT INTO public.sessions (id, user_id, token_hash, created_at, expires_at, ip_address, user_agent)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          s.id,
          s.user_id,
          s.token_hash,
          toTimestamp(s.created_at, fallbackNow),
          new Date(s.expires_at),
          s.ip_address || '',
          s.user_agent || '',
        ]
      );
    }

    const validChatIds = new Set<number>();
    for (const c of state.chats) {
      if (!Number.isInteger(c.id) || c.id <= 0 || !validUserIds.has(c.created_by)) continue;
      validChatIds.add(c.id);
      await client.query(
        `INSERT INTO public.chats (
          id, kind, title, description, topic, is_private, is_archived,
          pinned_message_id, pinned_message_ids, avatar_path, invite_token,
          created_by, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          c.id,
          c.kind || 'group',
          c.title ?? null,
          c.description ?? null,
          c.topic ?? null,
          Number(c.is_private ?? 0),
          Number(c.is_archived ?? 0),
          c.pinned_message_id ?? null,
          serializePinnedIds(c),
          c.avatar_path ?? null,
          c.invite_token ?? null,
          c.created_by,
          toTimestamp(c.created_at, fallbackNow),
          toTimestampOrNull(c.updated_at),
        ]
      );
    }

    const seenChatMembers = new Set<string>();
    for (const m of state.chatMembers) {
      const key = `${m.chat_id}:${m.user_id}`;
      if (!validChatIds.has(m.chat_id) || !validUserIds.has(m.user_id) || seenChatMembers.has(key)) continue;
      seenChatMembers.add(key);
      await client.query(
        `INSERT INTO public.chat_members (chat_id, user_id, role, muted, is_pinned, pinned_at, joined_at, last_read_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          m.chat_id,
          m.user_id,
          m.role || 'member',
          Number(m.muted ?? 0),
          Number(m.is_pinned ?? 0),
          toTimestampOrNull(m.pinned_at),
          toTimestamp(m.joined_at, fallbackNow),
          toTimestampOrNull(m.last_read_at),
        ]
      );
    }

    const validFileIds = new Set<number>();
    for (const f of state.files) {
      if (!Number.isInteger(f.id) || f.id <= 0 || !validUserIds.has(f.uploader_id)) continue;
      validFileIds.add(f.id);
      const chatId = f.chat_id !== null && validChatIds.has(f.chat_id) ? f.chat_id : null;
      const storageKey = state.externalStorageFileIds.includes(f.id)
        ? (f.storage_key || `file_${f.id}_${f.checksum.slice(0, 12)}.enc`)
        : null;
      await client.query(
        `INSERT INTO public.files (
          id, uploader_id, chat_id, filename, mime_type, size, stored_size,
          compressed, encrypted, key_id, iv_b64, auth_tag_b64, checksum,
          scan_status, storage_key, data_b64, created_at, expires_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12, $13,
          $14, $15, $16, $17, $18
        )`,
        [
          f.id,
          f.uploader_id,
          chatId,
          f.filename,
          f.mime_type,
          Number(f.size ?? 0),
          Number(f.stored_size ?? 0),
          Boolean(f.compressed),
          f.encrypted !== false,
          f.key_id || 'v1',
          f.iv.toString('base64'),
          f.auth_tag.toString('base64'),
          f.checksum || '',
          f.scan_status || 'clean',
          storageKey,
          f.data.length > 0 ? f.data.toString('base64') : null,
          toTimestamp(f.created_at, fallbackNow),
          f.expires_at ? new Date(f.expires_at) : null,
        ]
      );
    }

    const validMessageIds = new Set<number>();
    for (const m of state.messages) {
      if (
        !Number.isInteger(m.id) ||
        m.id <= 0 ||
        !validChatIds.has(m.chat_id) ||
        !validUserIds.has(m.sender_id)
      ) {
        continue;
      }
      validMessageIds.add(m.id);
      const fileId = m.file_id !== null && validFileIds.has(m.file_id) ? m.file_id : null;
      await client.query(
        `INSERT INTO public.messages (
          id, chat_id, sender_id, body, msg_type, file_id, reply_to,
          forwarded_from, link_preview_json, voice_duration_sec,
          created_at, edited_at, read_at, delivered_at, is_deleted, deleted_by
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10,
          $11, $12, $13, $14, $15, $16
        )`,
        [
          m.id,
          m.chat_id,
          m.sender_id,
          m.body,
          m.msg_type || 'text',
          fileId,
          m.reply_to ?? null,
          m.forwarded_from ?? null,
          m.link_preview ? JSON.stringify(m.link_preview) : null,
          m.voice_duration_sec ?? null,
          toTimestamp(m.created_at, fallbackNow),
          toTimestampOrNull(m.edited_at),
          toTimestampOrNull(m.read_at),
          toTimestampOrNull(m.delivered_at),
          Number(m.is_deleted ?? 0),
          m.deleted_by ?? null,
        ]
      );
    }

    for (const edit of state.messageEdits) {
      if (!Number.isInteger(edit.id) || edit.id <= 0 || !validMessageIds.has(edit.message_id)) continue;
      await client.query(
        `INSERT INTO public.message_edits (id, message_id, old_body, edited_at)
         VALUES ($1, $2, $3, $4)`,
        [edit.id, edit.message_id, edit.old_body, toTimestamp(edit.edited_at, fallbackNow)]
      );
    }

    const seenReactions = new Set<string>();
    for (const r of state.reactions) {
      const key = `${r.message_id}:${r.user_id}:${r.emoji}`;
      if (!validMessageIds.has(r.message_id) || !validUserIds.has(r.user_id) || !r.emoji || seenReactions.has(key)) {
        continue;
      }
      seenReactions.add(key);
      await client.query(
        `INSERT INTO public.reactions (message_id, user_id, emoji, created_at)
         VALUES ($1, $2, $3, $4)`,
        [r.message_id, r.user_id, r.emoji, toTimestamp(r.created_at, fallbackNow)]
      );
    }

    const validPollIds = new Set<number>();
    const seenPollMessages = new Set<number>();
    for (const p of state.polls) {
      if (
        !Number.isInteger(p.id) ||
        p.id <= 0 ||
        !validChatIds.has(p.chat_id) ||
        !validMessageIds.has(p.message_id) ||
        !validUserIds.has(p.creator_id) ||
        seenPollMessages.has(p.message_id)
      ) {
        continue;
      }
      seenPollMessages.add(p.message_id);
      validPollIds.add(p.id);
      await client.query(
        `INSERT INTO public.polls (
          id, chat_id, message_id, creator_id, question, options_json,
          allows_multiple, is_closed, created_at, closed_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          p.id,
          p.chat_id,
          p.message_id,
          p.creator_id,
          p.question,
          JSON.stringify(p.options),
          Boolean(p.allows_multiple),
          Boolean(p.is_closed),
          toTimestamp(p.created_at, fallbackNow),
          toTimestampOrNull(p.closed_at),
        ]
      );
    }

    const seenVotes = new Set<string>();
    for (const v of state.pollVotes) {
      const key = `${v.poll_id}:${v.user_id}:${v.option_id}`;
      if (!validPollIds.has(v.poll_id) || !validUserIds.has(v.user_id) || seenVotes.has(key)) continue;
      seenVotes.add(key);
      await client.query(
        `INSERT INTO public.poll_votes (poll_id, user_id, option_id, created_at)
         VALUES ($1, $2, $3, $4)`,
        [v.poll_id, v.user_id, Number(v.option_id), toTimestamp(v.created_at, fallbackNow)]
      );
    }

    for (const n of state.notifications) {
      if (!Number.isInteger(n.id) || n.id <= 0 || !validUserIds.has(n.user_id)) continue;
      await client.query(
        `INSERT INTO public.notifications (id, user_id, type, chat_id, message_id, text, is_read, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          n.id,
          n.user_id,
          n.type,
          n.chat_id ?? null,
          n.message_id ?? null,
          n.text,
          Number(n.is_read ?? 0),
          toTimestamp(n.created_at, fallbackNow),
        ]
      );
    }

    const seenEndpoints = new Set<string>();
    for (const sub of state.pushSubscriptions) {
      if (!sub.endpoint || !validUserIds.has(sub.user_id) || seenEndpoints.has(sub.endpoint)) continue;
      seenEndpoints.add(sub.endpoint);
      await client.query(
        `INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          sub.user_id,
          sub.endpoint,
          sub.p256dh,
          sub.auth,
          sub.user_agent || '',
          toTimestamp(sub.created_at, fallbackNow),
        ]
      );
    }

    const validGroupIds = new Set<number>();
    const seenGroupNames = new Set<string>();
    for (const g of state.userGroups) {
      if (!Number.isInteger(g.id) || g.id <= 0 || !g.name || seenGroupNames.has(g.name) || !validUserIds.has(g.created_by)) {
        continue;
      }
      seenGroupNames.add(g.name);
      validGroupIds.add(g.id);
      await client.query(
        `INSERT INTO public.user_groups (id, name, description, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [g.id, g.name, g.description ?? null, g.created_by, toTimestamp(g.created_at, fallbackNow)]
      );
    }

    const seenGroupMembers = new Set<string>();
    for (const gm of state.groupMembers) {
      const key = `${gm.group_id}:${gm.user_id}`;
      if (!validGroupIds.has(gm.group_id) || !validUserIds.has(gm.user_id) || seenGroupMembers.has(key)) continue;
      seenGroupMembers.add(key);
      await client.query(
        `INSERT INTO public.group_members (group_id, user_id, joined_at)
         VALUES ($1, $2, $3)`,
        [gm.group_id, gm.user_id, toTimestamp(gm.joined_at, fallbackNow)]
      );
    }

    for (const w of state.webhooks) {
      if (!Number.isInteger(w.id) || w.id <= 0 || !validUserIds.has(w.created_by)) continue;
      await client.query(
        `INSERT INTO public.webhooks (id, url, event, channel, secret, is_active, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          w.id,
          w.url,
          w.event,
          w.channel || 'generic',
          w.secret ?? null,
          Number(w.is_active ?? 1),
          w.created_by,
          toTimestamp(w.created_at, fallbackNow),
        ]
      );
    }

    for (const a of state.auditLog) {
      if (!Number.isInteger(a.id) || a.id <= 0) continue;
      await client.query(
        `INSERT INTO public.audit_log (id, user_id, action, details, ip_address, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          a.id,
          a.user_id ?? null,
          a.action,
          a.details || '',
          a.ip_address || '',
          toTimestamp(a.created_at, fallbackNow),
        ]
      );
    }

    for (const sm of state.scheduledMessages) {
      const restoredStatus = sm.status === 'processing' ? 'pending' : sm.status;
      if (
        !Number.isInteger(sm.id) ||
        sm.id <= 0 ||
        !validChatIds.has(sm.chat_id) ||
        !validUserIds.has(sm.sender_id) ||
        !VALID_SCHEDULED_STATUSES.has(restoredStatus)
      ) {
        continue;
      }
      await client.query(
        `INSERT INTO public.scheduled_messages (
          id, chat_id, sender_id, body, reply_to, send_at,
          status, error, sent_message_id, claim_token, lease_until, attempts, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, NULL, $10, $11, $12)`,
        [
          sm.id,
          sm.chat_id,
          sm.sender_id,
          sm.body,
          sm.reply_to ?? null,
          toTimestamp(sm.send_at, fallbackNow),
          restoredStatus,
          sm.error ?? null,
          sm.sent_message_id ?? null,
          typeof sm.attempts === 'number' && Number.isInteger(sm.attempts) && sm.attempts >= 0 ? sm.attempts : 0,
          toTimestamp(sm.created_at, fallbackNow),
          toTimestamp(sm.updated_at, fallbackNow),
        ]
      );
    }

    const validTaskIds = new Set<number>();
    for (const t of state.chatTasks) {
      if (
        !Number.isInteger(t.id) ||
        t.id <= 0 ||
        !validChatIds.has(t.chat_id) ||
        !validUserIds.has(t.created_by)
      ) {
        continue;
      }
      validTaskIds.add(t.id);
      const isDone = Number(t.is_done) ? 1 : 0;
      const assigneeId = t.assignee_id !== null && validUserIds.has(t.assignee_id) ? t.assignee_id : null;
      const completedBy = t.completed_by !== null && validUserIds.has(t.completed_by) ? t.completed_by : null;
      await client.query(
        `INSERT INTO public.chat_tasks (
          id, chat_id, title, is_done, created_by, assignee_id, due_date,
          created_at, updated_at, completed_by, completed_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          t.id,
          t.chat_id,
          t.title,
          isDone,
          t.created_by,
          assigneeId,
          normalizeIsoDateOrNull(t.due_date),
          toTimestamp(t.created_at, fallbackNow),
          toTimestamp(t.updated_at, fallbackNow),
          completedBy,
          toTimestampOrNull(t.completed_at),
        ]
      );
    }

    const validWorkspaceIds = new Set<number>();
    const seenInviteCodes = new Set<string>();
    for (const ws of state.workspaces) {
      if (
        !Number.isInteger(ws.id) ||
        ws.id <= 0 ||
        !validUserIds.has(ws.owner_id) ||
        !ws.invite_code ||
        seenInviteCodes.has(ws.invite_code)
      ) {
        continue;
      }
      seenInviteCodes.add(ws.invite_code);
      validWorkspaceIds.add(ws.id);
      await client.query(
        `INSERT INTO public.workspaces (id, name, description, color, owner_id, invite_code, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          ws.id,
          ws.name,
          ws.description ?? null,
          ws.color || '#2563eb',
          ws.owner_id,
          ws.invite_code,
          toTimestamp(ws.created_at, fallbackNow),
          toTimestamp(ws.updated_at, fallbackNow),
        ]
      );
    }

    const seenWsMembers = new Set<string>();
    for (const wm of state.workspaceMembers) {
      const key = `${wm.workspace_id}:${wm.user_id}`;
      if (
        !validWorkspaceIds.has(wm.workspace_id) ||
        !validUserIds.has(wm.user_id) ||
        !VALID_WORKSPACE_ROLES.has(wm.role) ||
        seenWsMembers.has(key)
      ) {
        continue;
      }
      seenWsMembers.add(key);
      await client.query(
        `INSERT INTO public.workspace_members (workspace_id, user_id, role, joined_at)
         VALUES ($1, $2, $3, $4)`,
        [wm.workspace_id, wm.user_id, wm.role, toTimestamp(wm.joined_at, fallbackNow)]
      );
    }

    const seenWsChats = new Set<string>();
    for (const wc of state.workspaceChats) {
      const key = `${wc.workspace_id}:${wc.chat_id}`;
      if (
        !validWorkspaceIds.has(wc.workspace_id) ||
        !validChatIds.has(wc.chat_id) ||
        !validUserIds.has(wc.added_by) ||
        seenWsChats.has(key)
      ) {
        continue;
      }
      seenWsChats.add(key);
      await client.query(
        `INSERT INTO public.workspace_chats (workspace_id, chat_id, added_by, added_at)
         VALUES ($1, $2, $3, $4)`,
        [wc.workspace_id, wc.chat_id, wc.added_by, toTimestamp(wc.added_at, fallbackNow)]
      );
    }

    const validWikiPageIds = new Set<number>();
    const seenWikiPageIds = new Set<number>();
    for (const page of state.wikiPages) {
      if (
        !Number.isSafeInteger(page.id) || page.id <= 0 ||
        !validWorkspaceIds.has(page.workspace_id) ||
        !validUserIds.has(page.created_by) || !validUserIds.has(page.updated_by) ||
        seenWikiPageIds.has(page.id) ||
        (page.parent_id !== null && !validWikiPageIds.has(page.parent_id))
      ) continue;
      const linkedChatIds = page.linked_chat_ids.filter((id) => validChatIds.has(id));
      const linkedTaskIds = page.linked_task_ids.filter((id) => validTaskIds.has(id));
      await client.query(
        `INSERT INTO public.wiki_pages (
          id, workspace_id, parent_id, title, content, linked_chat_ids_json, linked_task_ids_json,
          version, created_by, updated_by, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          page.id, page.workspace_id, page.parent_id, page.title, page.content,
          JSON.stringify(linkedChatIds), JSON.stringify(linkedTaskIds), page.version,
          page.created_by, page.updated_by, toTimestamp(page.created_at, fallbackNow),
          toTimestamp(page.updated_at, fallbackNow),
        ]
      );
      seenWikiPageIds.add(page.id);
      validWikiPageIds.add(page.id);
    }

    const seenWikiRevisionIds = new Set<number>();
    const seenWikiRevisionVersions = new Set<string>();
    for (const revision of state.wikiRevisions) {
      const versionKey = `${revision.page_id}:${revision.version}`;
      if (
        !Number.isSafeInteger(revision.id) || revision.id <= 0 ||
        !validWikiPageIds.has(revision.page_id) ||
        !validUserIds.has(revision.editor_id) ||
        !Number.isSafeInteger(revision.version) || revision.version <= 0 ||
        seenWikiRevisionIds.has(revision.id) || seenWikiRevisionVersions.has(versionKey)
      ) continue;
      await client.query(
        `INSERT INTO public.wiki_revisions (id, page_id, version, title, content, editor_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          revision.id, revision.page_id, revision.version, revision.title, revision.content,
          revision.editor_id, toTimestamp(revision.created_at, fallbackNow),
        ]
      );
      seenWikiRevisionIds.add(revision.id);
      seenWikiRevisionVersions.add(versionKey);
    }

    const validOrganizationIds = new Set<number>();
    const organizationById = new Map<number, OrganizationSnapshot['organizations'][number]>();
    const seenOrganizationSlugs = new Set<string>();
    for (const organization of state.organizations.organizations) {
      if (
        !Number.isInteger(organization.id) || organization.id <= 0 ||
        !organization.slug || !/^[a-z0-9][a-z0-9_-]{1,31}$/.test(organization.slug) ||
        !organization.name || !validUserIds.has(organization.owner_id) ||
        !Number.isInteger(organization.storage_quota_mb) ||
        organization.storage_quota_mb < 10 || organization.storage_quota_mb > 102_400 ||
        !Number.isInteger(organization.retention_days) ||
        organization.retention_days < 0 || organization.retention_days > 3650 ||
        seenOrganizationSlugs.has(organization.slug)
      ) {
        continue;
      }
      seenOrganizationSlugs.add(organization.slug);
      validOrganizationIds.add(organization.id);
      organizationById.set(organization.id, organization);
      await client.query(
        `INSERT INTO public.organizations (
          id, slug, name, description, owner_id, storage_quota_mb, retention_days, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          organization.id, organization.slug, organization.name, organization.description ?? null,
          organization.owner_id, organization.storage_quota_mb, organization.retention_days,
          toTimestamp(organization.created_at, fallbackNow), toTimestamp(organization.updated_at, fallbackNow),
        ]
      );
    }

    const seenOrganizationMembers = new Set<string>();
    for (const organization of organizationById.values()) {
      const ownerMember = state.organizations.members.find(
        (member) => member.organization_id === organization.id && member.user_id === organization.owner_id
      );
      await client.query(
        `INSERT INTO public.organization_members (organization_id, user_id, role, joined_at)
         VALUES ($1, $2, 'owner', $3)`,
        [organization.id, organization.owner_id, toTimestamp(ownerMember?.joined_at || organization.created_at, fallbackNow)]
      );
      seenOrganizationMembers.add(`${organization.id}:${organization.owner_id}`);
    }
    for (const member of state.organizations.members) {
      const key = `${member.organization_id}:${member.user_id}`;
      const organization = organizationById.get(member.organization_id);
      if (
        !organization ||
        !validUserIds.has(member.user_id) ||
        member.user_id === organization.owner_id ||
        !['owner', 'admin', 'member'].includes(member.role) ||
        seenOrganizationMembers.has(key)
      ) {
        continue;
      }
      seenOrganizationMembers.add(key);
      await client.query(
        `INSERT INTO public.organization_members (organization_id, user_id, role, joined_at)
         VALUES ($1, $2, $3, $4)`,
        [
          member.organization_id, member.user_id,
          member.role === 'owner' ? 'member' : member.role,
          toTimestamp(member.joined_at, fallbackNow),
        ]
      );
    }

    const seenOrganizationWorkspaceIds = new Set<number>();
    for (const link of state.organizations.workspaces) {
      const organization = organizationById.get(link.organization_id);
      if (
        !organization ||
        !validWorkspaceIds.has(link.workspace_id) ||
        seenOrganizationWorkspaceIds.has(link.workspace_id)
      ) {
        continue;
      }
      const linkedBy = validUserIds.has(link.linked_by) ? link.linked_by : organization.owner_id;
      seenOrganizationWorkspaceIds.add(link.workspace_id);
      await client.query(
        `INSERT INTO public.organization_workspaces (organization_id, workspace_id, linked_by, linked_at)
         VALUES ($1, $2, $3, $4)`,
        [
          link.organization_id, link.workspace_id, linkedBy,
          toTimestamp(link.linked_at, fallbackNow),
        ]
      );
    }

    const seenOrganizationAuditIds = new Set<number>();
    const organizationAuditCounts = new Map<number, number>();
    for (const entry of state.organizations.audit) {
      if (
        !validOrganizationIds.has(entry.organization_id) ||
        !Number.isInteger(entry.id) || entry.id <= 0 ||
        seenOrganizationAuditIds.has(entry.id)
      ) {
        continue;
      }
      const count = organizationAuditCounts.get(entry.organization_id) || 0;
      if (count >= 1000) continue;
      seenOrganizationAuditIds.add(entry.id);
      organizationAuditCounts.set(entry.organization_id, count + 1);
      const auditUserId = entry.user_id !== null && validUserIds.has(entry.user_id) ? entry.user_id : null;
      await client.query(
        `INSERT INTO public.organization_audit (
          id, organization_id, user_id, username, action, details, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          entry.id, entry.organization_id, auditUserId, entry.username ?? null,
          entry.action, entry.details || '', toTimestamp(entry.created_at, fallbackNow),
        ]
      );
    }

    for (const entry of SERIAL_SEQUENCE_TABLES) {
      const seqFloor = entry.seqKey ? toSafeInt(state.seq[entry.seqKey], 0) : 0;
      await client.query(
        `SELECT setval(
           pg_get_serial_sequence('public.${entry.table}', 'id'),
           GREATEST(
             COALESCE((SELECT MAX(id) FROM public.${entry.table}), 0),
             $1::int,
             COALESCE(pg_sequence_last_value(pg_get_serial_sequence('public.${entry.table}', 'id')::regclass), 0),
             1
           ),
           (
             EXISTS (SELECT 1 FROM public.${entry.table})
             OR $1::int > 0
             OR pg_sequence_last_value(pg_get_serial_sequence('public.${entry.table}', 'id')::regclass) IS NOT NULL
           )
         )`,
        [seqFloor]
      );
    }

    await client.query('COMMIT');
  } catch (error) {
    if (client) {
      await client.query('ROLLBACK').catch(() => undefined);
    }
    if (error instanceof DatabasePersistenceError) throw error;
    throw new DatabasePersistenceError('Ошибка транзакционного восстановления резервной копии в PostgreSQL', 503, {
      cause: error,
    });
  } finally {
    client?.release();
  }
}
