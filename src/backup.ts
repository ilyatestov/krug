import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, nowIso, rebuildIndexes, resetStore, type FileRecord } from './store.ts';

const BACKUP_DIR = path.resolve(process.env.KRUG_BACKUP_DIR || path.join(os.tmpdir(), 'krug-backups'));
const MAX_SNAPSHOTS = 10;

export interface SerializedFileRecord extends Omit<FileRecord, 'iv' | 'auth_tag' | 'data'> {
  iv_b64: string;
  auth_tag_b64: string;
  data_b64: string;
}

export interface StoreSnapshot {
  version: number;
  created_at: string;
  users: Array<[number, ReturnType<typeof db.users.get>]>;
  chats: Array<[number, ReturnType<typeof db.chats.get>]>;
  chatMembers: typeof db.chatMembers;
  messages: Array<[number, ReturnType<typeof db.messages.get>]>;
  messageEdits: typeof db.messageEdits;
  reactions: typeof db.reactions;
  files: Array<[number, SerializedFileRecord]>;
  notifications: typeof db.notifications;
  userGroups: Array<[number, ReturnType<typeof db.userGroups.get>]>;
  groupMembers: typeof db.groupMembers;
  webhooks: Array<[number, ReturnType<typeof db.webhooks.get>]>;
  auditLog: typeof db.auditLog;
  seq: typeof db.seq;
}

function safeBackupPath(filename: string): string | null {
  const base = path.basename(filename || '');
  if (!/^[A-Za-z0-9_.-]+\.json$/.test(base)) return null;
  const target = path.resolve(BACKUP_DIR, base);
  if (!target.startsWith(BACKUP_DIR + path.sep)) return null;
  return target;
}

export function exportStoreSnapshot(): StoreSnapshot {
  const files: Array<[number, SerializedFileRecord]> = [];
  for (const [id, f] of db.files.entries()) {
    const { iv, auth_tag, data, ...rest } = f;
    files.push([
      id,
      {
        ...rest,
        iv_b64: iv.toString('base64'),
        auth_tag_b64: auth_tag.toString('base64'),
        data_b64: data.toString('base64'),
      },
    ]);
  }

  return {
    version: 1,
    created_at: nowIso(),
    users: Array.from(db.users.entries()),
    chats: Array.from(db.chats.entries()),
    chatMembers: [...db.chatMembers],
    messages: Array.from(db.messages.entries()),
    messageEdits: [...db.messageEdits],
    reactions: [...db.reactions],
    files,
    notifications: [...db.notifications],
    userGroups: Array.from(db.userGroups.entries()),
    groupMembers: [...db.groupMembers],
    webhooks: Array.from(db.webhooks.entries()),
    auditLog: [...db.auditLog],
    seq: { ...db.seq },
  };
}

export function restoreStoreSnapshot(raw: unknown): { restored_users: number; restored_chats: number; restored_messages: number } {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Некорректный формат резервной копии');
  }
  const snap = raw as Partial<StoreSnapshot>;
  if (!Array.isArray(snap.users) || !Array.isArray(snap.chats) || !Array.isArray(snap.messages) || !snap.seq) {
    throw new Error('Отсутствуют обязательные разделы резервной копии');
  }

  const previousSessions = Array.from(db.sessions.entries());
  resetStore();

  for (const [id, u] of snap.users) {
    if (u) {
      db.users.set(id, { ...u });
      db.usersByUsername.set(u.username, id);
    }
  }
  const now = Date.now();
  for (const [sid, s] of previousSessions) {
    if (s.expires_at > now && db.users.has(s.user_id)) {
      db.sessions.set(sid, s);
      db.sessionsByTokenHash.set(s.token_hash, sid);
      if (sid > db.seq.session) db.seq.session = sid;
    }
  }
  for (const [id, c] of snap.chats) {
    if (c) db.chats.set(id, { ...c });
  }
  if (Array.isArray(snap.chatMembers)) {
    db.chatMembers.push(...snap.chatMembers);
  }
  for (const [id, m] of snap.messages) {
    if (m) db.messages.set(id, { ...m });
  }
  if (Array.isArray(snap.messageEdits)) {
    db.messageEdits.push(...snap.messageEdits);
  }
  if (Array.isArray(snap.reactions)) {
    db.reactions.push(...snap.reactions);
  }
  if (Array.isArray(snap.files)) {
    for (const [id, f] of snap.files) {
      if (f) {
        const { iv_b64, auth_tag_b64, data_b64, ...rest } = f;
        db.files.set(id, {
          ...rest,
          iv: Buffer.from(iv_b64 || '', 'base64'),
          auth_tag: Buffer.from(auth_tag_b64 || '', 'base64'),
          data: Buffer.from(data_b64 || '', 'base64'),
        });
      }
    }
  }
  if (Array.isArray(snap.notifications)) {
    db.notifications.push(...snap.notifications);
  }
  if (Array.isArray(snap.userGroups)) {
    for (const [id, g] of snap.userGroups) {
      if (g) db.userGroups.set(id, { ...g });
    }
  }
  if (Array.isArray(snap.groupMembers)) {
    db.groupMembers.push(...snap.groupMembers);
  }
  if (Array.isArray(snap.webhooks)) {
    for (const [id, w] of snap.webhooks) {
      if (w) db.webhooks.set(id, { ...w });
    }
  }
  if (Array.isArray(snap.auditLog)) {
    db.auditLog.push(...snap.auditLog);
  }
  db.seq = {
    user: Number(snap.seq.user || 0),
    session: Math.max(db.seq.session, Number(snap.seq.session || 0)),
    chat: Number(snap.seq.chat || 0),
    message: Number(snap.seq.message || 0),
    messageEdit: Number(snap.seq.messageEdit || 0),
    file: Number(snap.seq.file || 0),
    notification: Number(snap.seq.notification || 0),
    audit: Number(snap.seq.audit || 0),
    group: Number(snap.seq.group || 0),
    webhook: Number(snap.seq.webhook || 0),
    webhookDelivery: Number(snap.seq.webhookDelivery || 0),
  };
  rebuildIndexes();

  return {
    restored_users: db.users.size,
    restored_chats: db.chats.size,
    restored_messages: db.messages.size,
  };
}

export function saveBackupSnapshotToDisk(customName?: string): { filename: string; bytes: number; created_at: string } {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const candidate = customName || `krug-backup-${stamp}.json`;
  const target = safeBackupPath(candidate);
  if (!target) {
    throw new Error('Недопустимое имя файла резервной копии');
  }
  const snapshot = exportStoreSnapshot();
  const payload = JSON.stringify(snapshot);
  fs.writeFileSync(target, payload, 'utf-8');

  // Prune old snapshots beyond MAX_SNAPSHOTS
  const files = fs
    .readdirSync(BACKUP_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();
  while (files.length > MAX_SNAPSHOTS) {
    const oldest = files.shift();
    if (oldest) {
      const p = safeBackupPath(oldest);
      if (p && fs.existsSync(p)) fs.unlinkSync(p);
    }
  }

  return {
    filename: path.basename(target),
    bytes: Buffer.byteLength(payload, 'utf-8'),
    created_at: snapshot.created_at,
  };
}

export function listBackupSnapshots(): Array<{ filename: string; bytes: number; modified_at: string }> {
  try {
    if (!fs.existsSync(BACKUP_DIR)) return [];
    return fs
      .readdirSync(BACKUP_DIR)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .reverse()
      .map((filename) => {
        const p = safeBackupPath(filename)!;
        const st = fs.statSync(p);
        return { filename, bytes: st.size, modified_at: st.mtime.toISOString() };
      });
  } catch {
    return [];
  }
}

export function loadBackupSnapshotFromDisk(filename: string): StoreSnapshot {
  const target = safeBackupPath(filename);
  if (!target || !fs.existsSync(target)) {
    throw new Error('Файл резервной копии не найден');
  }
  return JSON.parse(fs.readFileSync(target, 'utf-8')) as StoreSnapshot;
}

let schedulerTimer: NodeJS.Timeout | null = null;

export function startAutomaticBackupScheduler(intervalMs = 5 * 60 * 1000): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    if (db.users.size > 0 || db.chats.size > 0) {
      try {
        saveBackupSnapshotToDisk();
      } catch {
        // Non-fatal background backup failure
      }
    }
  }, intervalMs);
  schedulerTimer.unref();
}
