import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from './cryptoKeys.ts';

export type StorageDriver = 'memory' | 'fs' | 'object';

const memoryObjects = new Map<string, Buffer>();

function isExplicitPath(raw: string | undefined): boolean {
  const val = String(raw || '').trim();
  return Boolean(val) && (path.isAbsolute(val) || val.includes('/') || val.includes('\\'));
}

export function getStorageDir(): string {
  const dirEnv = process.env['KRUG_STORAGE_DIR'];
  return path.resolve(isExplicitPath(dirEnv) ? dirEnv! : path.join(getDataDir(), 'objects'));
}

export function getStorageDriver(): StorageDriver {
  const raw = String(process.env['KRUG_STORAGE_DRIVER'] || '').toLowerCase();
  if (raw === 'object' || raw === 's3' || raw === 'gcs') return 'object';
  if (raw === 'fs' || isExplicitPath(process.env['KRUG_STORAGE_DIR'])) return 'fs';
  return 'memory';
}

function getHttpObjectEndpoint(): string {
  const raw = String(process.env['KRUG_OBJECT_STORE_ENDPOINT'] || '').trim();
  return /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, '') : '';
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

export function resolveStorageObjectPath(storageKey: string): string {
  return safeObjectPath(storageKey);
}

export function createEncryptedObjectWriteStream(storageKey: string): fs.WriteStream {
  fs.mkdirSync(getStorageDir(), { recursive: true });
  return fs.createWriteStream(safeObjectPath(storageKey));
}

export function getEncryptedObjectReadStream(storageKey: string): fs.ReadStream | null {
  if (getStorageDriver() !== 'fs') return null;
  const target = safeObjectPath(storageKey);
  if (!fs.existsSync(target)) return null;
  return fs.createReadStream(target);
}

export async function putEncryptedObject(storageKey: string, encryptedPayload: Buffer): Promise<string> {
  const driver = getStorageDriver();
  const endpoint = getHttpObjectEndpoint();
  if (driver === 'object' && endpoint) {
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
  const endpoint = getHttpObjectEndpoint();
  if (driver === 'object' && endpoint) {
    if (memoryObjects.has(storageKey)) return memoryObjects.get(storageKey)!;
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
    try {
      return await fs.promises.readFile(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  return memoryObjects.get(storageKey) || null;
}

export async function deleteEncryptedObject(storageKey: string): Promise<void> {
  memoryObjects.delete(storageKey);
  const driver = getStorageDriver();
  const endpoint = getHttpObjectEndpoint();
  if (driver === 'object' && endpoint) {
    const bucket = encodeURIComponent(process.env['KRUG_OBJECT_BUCKET'] || 'krug-files');
    const headers: Record<string, string> = {};
    if (process.env['KRUG_OBJECT_TOKEN']) {
      headers['Authorization'] = `Bearer ${process.env['KRUG_OBJECT_TOKEN']}`;
    }
    const response = await fetch(`${endpoint}/${bucket}/${encodeURIComponent(storageKey)}`, {
      method: 'DELETE',
      headers,
      signal: AbortSignal.timeout(10000),
    });
    // Missing objects are already in the desired state; other failures must
    // reach the durable GC queue so they can be retried and observed.
    if (!response.ok && response.status !== 404) {
      throw new Error(`Object storage DELETE failed (${response.status})`);
    }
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
