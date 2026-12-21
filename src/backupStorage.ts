import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { getSqlitePath } from './cryptoKeys.ts';
import {
  AUTO_BACKUP_FILENAME,
  MAX_SNAPSHOTS,
  safeBackupPath,
  unwrapBackupPayload,
  type StoreSnapshot,
} from './backupCrypto.ts';

const require = createRequire(import.meta.url);

export function writeSnapshotAtomically(target: string, payload: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmpPath = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf-8', mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Windows fallback no-op
    }
    fs.renameSync(tmpPath, target);
  } catch (error) {
    // A failed write/chmod/rename must not leave a partial backup beside the target.
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Preserve the original persistence error.
    }
    throw error;
  }
}

export async function writeSnapshotAtomicallyAsync(target: string, payload: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const tmpPath = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf-8', mode: 0o600 });
    try {
      await fs.promises.chmod(tmpPath, 0o600);
    } catch {
      // Windows fallback no-op
    }
    await fs.promises.rename(tmpPath, target);
  } catch (error) {
    // Keep sync and async writers consistent when the final rename fails.
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export function saveSnapshotToSqlite(createdAt: string, payload: string): boolean {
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

export function loadLatestSnapshotFromSqlite(): StoreSnapshot | null {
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

export function pruneOldSnapshotsSync(backupDir: string): void {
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

export async function pruneOldSnapshotsAsync(backupDir: string): Promise<void> {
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
