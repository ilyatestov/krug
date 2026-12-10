import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from './backup.ts';

export type StorageDriver = 'memory' | 'fs' | 'object';

const memoryObjects = new Map<string, Buffer>();

export function getStorageDir(): string {
  return path.resolve(process.env['KRUG_STORAGE_DIR'] || path.join(getDataDir(), 'objects'));
}

export function getStorageDriver(): StorageDriver {
  const raw = String(process.env['KRUG_STORAGE_DRIVER'] || '').toLowerCase();
  if (raw === 'object' || raw === 's3' || raw === 'gcs') return 'object';
  if (raw === 'fs' || process.env['KRUG_STORAGE_DIR']) return 'fs';
  return 'memory';
}

function safeObjectPath(storageKey: string): string {
  const storageDir = getStorageDir();
  const cleaned = storageKey.replace(/[^A-Za-z0-9_.-]/g, '_');
  if (!cleaned) {
    throw new Error('Некорректный ключ хранилища');
  }
  const target = path.resolve(storageDir, cleaned);
  if (!target.startsWith(storageDir + path.sep)) {
    throw new Error('Недопустимый путь объекта хранилища');
  }
  return target;
}

export async function putEncryptedObject(storageKey: string, encryptedPayload: Buffer): Promise<string> {
  const driver = getStorageDriver();
  if (driver === 'object' && process.env['KRUG_OBJECT_STORE_ENDPOINT']) {
    const endpoint = process.env['KRUG_OBJECT_STORE_ENDPOINT'].replace(/\/+$/, '');
    const bucket = encodeURIComponent(process.env['KRUG_OBJECT_BUCKET'] || 'krug-files');
    const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
    if (process.env['KRUG_OBJECT_TOKEN']) {
      headers['Authorization'] = `Bearer ${process.env['KRUG_OBJECT_TOKEN']}`;
    }
    const res = await fetch(`${endpoint}/${bucket}/${encodeURIComponent(storageKey)}`, {
      method: 'PUT',
      headers,
      body: new Uint8Array(encryptedPayload),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`Object storage upload failed (${res.status})`);
    }
    memoryObjects.set(storageKey, encryptedPayload);
    return storageKey;
  }

  if (driver === 'fs') {
    fs.mkdirSync(getStorageDir(), { recursive: true });
    const target = safeObjectPath(storageKey);
    fs.writeFileSync(target, encryptedPayload);
    return storageKey;
  }

  memoryObjects.set(storageKey, encryptedPayload);
  return storageKey;
}

export async function getEncryptedObject(storageKey: string): Promise<Buffer | null> {
  const driver = getStorageDriver();
  if (driver === 'object' && process.env['KRUG_OBJECT_STORE_ENDPOINT']) {
    if (memoryObjects.has(storageKey)) return memoryObjects.get(storageKey)!;
    const endpoint = process.env['KRUG_OBJECT_STORE_ENDPOINT'].replace(/\/+$/, '');
    const bucket = encodeURIComponent(process.env['KRUG_OBJECT_BUCKET'] || 'krug-files');
    const headers: Record<string, string> = {};
    if (process.env['KRUG_OBJECT_TOKEN']) {
      headers['Authorization'] = `Bearer ${process.env['KRUG_OBJECT_TOKEN']}`;
    }
    const res = await fetch(`${endpoint}/${bucket}/${encodeURIComponent(storageKey)}`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  }

  if (driver === 'fs') {
    const target = safeObjectPath(storageKey);
    if (!fs.existsSync(target)) return null;
    return fs.readFileSync(target);
  }

  return memoryObjects.get(storageKey) || null;
}

export async function deleteEncryptedObject(storageKey: string): Promise<void> {
  memoryObjects.delete(storageKey);
  const driver = getStorageDriver();
  if (driver === 'object' && process.env['KRUG_OBJECT_STORE_ENDPOINT']) {
    const endpoint = process.env['KRUG_OBJECT_STORE_ENDPOINT'].replace(/\/+$/, '');
    const bucket = encodeURIComponent(process.env['KRUG_OBJECT_BUCKET'] || 'krug-files');
    const headers: Record<string, string> = {};
    if (process.env['KRUG_OBJECT_TOKEN']) {
      headers['Authorization'] = `Bearer ${process.env['KRUG_OBJECT_TOKEN']}`;
    }
    await fetch(`${endpoint}/${bucket}/${encodeURIComponent(storageKey)}`, {
      method: 'DELETE',
      headers,
      signal: AbortSignal.timeout(10000),
    }).catch(() => {});
  } else if (driver === 'fs') {
    const target = safeObjectPath(storageKey);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
  }
}

export function clearMemoryObjects(): void {
  memoryObjects.clear();
}
