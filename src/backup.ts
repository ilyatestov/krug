import fs from 'node:fs';
import path from 'node:path';
import { getEncryptedObject, resolveStorageObjectPath } from './storage.ts';
import {
  getBackupDir,
  getDataDir,
  getSqlitePath,
  isAutoPersistenceEnabled,
  isAutoRestoreEnabled,
  resolveConfiguredPath,
} from './cryptoKeys.ts';
import {
  exportScheduledMessagesSnapshotFromPostgres,
  isPostgresScheduledPersistenceActive,
} from './db/scheduledRepository.ts';
import { exportChatTasksSnapshotFromPostgres, isPostgresTaskPersistenceActive } from './db/taskRepository.ts';
import { exportWorkspacesSnapshotFromPostgres, isPostgresWorkspacePersistenceActive } from './db/workspaceRepository.ts';
import { exportOrganizationsSnapshotFromPostgres, isPostgresOrganizationPersistenceActive } from './db/organizationRepository.ts';
import { exportWikiSnapshotFromPostgres } from './db/wikiRepository.ts';
import { exportWikiSnapshotFromMemory } from './wiki.ts';
import { db } from './store.ts';
import { exportOrganizationsSnapshotFromMemory } from './organizations.ts';
import { isDbPersistenceActive } from './db/repository.ts';
import {
  AUTO_BACKUP_FILENAME,
  decryptBackupEnvelope,
  encryptBackupEnvelope,
  isEncryptedBackupEnvelope,
  REDACTED_SECRET,
  safeBackupPath,
  sealSnapshotComponents,
  unwrapBackupPayload,
  yieldToEventLoop,
  type EncryptedBackupEnvelope,
  type ExportSnapshotOptions,
  type SealedBackupSecrets,
  type SerializedFileRecord,
  type SnapshotPersistenceOverrides,
  type StoreSnapshot,
} from './backupCrypto.ts';
import {
  loadLatestSnapshotFromSqlite,
  pruneOldSnapshotsAsync,
  pruneOldSnapshotsSync,
  saveSnapshotToSqlite,
  writeSnapshotAtomically,
  writeSnapshotAtomicallyAsync,
} from './backupStorage.ts';
import {
  isPostgresBackupRestoreActive,
  isPostgresBackupRestoreUnsupported,
  prepareSnapshotForRestore,
  restoreStoreSnapshot,
  restoreStoreSnapshotAsync,
} from './backupRestoreState.ts';

export {
  getDataDir,
  getBackupDir,
  getSqlitePath,
  isAutoPersistenceEnabled,
  isAutoRestoreEnabled,
  REDACTED_SECRET,
  isEncryptedBackupEnvelope,
  encryptBackupEnvelope,
  decryptBackupEnvelope,
  isPostgresBackupRestoreActive,
  isPostgresBackupRestoreUnsupported,
  prepareSnapshotForRestore,
  restoreStoreSnapshot,
  restoreStoreSnapshotAsync,
};

export type {
  SerializedFileRecord,
  SealedBackupSecrets,
  EncryptedBackupEnvelope,
  ExportSnapshotOptions,
  StoreSnapshot,
};

export function exportStoreSnapshot(options?: ExportSnapshotOptions): StoreSnapshot {
  if (isDbPersistenceActive()) {
    throw new Error('Для резервного копирования PostgreSQL используйте асинхронный экспорт');
  }
  const includeExternalFileData = options?.includeExternalFileData !== false;
  const files: Array<[number, SerializedFileRecord]> = [];

  for (const [id, f] of db.files.entries()) {
    const { iv, auth_tag, data, ...rest } = f;
    let exportData = data;
    let externalStorage = false;
    if (!exportData || exportData.length === 0) {
      if (includeExternalFileData) {
        if (!f.checksum) {
          throw new Error(`Невозможно включить содержимое файла ${id}: отсутствует checksum`);
        }
        const legacyStorageKey = `file_${id}_${f.checksum.slice(0, 12)}.enc`;
        const storageKey = f.storage_key || legacyStorageKey;
        try {
          let objPath = resolveStorageObjectPath(storageKey);
          if (!fs.existsSync(objPath) && storageKey !== legacyStorageKey) {
            objPath = resolveStorageObjectPath(legacyStorageKey);
          }
          if (!fs.existsSync(objPath)) {
            throw new Error('объект не найден в файловом хранилище');
          }
          exportData = fs.readFileSync(objPath);
        } catch (error) {
          throw new Error(`Не удалось включить содержимое файла ${id} в резервную копию: ${error instanceof Error ? error.message : 'ошибка чтения'}`, { cause: error });
        }
        if (!exportData || exportData.length === 0) {
          throw new Error(`Содержимое файла ${id} пустое; резервная копия не создана`);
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

  const wikiSnapshot = exportWikiSnapshotFromMemory();
  return sealSnapshotComponents(files, {
    organizations: exportOrganizationsSnapshotFromMemory(),
    wikiPages: wikiSnapshot.pages,
    wikiRevisions: wikiSnapshot.revisions,
    wikiPageSeq: wikiSnapshot.pageSeq,
    wikiRevisionSeq: wikiSnapshot.revisionSeq,
  });
}

export async function exportStoreSnapshotAsync(options?: ExportSnapshotOptions): Promise<StoreSnapshot> {
  const includeExternalFileData = options?.includeExternalFileData !== false;
  const files: Array<[number, SerializedFileRecord]> = [];

  let processed = 0;
  for (const [id, f] of db.files.entries()) {
    const { iv, auth_tag, data, ...rest } = f;
    let exportData = data;
    let externalStorage = false;
    if (!exportData || exportData.length === 0) {
      if (includeExternalFileData) {
        if (!f.checksum) {
          throw new Error(`Невозможно включить содержимое файла ${id}: отсутствует checksum`);
        }
        const legacyStorageKey = `file_${id}_${f.checksum.slice(0, 12)}.enc`;
        const storageKey = f.storage_key || legacyStorageKey;
        try {
          const stored = await getEncryptedObject(storageKey) ||
            (storageKey !== legacyStorageKey ? await getEncryptedObject(legacyStorageKey) : null);
          if (!stored || stored.length === 0) {
            throw new Error('объект не найден во внешнем хранилище');
          }
          exportData = stored;
        } catch (error) {
          throw new Error(`Не удалось включить содержимое файла ${id} в резервную копию: ${error instanceof Error ? error.message : 'ошибка чтения'}`, { cause: error });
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
  if (isPostgresOrganizationPersistenceActive()) {
    overrides.organizations = await exportOrganizationsSnapshotFromPostgres();
  } else {
    overrides.organizations = exportOrganizationsSnapshotFromMemory();
  }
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
    const wikiSnapshot = await exportWikiSnapshotFromPostgres();
    overrides.wikiPages = wikiSnapshot.pages;
    overrides.wikiRevisions = wikiSnapshot.revisions;
    overrides.wikiPageSeq = wikiSnapshot.pageSeq;
    overrides.wikiRevisionSeq = wikiSnapshot.revisionSeq;
  } else {
    const wikiSnapshot = exportWikiSnapshotFromMemory();
    overrides.wikiPages = wikiSnapshot.pages;
    overrides.wikiRevisions = wikiSnapshot.revisions;
    overrides.wikiPageSeq = wikiSnapshot.pageSeq;
    overrides.wikiRevisionSeq = wikiSnapshot.revisionSeq;
  }
  return sealSnapshotComponents(files, overrides);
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

export async function restoreLatestBackupIfEmptyAsync(): Promise<{
  restored: boolean;
  source: string | null;
  restored_users: number;
  restored_chats: number;
  restored_messages: number;
}> {
  const emptyResult = {
    restored: false,
    source: null,
    restored_users: 0,
    restored_chats: 0,
    restored_messages: 0,
  } as const;

  if (!isAutoRestoreEnabled() || isDbPersistenceActive() || isPostgresBackupRestoreActive()) {
    return emptyResult;
  }
  if (db.users.size > 0 || db.chats.size > 0) {
    return emptyResult;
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
      const snapshot = loadBackupSnapshotFromDisk(item.filename);
      if (snapshot && Array.isArray(snapshot.users) && snapshot.users.length > 0) {
        candidates.push({
          source: item.filename,
          createdAtMs: Date.parse(snapshot.created_at || '') || Date.parse(item.modified_at) || 0,
          snapshot,
        });
      }
    } catch {
      // Ignore malformed candidates and continue with older backups.
    }
  }

  candidates.sort((a, b) => b.createdAtMs - a.createdAtMs);
  for (const candidate of candidates) {
    // The async restore preflights every external object before mutating live state.
    try {
      const stats = await restoreStoreSnapshotAsync(candidate.snapshot);
      return {
        restored: true,
        source: candidate.source,
        restored_users: stats.restored_users,
        restored_chats: stats.restored_chats,
        restored_messages: stats.restored_messages,
      };
    } catch {
      // An unavailable object or invalid snapshot must not block trying an older backup.
    }
  }

  return emptyResult;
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
