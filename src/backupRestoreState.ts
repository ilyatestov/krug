import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { decryptAesGcmPayload, getFileEncryptionKeyById } from './cryptoKeys.ts';
import { markPushSubscriptionsRestored, persistPushSubscriptions } from './push.ts';
import { getEncryptedObject, getEncryptedObjectReadStream, getStorageDriver } from './storage.ts';
import {
  hasCustomBackupRestoreClientFactory,
  restorePreparedSnapshotToPostgres,
  type PreparedSnapshotState,
} from './db/backupRestore.ts';
import { markDbHydrated } from './db/repository.ts';
import { isPostgresScheduledPersistenceActive } from './db/scheduledRepository.ts';
import { isPostgresTaskPersistenceActive } from './db/taskRepository.ts';
import { isPostgresWorkspacePersistenceActive } from './db/workspaceRepository.ts';
import {
  db,
  rebuildIndexes,
  resetStore,
  type FileRecord,
  type PushSubscriptionRecord,
  type SessionRecord,
  type UserRecord,
  type WebhookRecord,
  type WorkspaceChatRecord,
  type WorkspaceMemberRecord,
} from './store.ts';
import {
  BACKUP_SECRETS_PURPOSE,
  REDACTED_SECRET,
  unwrapBackupPayload,
  type SealedBackupSecrets,
  type StoreSnapshot,
} from './backupCrypto.ts';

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
  const externalStorageFileIds: number[] = [];
  if (Array.isArray(snap.files)) {
    for (const [fileId, f] of snap.files) {
      if (!f) continue;
      const { iv_b64, auth_tag_b64, data_b64, external_storage, ...rest } = f;
      const data = Buffer.from(data_b64 || '', 'base64');
      if (data.length === 0) {
        if (external_storage !== true || !Number.isInteger(fileId) || fileId <= 0 || !rest.checksum) {
          throw new Error(`Содержимое файла ${fileId} отсутствует в резервной копии и не отмечено как внешнее хранилище`);
        }
        externalStorageFileIds.push(fileId);
      }
      files.push({
        ...rest,
        iv: Buffer.from(iv_b64 || '', 'base64'),
        auth_tag: Buffer.from(auth_tag_b64 || '', 'base64'),
        data,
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
        .map(([, sm]) => ({
          ...sm,
          // A processing lease belongs to the process that created the backup.
          // It cannot be resumed after restore, regardless of the target backend.
          status: sm.status === 'processing' ? 'pending' : sm.status,
          claim_token: null,
          lease_until: null,
          attempts: typeof sm.attempts === 'number' && Number.isInteger(sm.attempts) && sm.attempts >= 0
            ? sm.attempts
            : 0,
        }))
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

  // The workspace owner must always retain an owner membership. Older or
  // partially damaged snapshots may omit that relation or contain a weaker role.
  const uniqueWorkspaceMembers: WorkspaceMemberRecord[] = [];
  const workspaceMemberIndex = new Map<string, number>();
  for (const member of workspaceMembers) {
    const key = String(member.workspace_id) + ':' + String(member.user_id);
    if (workspaceMemberIndex.has(key)) continue;
    workspaceMemberIndex.set(key, uniqueWorkspaceMembers.length);
    uniqueWorkspaceMembers.push(member);
  }
  workspaceMembers.splice(0, workspaceMembers.length, ...uniqueWorkspaceMembers);

  for (const workspace of workspaces) {
    if (!userIds.has(workspace.owner_id)) continue;
    const key = String(workspace.id) + ':' + String(workspace.owner_id);
    const existingIndex = workspaceMemberIndex.get(key);
    if (existingIndex !== undefined) {
      workspaceMembers[existingIndex] = { ...workspaceMembers[existingIndex]!, role: 'owner' };
    } else {
      workspaceMemberIndex.set(key, workspaceMembers.length);
      workspaceMembers.push({
        workspace_id: workspace.id,
        user_id: workspace.owner_id,
        role: 'owner',
        joined_at: workspace.created_at,
      });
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
    externalStorageFileIds,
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
  for (const fileId of prepared.externalStorageFileIds) {
    const file = prepared.files.find((item) => item.id === fileId);
    if (!file) {
      throw new Error(`Файл ${fileId} отсутствует в подготовленном состоянии восстановления`);
    }
    if (getStorageDriver() !== 'fs') {
      throw new Error('Синхронное восстановление не может проверить внешнее хранилище; используйте асинхронное восстановление');
    }
    const legacyStorageKey = `file_${file.id}_${file.checksum.slice(0, 12)}.enc`;
    const storageKey = file.storage_key || legacyStorageKey;
    let stream = getEncryptedObjectReadStream(storageKey);
    if (!stream && storageKey !== legacyStorageKey) {
      stream = getEncryptedObjectReadStream(legacyStorageKey);
      if (stream) file.storage_key = legacyStorageKey;
    }
    if (!stream) {
      throw new Error(`Внешнее содержимое файла ${fileId} недоступно; восстановление отменено до изменения данных`);
    }
    stream.destroy();
  }
  return applyPreparedSnapshotToMemDb(prepared);
}

export async function restoreStoreSnapshotAsync(raw: unknown): Promise<{
  restored_users: number;
  restored_chats: number;
  restored_messages: number;
  restored_backend: 'postgres' | 'memory';
}> {
  const prepared = prepareSnapshotForRestore(raw);
  for (const fileId of prepared.externalStorageFileIds) {
    const file = prepared.files.find((item) => item.id === fileId);
    if (!file) {
      throw new Error(`Файл ${fileId} отсутствует в подготовленном состоянии восстановления`);
    }
    const legacyStorageKey = `file_${file.id}_${file.checksum.slice(0, 12)}.enc`;
    const storageKey = file.storage_key || legacyStorageKey;
    try {
      let stored = await getEncryptedObject(storageKey);
      if (!stored && storageKey !== legacyStorageKey) {
        stored = await getEncryptedObject(legacyStorageKey);
        if (stored) file.storage_key = legacyStorageKey;
      }
      if (!stored || stored.length === 0) {
        throw new Error('объект не найден или пуст');
      }
      if (file.stored_size > 0 && stored.length !== file.stored_size) {
        throw new Error('размер зашифрованного объекта не совпадает с метаданными');
      }
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        getFileEncryptionKeyById(file.key_id || 'v1'),
        file.iv
      );
      decipher.setAuthTag(file.auth_tag);
      const decrypted = Buffer.concat([decipher.update(stored), decipher.final()]);
      const plain = file.compressed ? zlib.gunzipSync(decrypted) : decrypted;
      const checksum = crypto.createHash('sha256').update(plain).digest('hex');
      if (plain.length !== file.size || checksum !== file.checksum) {
        throw new Error('контрольная сумма или размер исходного файла не совпадает');
      }
    } catch (error) {
      throw new Error(`Внешнее содержимое файла ${fileId} повреждено или недоступно; восстановление отменено до изменения данных: ${error instanceof Error ? error.message : 'ошибка чтения'}`, { cause: error });
    }
  }
  if (isPostgresBackupRestoreActive()) {
    await restorePreparedSnapshotToPostgres(prepared);
    const stats = applyPreparedSnapshotToMemDb(prepared);
    markDbHydrated(true);
    return { ...stats, restored_backend: 'postgres' };
  }
  const stats = applyPreparedSnapshotToMemDb(prepared);
  return { ...stats, restored_backend: 'memory' };
}
