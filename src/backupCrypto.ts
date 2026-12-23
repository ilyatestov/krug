import path from 'node:path';
import {
  decryptAesGcmPayload,
  encryptAesGcmPayload,
  getBackupDir,
  type EncryptedPayloadEnvelope,
} from './cryptoKeys.ts';
import {
  db,
  nowIso,
  type ChatTaskRecord,
  type FileRecord,
  type PushSubscriptionRecord,
  type ScheduledMessageRecord,
  type SessionRecord,
  type UserRecord,
  type WebhookRecord,
  type WorkspaceChatRecord,
  type WorkspaceMemberRecord,
  type WorkspaceRecord,
} from './store.ts';
import type { OrganizationSnapshot } from './db/organizationRepository.ts';
import type { WikiPageRecord, WikiRevision } from './wiki.ts';

export const MAX_SNAPSHOTS = 10;
export const AUTO_BACKUP_FILENAME = 'krug-auto-latest.json';
export const BACKUP_ENVELOPE_FORMAT = 'krug-encrypted-backup-v1';
export const BACKUP_ENVELOPE_PURPOSE = 'backup-envelope-v1';
export const BACKUP_SECRETS_PURPOSE = 'backup-secrets-v1';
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
  organizations?: OrganizationSnapshot;
  wikiPages?: Array<[number, WikiPageRecord]>;
  wikiRevisions?: Array<[number, WikiRevision[]]>;
  auditLog: typeof db.auditLog;
  seq: typeof db.seq & { wikiPage?: number; wikiRevision?: number };
}

export interface SnapshotPersistenceOverrides {
  scheduledMessages?: Array<[number, ScheduledMessageRecord]>;
  scheduledMessageSeq?: number;
  chatTasks?: Array<[number, ChatTaskRecord]>;
  workspaces?: Array<[number, WorkspaceRecord]>;
  workspaceMembers?: Array<[number, WorkspaceMemberRecord[]]>;
  workspaceChats?: Array<[number, WorkspaceChatRecord[]]>;
  organizations?: OrganizationSnapshot;
  wikiPages?: Array<[number, WikiPageRecord]>;
  wikiRevisions?: Array<[number, WikiRevision[]]>;
  workspaceSeq?: number;
  taskSeq?: number;
  wikiPageSeq?: number;
  wikiRevisionSeq?: number;
}

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function safeBackupPath(filename: string): string | null {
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

export function unwrapBackupPayload(raw: unknown): unknown {
  if (isEncryptedBackupEnvelope(raw)) {
    return decryptBackupEnvelope(raw);
  }
  return raw;
}

export function sealSnapshotComponents(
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
    ...(overrides.organizations ? { organizations: overrides.organizations } : {}),
    ...(overrides.wikiPages ? { wikiPages: overrides.wikiPages } : {}),
    ...(overrides.wikiRevisions ? { wikiRevisions: overrides.wikiRevisions } : {}),
    auditLog: [...db.auditLog],
    seq: {
      ...db.seq,
      ...(overrides.scheduledMessageSeq !== undefined ? { scheduledMessage: overrides.scheduledMessageSeq } : {}),
      ...(overrides.taskSeq !== undefined ? { task: overrides.taskSeq } : {}),
      ...(overrides.workspaceSeq !== undefined ? { workspace: overrides.workspaceSeq } : {}),
      ...(overrides.wikiPageSeq !== undefined ? { wikiPage: overrides.wikiPageSeq } : {}),
      ...(overrides.wikiRevisionSeq !== undefined ? { wikiRevision: overrides.wikiRevisionSeq } : {}),
    },
  };
}
