import crypto from 'node:crypto';

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

// MOCKED — in-memory replacement for Redis/file cache (data lost on container sleep)
const store = new Map<string, CacheEntry | number>();

export const redis = {
  get: async (k: string): Promise<unknown> => {
    const item = store.get(k);
    if (item === undefined) return null;
    if (typeof item === 'number') return item;
    if (item.expiresAt <= Date.now()) {
      store.delete(k);
      return null;
    }
    return item.value;
  },
  set: async (k: string, v: unknown, ttlSeconds = 300): Promise<string> => {
    store.set(k, { value: v, expiresAt: Date.now() + ttlSeconds * 1000 });
    return 'OK';
  },
  del: async (k: string): Promise<boolean> => store.delete(k),
  incr: async (k: string): Promise<number> => {
    const current = store.get(k);
    const n = (typeof current === 'number' ? current : 0) + 1;
    store.set(k, n);
    return n;
  },
};

export function makeKey(...parts: Array<string | number>): string {
  const raw = parts.map(String).join(':');
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

export function cacheGet<T>(key: string): T | null {
  const item = store.get(key);
  if (!item || typeof item === 'number') return null;
  if (item.expiresAt <= Date.now()) {
    store.delete(key);
    return null;
  }
  return item.value as T;
}

export function cacheSet(key: string, value: unknown, ttlSeconds = 300): void {
  store.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
}

export function cacheDelete(key: string): void {
  store.delete(key);
}
