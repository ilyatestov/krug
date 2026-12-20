import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  decryptAesGcmPayload,
  encryptAesGcmPayload,
  getBackupDir,
  getDataDir,
  getSqlitePath,
  isAutoPersistenceEnabled,
  isAutoRestoreEnabled,
  resolveConfiguredPath,
  type EncryptedPayloadEnvelope,
} from './cryptoKeys.ts';
import { markPushSubscriptionsRestored, persistPushSubscriptions } from './push.ts';
import {
  hasCustomBackupRestoreClientFactory,
  restorePreparedSnapshotToPostgres,
  type PreparedSnapshotState,
} from './db/backupRestore.ts';
import { markDbHydrated } from './db/repository.ts';
import {
  exportScheduledMessagesSnapshotFromPostgres,
  isPostgresScheduledPersistenceActive,
} from './db/scheduledRepository.ts';
import { exportChatTasksSnapshotFromPostgres, isPostgresTaskPersistenceActive } from './db/taskRepository.ts';
import { exportWorkspacesSnapshotFromPostgres, isPostgresWorkspacePersistenceActive } from './db/workspaceRepository.ts';
import {
  db,
  nowIso,
  rebuildIndexes,
  resetStore,
  type ChatTaskRecord,
  type FileRecord,
  type PushSubscriptionRecord,
  type ScheduledMessageRecord,
  type WorkspaceChatRecord,
  type WorkspaceMemberRecord,
  type WorkspaceRecord,
  type SessionRecord,
  type UserRecord,
  type WebhookRecord,
} from './store.ts';

export { getDataDir, getBackupDir, getSqlitePath, isAutoPersistenceEnabled, isAutoRestoreEnabled };

const require = createRequire(import.meta.url);
const MAX_SNAPSHOTS = 10;
const AUTO_BACKUP_FILENAME = 'krug-auto-latest.json';
const BACKUP_ENVELOPE_FORMAT = 'krug-encrypted-backup-v1';
const BACKUP_ENVELOPE_PURPOSE = 'backup-envelope-v1';
const BACKUP_SECRETS_PURPOSE = 'backup-secrets-v1';
export const REDACTED_SECRET = '[REDACTED]';

export interface SerializedFileRecord extends Omit<FileRecord, 'iv' | 'auth_tag' | 'data'> {
  iv_b64: string;
  auth_tag_b64: string;
  data_b64: string;
  external_storage?: boolean;
}

export interface SealedBackupSecrets {
  user_secrets: Array<{
    user_id: number;
    password_hash: string;
    salt: string;
    two_factor_secret: string | null;
  }>;
  sessions: Array<[number, SessionRecord]>;
  webhook_secrets: Array<{
    webhook_id: number;
    secret: string | null;
  }>;
  push_subscriptions: PushSubscriptionRecord[];
}

export interface EncryptedBackupEnvelope extends EncryptedPayloadEnvelope {
  format: typeof BACKUP_ENVELOPE_FORMAT;
  version: 2;
  created_at: string;
}

export interface ExportSnapshotOptions {
  includeExternalFileData?: boolean;
}

export interface StoreSnapshot {
  version: number;
  created_at: string;
  users: Array<[number, ReturnType<typeof db.users.get>]>;
  sessions?: Array<[number, SessionRecord]>;
  chats: Array<[number, ReturnType<typeof db.chats.get>]>;
  chatMembers: typeof db.chatMembers;
  messages: Array<[number, ReturnType<typeof db.messages.get>]>;
  messageEdits: typeof db.messageEdits;
  reactions: typeof db.reactions;
  files: Array<[number, SerializedFileRecord]>;
  polls?: Array<[number, ReturnType<typeof db.polls.get>]>;
  pollVotes?: typeof db.pollVotes;
  notifications: typeof db.notifications;
  userGroups: Array<[number, ReturnType<typeof db.userGroups.get>]>;
  groupMembers: typeof db.groupMembers;
  webhooks: Array<[number, ReturnType<typeof db.webhooks.get>]>;
  pushSubscriptions?: PushSubscriptionRecord[];
  sealed_secrets?: EncryptedPayloadEnvelope;
  scheduledMessages?: Array<[number, ReturnType<typeof db.scheduledMessages.get>]>;
  chatTasks?: Array<[number, ReturnType<typeof db.chatTasks.get>]>;
  workspaces?: Array<[number, ReturnType<typeof db.workspaces.get>]>;
  workspaceMembers?: Array<[number, Array<NonNullable<ReturnType<typeof db.workspaceMembers.get>> extends Map<number, infer M> ? M : never>]>;
  workspaceChats?: Array<[number, Array<NonNullable<ReturnType<typeof db.workspaceChats.get>> extends Map<number, infer C> ? C : never>]>;
  auditLog: typeof db.auditLog;
  seq: typeof db.seq;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function safeBackupPath(filename: string): string | null {
  const backupDir = getBackupDir();
  const base = path.basename(filename || '');
  if (!/^[A-Za-z0-9_.-]+\.json$/.test(base)) return null;
  const target = path.resolve(backupDir, base);
  if (!target.startsWith(backupDir + path.sep)) return null;
  return target;
}

export function isEncryptedBackupEnvelope(raw: unknown): raw is EncryptedBackupEnvelope {
  return Boolean(
    raw &&
      typeof raw === 'object' &&
      (raw as { format?: unknown }).format === BACKUP_ENVELOPE_FORMAT &&
      (raw as { alg?: unknown }).alg === 'aes-256-gcm'
  );
}

export function encryptBackupEnvelope(snapshot: StoreSnapshot): EncryptedBackupEnvelope {
  const envelope = encryptAesGcmPayload(JSON.stringify(snapshot), BACKUP_ENVELOPE_PURPOSE);
  return {
    format: BACKUP_ENVELOPE_FORMAT,
    version: 2,
    created_at: snapshot.created_at,
    ...envelope,
  };
}

export function decryptBackupEnvelope(envelope: EncryptedBackupEnvelope): StoreSnapshot {
  const decrypted = decryptAesGcmPayload(envelope, BACKUP_ENVELOPE_PURPOSE).toString('utf-8');
  return JSON.parse(decrypted) as StoreSnapshot;
}

function unwrapBackupPayload(raw: unknown): unknown {
  if (isEncryptedBackupEnvelope(raw)) {
    return decryptBackupEnvelope(raw);
  }
  return raw;
}

interface SnapshotPersistenceOverrides {
  scheduledMessages?: Array<[number, ScheduledMessageRecord]>;
  scheduledMessageSeq?: number;
  chatTasks?: Array<[number, ChatTaskRecord]>;
  workspaces?: Array<[number, WorkspaceRecord]>;
  workspaceMembers?: Array<[number, WorkspaceMemberRecord[]]>;
  workspaceChats?: Array<[number, WorkspaceChatRecord[]]>;
  workspaceSeq?: number;
  taskSeq?: number;
}

function sealSnapshotComponents(
  files: Array<[number, SerializedFileRecord]>,
  overrides: SnapshotPersistenceOverrides = {}
): StoreSnapshot {
  const now = Date.now();
  const activeSessions: Array<[number, SessionRecord]> = [];
  for (const [sid, s] of db.sessions.entries()) {
    if (s && s.expires_at > now) {
      activeSessions.push([sid, { ...s }]);
    }
  }

  const userSecrets: SealedBackupSecrets['user_secrets'] = [];
  const redactedUsers: Array<[number, UserRecord | undefined]> = [];
  for (const [id, u] of db.users.entries()) {
    if (!u) continue;
    userSecrets.push({
      user_id: id,
      password_hash: u.password_hash,
      salt: u.salt,
      two_factor_secret: u.two_factor_secret,
    });
    redactedUsers.push([
      id,
      {
        ...u,
        password_hash: REDACTED_SECRET,
        salt: REDACTED_SECRET,
        two_factor_secret: u.two_factor_secret ? REDACTED_SECRET : null,
      },
    ]);
  }

  const webhookSecrets: SealedBackupSecrets['webhook_secrets'] = [];
  const redactedWebhooks: Array<[number, WebhookRecord | undefined]> = [];
  for (const [id, w] of db.webhooks.entries()) {
    if (!w) continue;
    webhookSecrets.push({
      webhook_id: id,
      secret: w.secret,
    });
    redactedWebhooks.push([
      id,
      {
        ...w,
        secret: w.secret ? REDACTED_SECRET : null,
      },
    ]);
  }

  const pushSecrets: PushSubscriptionRecord[] = [];
  const redactedPush: PushSubscriptionRecord[] = [];
  for (const sub of db.pushSubscriptions.values()) {
    if (!sub || !sub.endpoint) continue;
    pushSecrets.push({ ...sub });
    redactedPush.push({
      ...sub,
      p256dh: REDACTED_SECRET,
      auth: REDACTED_SECRET,
    });
  }

  const sealedSecretsPayload: SealedBackupSecrets = {
    user_secrets: userSecrets,
    sessions: activeSessions,
    webhook_secrets: webhookSecrets,
    push_subscriptions: pushSecrets,
  };
  const sealedEnvelope = encryptAesGcmPayload(
    JSON.stringify(sealedSecretsPayload),
    BACKUP_SECRETS_PURPOSE
  );

  return {
    version: 2,
    created_at: nowIso(),
    users: redactedUsers,
    sessions: [],
    chats: Array.from(db.chats.entries()),
    chatMembers: [...db.chatMembers],
    messages: Array.from(db.messages.entries()),
    messageEdits: [...db.messageEdits],
    reactions: [...db.reactions],
    files,
    polls: Array.from(db.polls.entries()),
    pollVotes: [...db.pollVotes],
    notifications: [...db.notifications],
    userGroups: Array.from(db.userGroups.entries()),
    groupMembers: [...db.groupMembers],
    webhooks: redactedWebhooks,
    pushSubscriptions: redactedPush,
    sealed_secrets: sealedEnvelope,
    scheduledMessages: overrides.scheduledMessages ?? Array.from(db.scheduledMessages.entries()),
    chatTasks: overrides.chatTasks ?? Array.from(db.chatTasks.entries()),
    workspaces: overrides.workspaces ?? Array.from(db.workspaces.entries()),
    workspaceMembers: overrides.workspaceMembers ?? Array.from(db.workspaceMembers.entries()).map(([wsId, map]) => [
      wsId,
      Array.from(map.values()),
    ]),
    workspaceChats: overrides.workspaceChats ?? Array.from(db.workspaceChats.entries()).map(([wsId, map]) => [
      wsId,
      Array.from(map.values()),
    ]),
    auditLog: [...db.auditLog],
    seq: {
      ...db.seq,
      ...(overrides.scheduledMessageSeq !== undefined ? { scheduledMessage: overrides.scheduledMessageSeq } : {}),
      ...(overrides.taskSeq !== undefined ? { task: overrides.taskSeq } : {}),
      ...(overrides.workspaceSeq !== undefined ? { workspace: overrides.workspaceSeq } : {}),
    },
  };
}

export function isPostgresBackupRestoreActive(): boolean {
  return (
    hasCustomBackupRestoreClientFactory() ||
    isPostgresScheduledPersistenceActive() ||
    isPostgresTaskPersistenceActive() ||
    isPostgresWorkspacePersistenceActive()
  );
}

export function isPostgresBackupRestoreUnsupported(): boolean {
  return false;
}

export function exportStoreSnapshot(options?: ExportSnapshotOptions): StoreSnapshot {
  const includeExternalFileData = options?.includeExternalFileData !== false;
  const files: Array<[number, SerializedFileRecord]> = [];
  const storageDir = resolveConfiguredPath(process.env['KRUG_STORAGE_DIR'], path.join(getDataDir(), 'objects'));

  for (const [id, f] of db.files.entries()) {
    const { iv, auth_tag, data, ...rest } = f;
    let exportData = data;
    let externalStorage = false;
    if (!exportData || exportData.length === 0) {
      if (includeExternalFileData && f.checksum) {
        const objPath = path.join(storageDir, `file_${id}_${f.checksum.slice(0, 12)}.enc`);
        if (fs.existsSync(objPath)) {
          try {
            exportData = fs.readFileSync(objPath);
          } catch {
            // Keep empty fallback
          }
        }
      } else {
        externalStorage = true;
      }
    }
    files.push([
      id,
      {
        ...rest,
        iv_b64: iv.toString('base64'),
        auth_tag_b64: auth_tag.toString('base64'),
        data_b64: exportData.toString('base64'),
        ...(externalStorage ? { external_storage: true } : {}),
      },
    ]);
  }

  return sealSnapshotComponents(files);
}

export async function exportStoreSnapshotAsync(options?: ExportSnapshotOptions): Promise<StoreSnapshot> {
  const includeExternalFileData = options?.includeExternalFileData !== false;
  const files: Array<[number, SerializedFileRecord]> = [];
  const storageDir = resolveConfiguredPath(process.env['KRUG_STORAGE_DIR'], path.join(getDataDir(), 'objects'));

  let processed = 0;
  for (const [id, f] of db.files.entries()) {
    const { iv, auth_tag, data, ...rest } = f;
    let exportData = data;
    let externalStorage = false;
    if (!exportData || exportData.length === 0) {
      if (includeExternalFileData && f.checksum) {
        const objPath = path.join(storageDir, `file_${id}_${f.checksum.slice(0, 12)}.enc`);
        try {
          exportData = await fs.promises.readFile(objPath);
        } catch {
          // Keep empty fallback if object is not stored locally
        }
      } else {
        externalStorage = true;
      }
    }
    files.push([
      id,
      {
        ...rest,
        iv_b64: iv.toString('base64'),
        auth_tag_b64: auth_tag.toString('base64'),
        data_b64: exportData.toString('base64'),
        ...(externalStorage ? { external_storage: true } : {}),
      },
    ]);
    processed += 1;
    if (processed % 25 === 0) {
      await yieldToEventLoop();
    }
  }

  const overrides: SnapshotPersistenceOverrides = {};
  if (isPostgresScheduledPersistenceActive()) {
    overrides.scheduledMessages = await exportScheduledMessagesSnapshotFromPostgres();
    overrides.scheduledMessageSeq = overrides.scheduledMessages.reduce(
      (maxId, [id]) => Math.max(maxId, id),
      db.seq.scheduledMessage
    );
  }
  if (isPostgresTaskPersistenceActive()) {
    overrides.chatTasks = await exportChatTasksSnapshotFromPostgres();
    overrides.taskSeq = overrides.chatTasks.reduce((maxId, [id]) => Math.max(maxId, id), db.seq.task);
  }
  if (isPostgresWorkspacePersistenceActive()) {
    const workspaceSnapshot = await exportWorkspacesSnapshotFromPostgres();
    overrides.workspaces = workspaceSnapshot.workspaces;
    overrides.workspaceMembers = workspaceSnapshot.workspaceMembers;
    overrides.workspaceChats = workspaceSnapshot.workspaceChats;
    overrides.workspaceSeq = workspaceSnapshot.workspaces.reduce((maxId, [id]) => Math.max(maxId, id), db.seq.workspace);
  }
  return sealSnapshotComponents(files, overrides);
}

export function prepareSnapshotForRestore(raw: unknown): PreparedSnapshotState {
  const unwrapped = unwrapBackupPayload(raw);
  if (!unwrapped || typeof unwrapped !== 'object') {
    throw new Error('Некорректный формат резервной копии');
  }
  const snap = unwrapped as Partial<StoreSnapshot>;
  if (!Array.isArray(snap.users) || !Array.isArray(snap.chats) || !Array.isArray(snap.messages) || !snap.seq) {
    throw new Error('Отсутствуют обязательные разделы резервной копии');
  }

  // Decrypt sealed secrets BEFORE clearing live state or starting DB mutations so invalid/tampered snapshots fail closed
  let unsealedSecrets: SealedBackupSecrets | null = null;
  if (snap.sealed_secrets) {
    const plain = decryptAesGcmPayload(snap.sealed_secrets, BACKUP_SECRETS_PURPOSE).toString('utf-8');
    unsealedSecrets = JSON.parse(plain) as SealedBackupSecrets;
  } else {
    const hasRedactedUsers = snap.users.some(
      ([, u]) => u && (u.password_hash === REDACTED_SECRET || u.salt === REDACTED_SECRET)
    );
    if (hasRedactedUsers) {
      throw new Error('Отсутствует или повреждена защищённая секция секретов резервной копии');
    }
  }

  const userSecretMap = new Map<
    number,
    { password_hash: string; salt: string; two_factor_secret: string | null }
  >();
  if (unsealedSecrets && Array.isArray(unsealedSecrets.user_secrets)) {
    for (const entry of unsealedSecrets.user_secrets) {
      userSecretMap.set(entry.user_id, {
        password_hash: entry.password_hash,
        salt: entry.salt,
        two_factor_secret: entry.two_factor_secret,
      });
    }
  }

  const webhookSecretMap = new Map<number, string | null>();
  if (unsealedSecrets && Array.isArray(unsealedSecrets.webhook_secrets)) {
    for (const entry of unsealedSecrets.webhook_secrets) {
      webhookSecretMap.set(entry.webhook_id, entry.secret);
    }
  }

  const users: UserRecord[] = [];
  const userIds = new Set<number>();
  for (const [id, u] of snap.users) {
    if (!u) continue;
    const secret = userSecretMap.get(id);
    const restoredUser: UserRecord = {
      ...u,
      password_hash: secret ? secret.password_hash : u.password_hash,
      salt: secret ? secret.salt : u.salt,
      two_factor_secret: secret ? secret.two_factor_secret : u.two_factor_secret,
    };
    users.push(restoredUser);
    userIds.add(restoredUser.id);
  }

  const now = Date.now();
  let maxSessionId = Number(snap.seq.session || 0);
  const sessionsToRestore = unsealedSecrets
    ? unsealedSecrets.sessions || []
    : Array.isArray(snap.sessions)
      ? snap.sessions
      : [];

  const sessions: SessionRecord[] = [];
  const seenSessionHashes = new Set<string>();
  for (const [sid, s] of sessionsToRestore) {
    if (s && s.expires_at > now && userIds.has(s.user_id) && !seenSessionHashes.has(s.token_hash)) {
      sessions.push({ ...s });
      seenSessionHashes.add(s.token_hash);
      if (sid > maxSessionId) maxSessionId = sid;
    }
  }
  for (const [sid, s] of db.sessions.entries()) {
    if (s.expires_at > now && userIds.has(s.user_id) && !seenSessionHashes.has(s.token_hash)) {
      sessions.push({ ...s });
      seenSessionHashes.add(s.token_hash);
      if (sid > maxSessionId) maxSessionId = sid;
    }
  }

  const chats = snap.chats.filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1])).map(([, c]) => ({ ...c }));
  const chatMembers = Array.isArray(snap.chatMembers) ? snap.chatMembers.map((m) => ({ ...m })) : [];
  const messages = snap.messages.filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1])).map(([, m]) => ({ ...m }));
  const messageEdits = Array.isArray(snap.messageEdits) ? snap.messageEdits.map((e) => ({ ...e })) : [];
  const reactions = Array.isArray(snap.reactions) ? snap.reactions.map((r) => ({ ...r })) : [];

  const files: FileRecord[] = [];
  if (Array.isArray(snap.files)) {
    for (const [, f] of snap.files) {
      if (!f) continue;
      const { iv_b64, auth_tag_b64, data_b64, external_storage: _ext, ...rest } = f;
      files.push({
        ...rest,
        iv: Buffer.from(iv_b64 || '', 'base64'),
        auth_tag: Buffer.from(auth_tag_b64 || '', 'base64'),
        data: Buffer.from(data_b64 || '', 'base64'),
      });
    }
  }

  const polls = Array.isArray(snap.polls)
    ? snap.polls
        .filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1]))
        .map(([, p]) => ({ ...p, options: [...p.options] }))
    : [];
  const pollVotes = Array.isArray(snap.pollVotes) ? snap.pollVotes.map((v) => ({ ...v })) : [];
  const notifications = Array.isArray(snap.notifications) ? snap.notifications.map((n) => ({ ...n })) : [];
  const userGroups = Array.isArray(snap.userGroups)
    ? snap.userGroups
        .filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1]))
        .map(([, g]) => ({ ...g }))
    : [];
  const groupMembers = Array.isArray(snap.groupMembers) ? snap.groupMembers.map((gm) => ({ ...gm })) : [];

  const webhooks: WebhookRecord[] = [];
  if (Array.isArray(snap.webhooks)) {
    for (const [id, w] of snap.webhooks) {
      if (!w) continue;
      webhooks.push({
        ...w,
        secret: webhookSecretMap.has(id) ? (webhookSecretMap.get(id) ?? null) : w.secret,
      });
    }
  }

  const pushRaw = unsealedSecrets
    ? unsealedSecrets.push_subscriptions || []
    : Array.isArray(snap.pushSubscriptions)
      ? snap.pushSubscriptions.filter(
          (sub) => sub && sub.p256dh !== REDACTED_SECRET && sub.auth !== REDACTED_SECRET
        )
      : [];
  const pushSubscriptions: PushSubscriptionRecord[] = pushRaw
    .filter((sub) => sub && sub.endpoint && userIds.has(sub.user_id))
    .map((sub) => ({ ...sub }));

  const scheduledMessages = Array.isArray(snap.scheduledMessages)
    ? snap.scheduledMessages
        .filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1]))
        .map(([, sm]) => ({ ...sm }))
    : [];
  const chatTasks = Array.isArray(snap.chatTasks)
    ? snap.chatTasks
        .filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1]))
        .map(([, task]) => ({ ...task }))
    : [];
  const workspaces = Array.isArray(snap.workspaces)
    ? snap.workspaces
        .filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1]))
        .map(([, ws]) => ({ ...ws }))
    : [];

  const workspaceMembers: WorkspaceMemberRecord[] = [];
  if (Array.isArray(snap.workspaceMembers)) {
    for (const [, membersList] of snap.workspaceMembers) {
      if (!Array.isArray(membersList)) continue;
      for (const m of membersList) {
        if (m && Number.isInteger(m.user_id)) {
          workspaceMembers.push({ ...m });
        }
      }
    }
  }

  const workspaceChats: WorkspaceChatRecord[] = [];
  if (Array.isArray(snap.workspaceChats)) {
    for (const [, chatsList] of snap.workspaceChats) {
      if (!Array.isArray(chatsList)) continue;
      for (const wc of chatsList) {
        if (wc && Number.isInteger(wc.chat_id)) {
          workspaceChats.push({ ...wc });
        }
      }
    }
  }

  const auditLog = Array.isArray(snap.auditLog) ? snap.auditLog.map((a) => ({ ...a })) : [];
  const seq = {
    user: Number(snap.seq.user || 0),
    session: maxSessionId,
    chat: Number(snap.seq.chat || 0),
    message: Number(snap.seq.message || 0),
    messageEdit: Number(snap.seq.messageEdit || 0),
    file: Number(snap.seq.file || 0),
    poll: Number(snap.seq.poll || 0),
    notification: Number(snap.seq.notification || 0),
    audit: Number(snap.seq.audit || 0),
    group: Number(snap.seq.group || 0),
    webhook: Number(snap.seq.webhook || 0),
    webhookDelivery: Number(snap.seq.webhookDelivery || 0),
    scheduledMessage: Number((snap.seq as { scheduledMessage?: number }).scheduledMessage || 0),
    task: Number((snap.seq as { task?: number }).task || 0),
    workspace: Number((snap.seq as { workspace?: number }).workspace || 0),
  };

  return {
    users,
    sessions,
    chats,
    chatMembers,
    messages,
    messageEdits,
    reactions,
    files,
    polls,
    pollVotes,
    notifications,
    userGroups,
    groupMembers,
    webhooks,
    pushSubscriptions,
    scheduledMessages,
    chatTasks,
    workspaces,
    workspaceMembers,
    workspaceChats,
    auditLog,
    seq,
  };
}

function applyPreparedSnapshotToMemDb(prepared: PreparedSnapshotState): {
  restored_users: number;
  restored_chats: number;
  restored_messages: number;
} {
  resetStore();

  for (const u of prepared.users) {
    db.users.set(u.id, { ...u });
    db.usersByUsername.set(u.username, u.id);
  }
  for (const s of prepared.sessions) {
    db.sessions.set(s.id, { ...s });
    db.sessionsByTokenHash.set(s.token_hash, s.id);
  }
  for (const c of prepared.chats) {
    db.chats.set(c.id, { ...c });
  }
  db.chatMembers.push(...prepared.chatMembers.map((m) => ({ ...m })));
  for (const m of prepared.messages) {
    db.messages.set(m.id, { ...m });
  }
  db.messageEdits.push(...prepared.messageEdits.map((e) => ({ ...e })));
  db.reactions.push(...prepared.reactions.map((r) => ({ ...r })));
  for (const f of prepared.files) {
    db.files.set(f.id, { ...f });
  }
  for (const p of prepared.polls) {
    db.polls.set(p.id, { ...p, options: [...p.options] });
  }
  db.pollVotes.push(...prepared.pollVotes.map((v) => ({ ...v })));
  db.notifications.push(...prepared.notifications.map((n) => ({ ...n })));
  for (const g of prepared.userGroups) {
    db.userGroups.set(g.id, { ...g });
  }
  db.groupMembers.push(...prepared.groupMembers.map((gm) => ({ ...gm })));
  for (const w of prepared.webhooks) {
    db.webhooks.set(w.id, { ...w });
  }
  for (const sub of prepared.pushSubscriptions) {
    db.pushSubscriptions.set(sub.endpoint, { ...sub });
  }
  markPushSubscriptionsRestored();
  if (prepared.pushSubscriptions.length > 0) {
    persistPushSubscriptions();
  }
  for (const sm of prepared.scheduledMessages) {
    db.scheduledMessages.set(sm.id, { ...sm });
  }
  for (const task of prepared.chatTasks) {
    db.chatTasks.set(task.id, { ...task });
  }
  for (const ws of prepared.workspaces) {
    db.workspaces.set(ws.id, { ...ws });
  }
  for (const m of prepared.workspaceMembers) {
    let map = db.workspaceMembers.get(m.workspace_id);
    if (!map) {
      map = new Map<number, WorkspaceMemberRecord>();
      db.workspaceMembers.set(m.workspace_id, map);
    }
    map.set(m.user_id, { ...m });
  }
  for (const wc of prepared.workspaceChats) {
    let map = db.workspaceChats.get(wc.workspace_id);
    if (!map) {
      map = new Map<number, WorkspaceChatRecord>();
      db.workspaceChats.set(wc.workspace_id, map);
    }
    map.set(wc.chat_id, { ...wc });
  }
  db.auditLog.push(...prepared.auditLog.map((a) => ({ ...a })));
  db.seq = { ...prepared.seq };
  rebuildIndexes();

  return {
    restored_users: db.users.size,
    restored_chats: db.chats.size,
    restored_messages: db.messages.size,
  };
}

export function restoreStoreSnapshot(raw: unknown): {
  restored_users: number;
  restored_chats: number;
  restored_messages: number;
} {
  const prepared = prepareSnapshotForRestore(raw);
  return applyPreparedSnapshotToMemDb(prepared);
}

export async function restoreStoreSnapshotAsync(raw: unknown): Promise<{
  restored_users: number;
  restored_chats: number;
  restored_messages: number;
  restored_backend: 'postgres' | 'memory';
}> {
  const prepared = prepareSnapshotForRestore(raw);
  if (isPostgresBackupRestoreActive()) {
    await restorePreparedSnapshotToPostgres(prepared);
    const stats = applyPreparedSnapshotToMemDb(prepared);
    markDbHydrated(true);
    return { ...stats, restored_backend: 'postgres' };
  }
  const stats = applyPreparedSnapshotToMemDb(prepared);
  return { ...stats, restored_backend: 'memory' };
}

function writeSnapshotAtomically(target: string, payload: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmpPath = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf-8', mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Windows fallback no-op
  }
  fs.renameSync(tmpPath, target);
}

async function writeSnapshotAtomicallyAsync(target: string, payload: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const tmpPath = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf-8', mode: 0o600 });
  try {
    await fs.promises.chmod(tmpPath, 0o600);
  } catch {
    // Windows fallback no-op
  }
  await fs.promises.rename(tmpPath, target);
}

function saveSnapshotToSqlite(createdAt: string, payload: string): boolean {
  if (process.env['KRUG_SQLITE_ENABLED'] === '0') return false;
  try {
    const sqlite = require('node:sqlite') as typeof import('node:sqlite');
    const sqlitePath = getSqlitePath();
    fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
    const conn = new sqlite.DatabaseSync(sqlitePath);
    try {
      conn.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS krug_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          updated_at TEXT NOT NULL,
          payload TEXT NOT NULL
        );
      `);
      conn
        .prepare(
          'INSERT INTO krug_state (id, updated_at, payload) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, payload = excluded.payload'
        )
        .run(createdAt, payload);
    } finally {
      conn.close();
    }
    return true;
  } catch {
    return false;
  }
}

function loadLatestSnapshotFromSqlite(): StoreSnapshot | null {
  if (process.env['KRUG_SQLITE_ENABLED'] === '0') return null;
  const sqlitePath = getSqlitePath();
  if (!fs.existsSync(sqlitePath)) return null;
  try {
    const sqlite = require('node:sqlite') as typeof import('node:sqlite');
    const conn = new sqlite.DatabaseSync(sqlitePath);
    try {
      const table = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='krug_state'")
        .get() as { name?: string } | undefined;
      if (!table?.name) return null;
      const row = conn.prepare('SELECT payload FROM krug_state WHERE id = 1').get() as { payload?: string } | undefined;
      if (!row?.payload) return null;
      const parsed = JSON.parse(row.payload) as unknown;
      return unwrapBackupPayload(parsed) as StoreSnapshot;
    } finally {
      conn.close();
    }
  } catch {
    return null;
  }
}

function pruneOldSnapshotsSync(backupDir: string): void {
  const files = fs
    .readdirSync(backupDir)
    .filter((f) => f.endsWith('.json') && f !== AUTO_BACKUP_FILENAME)
    .sort();
  while (files.length > MAX_SNAPSHOTS) {
    const oldest = files.shift();
    if (oldest) {
      const p = safeBackupPath(oldest);
      if (p && fs.existsSync(p)) fs.unlinkSync(p);
    }
  }
}

async function pruneOldSnapshotsAsync(backupDir: string): Promise<void> {
  const entries = await fs.promises.readdir(backupDir);
  const files = entries.filter((f) => f.endsWith('.json') && f !== AUTO_BACKUP_FILENAME).sort();
  while (files.length > MAX_SNAPSHOTS) {
    const oldest = files.shift();
    if (oldest) {
      const p = safeBackupPath(oldest);
      if (p) {
        await fs.promises.unlink(p).catch(() => {});
      }
    }
  }
}

export function saveBackupSnapshotToDisk(customName?: string): {
  filename: string;
  bytes: number;
  created_at: string;
} {
  const backupDir = getBackupDir();
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const candidate = customName || `krug-backup-${stamp}.json`;
  const target = safeBackupPath(candidate);
  if (!target) {
    throw new Error('Недопустимое имя файла резервной копии');
  }
  const snapshot = exportStoreSnapshot({ includeExternalFileData: true });
  const encryptedPayload = JSON.stringify(encryptBackupEnvelope(snapshot));
  writeSnapshotAtomically(target, encryptedPayload);
  pruneOldSnapshotsSync(backupDir);

  return {
    filename: path.basename(target),
    bytes: Buffer.byteLength(encryptedPayload, 'utf-8'),
    created_at: snapshot.created_at,
  };
}

export async function saveBackupSnapshotToDiskAsync(customName?: string): Promise<{
  filename: string;
  bytes: number;
  created_at: string;
}> {
  const backupDir = getBackupDir();
  await fs.promises.mkdir(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const candidate = customName || `krug-backup-${stamp}.json`;
  const target = safeBackupPath(candidate);
  if (!target) {
    throw new Error('Недопустимое имя файла резервной копии');
  }
  const snapshot = await exportStoreSnapshotAsync({ includeExternalFileData: true });
  const encryptedPayload = JSON.stringify(encryptBackupEnvelope(snapshot));
  await writeSnapshotAtomicallyAsync(target, encryptedPayload);
  await pruneOldSnapshotsAsync(backupDir);

  return {
    filename: path.basename(target),
    bytes: Buffer.byteLength(encryptedPayload, 'utf-8'),
    created_at: snapshot.created_at,
  };
}

export function listBackupSnapshots(): Array<{ filename: string; bytes: number; modified_at: string }> {
  try {
    const backupDir = getBackupDir();
    if (!fs.existsSync(backupDir)) return [];
    return fs
      .readdirSync(backupDir)
      .filter((f) => f.endsWith('.json'))
      .map((filename) => {
        const p = safeBackupPath(filename)!;
        const st = fs.statSync(p);
        return { filename, bytes: st.size, modified_at: st.mtime.toISOString(), mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.filename.localeCompare(a.filename))
      .map(({ filename, bytes, modified_at }) => ({ filename, bytes, modified_at }));
  } catch {
    return [];
  }
}

export function loadBackupSnapshotFromDisk(filename: string): StoreSnapshot {
  const target = safeBackupPath(filename);
  if (!target || !fs.existsSync(target)) {
    throw new Error('Файл резервной копии не найден');
  }
  const parsed = JSON.parse(fs.readFileSync(target, 'utf-8')) as unknown;
  return unwrapBackupPayload(parsed) as StoreSnapshot;
}

let flushTimer: NodeJS.Timeout | null = null;
let flushInFlight: Promise<void> | null = null;
let flushPendingAgain = false;

export function flushPersistenceSync(): void {
  // A synchronous snapshot cannot query PostgreSQL; never let stale in-memory
  // scheduled/task/workspace maps overwrite a newer DB-backed snapshot during shutdown.
  if (
    isPostgresScheduledPersistenceActive() ||
    isPostgresTaskPersistenceActive() ||
    isPostgresWorkspacePersistenceActive()
  ) {
    return;
  }
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (db.users.size === 0 && db.chats.size === 0 && db.messages.size === 0) {
    return;
  }
  try {
    const snapshot = exportStoreSnapshot({ includeExternalFileData: false });
    const encryptedPayload = JSON.stringify(encryptBackupEnvelope(snapshot));
    saveSnapshotToSqlite(snapshot.created_at, encryptedPayload);
    const autoTarget = safeBackupPath(AUTO_BACKUP_FILENAME);
    if (autoTarget) {
      writeSnapshotAtomically(autoTarget, encryptedPayload);
    }
  } catch {
    // Non-fatal persistence error
  }
}

export async function flushPersistenceAsync(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (flushInFlight) {
    flushPendingAgain = true;
    return flushInFlight;
  }

  flushInFlight = (async () => {
    do {
      flushPendingAgain = false;
      if (db.users.size === 0 && db.chats.size === 0 && db.messages.size === 0) {
        continue;
      }
      try {
        const snapshot = await exportStoreSnapshotAsync({ includeExternalFileData: false });
        const encryptedPayload = JSON.stringify(encryptBackupEnvelope(snapshot));
        saveSnapshotToSqlite(snapshot.created_at, encryptedPayload);
        const autoTarget = safeBackupPath(AUTO_BACKUP_FILENAME);
        if (autoTarget) {
          await writeSnapshotAtomicallyAsync(autoTarget, encryptedPayload);
        }
      } catch {
        // Non-fatal persistence error
      }
    } while (flushPendingAgain);
  })().finally(() => {
    flushInFlight = null;
  });

  return flushInFlight;
}

export function schedulePersistenceFlush(immediate = false): void {
  if (!isAutoPersistenceEnabled()) return;
  if (immediate) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    void flushPersistenceAsync();
    return;
  }
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushPersistenceAsync();
  }, 150);
  flushTimer.unref();
}

export function restoreLatestBackupIfEmpty(): {
  restored: boolean;
  source: string | null;
  restored_users: number;
  restored_chats: number;
  restored_messages: number;
} {
  if (!isAutoRestoreEnabled()) {
    return { restored: false, source: null, restored_users: 0, restored_chats: 0, restored_messages: 0 };
  }
  if (db.users.size > 0 || db.chats.size > 0) {
    return { restored: false, source: null, restored_users: 0, restored_chats: 0, restored_messages: 0 };
  }

  const candidates: Array<{ source: string; createdAtMs: number; snapshot: StoreSnapshot }> = [];

  const sqliteSnap = loadLatestSnapshotFromSqlite();
  if (sqliteSnap && Array.isArray(sqliteSnap.users) && sqliteSnap.users.length > 0) {
    candidates.push({
      source: 'sqlite',
      createdAtMs: Date.parse(sqliteSnap.created_at || '') || 0,
      snapshot: sqliteSnap,
    });
  }

  for (const item of listBackupSnapshots()) {
    try {
      const snap = loadBackupSnapshotFromDisk(item.filename);
      if (snap && Array.isArray(snap.users) && snap.users.length > 0) {
        candidates.push({
          source: item.filename,
          createdAtMs: Date.parse(snap.created_at || '') || Date.parse(item.modified_at) || 0,
          snapshot: snap,
        });
      }
    } catch {
      // Skip malformed backup file
    }
  }

  candidates.sort((a, b) => b.createdAtMs - a.createdAtMs);
  for (const candidate of candidates) {
    try {
      const stats = restoreStoreSnapshot(candidate.snapshot);
      return { restored: true, source: candidate.source, ...stats };
    } catch {
      // Try older backup
    }
  }

  return { restored: false, source: null, restored_users: 0, restored_chats: 0, restored_messages: 0 };
}

let schedulerTimer: NodeJS.Timeout | null = null;

export function startAutomaticBackupScheduler(intervalMs = 5 * 60 * 1000): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    if (db.users.size > 0 || db.chats.size > 0) {
      void saveBackupSnapshotToDiskAsync()
        .then(() => flushPersistenceAsync())
        .catch(() => {
          // Non-fatal background backup failure
        });
    }
  }, intervalMs);
  schedulerTimer.unref();
}
