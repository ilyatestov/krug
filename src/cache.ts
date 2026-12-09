import crypto from 'node:crypto';

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

const store = new Map<string, CacheEntry | number>();
const statsState = {
  hits: 0,
  misses: 0,
  sets: 0,
  invalidations: 0,
};

export const redis = {
  get: async (k: string): Promise<unknown> => cacheGet(k),
  set: async (k: string, v: unknown, ttlSeconds = 300): Promise<string> => {
    cacheSet(k, v, ttlSeconds);
    return 'OK';
  },
  del: async (k: string): Promise<boolean> => cacheDelete(k),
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
  if (item === undefined || typeof item === 'number') {
    statsState.misses += 1;
    return null;
  }
  if (item.expiresAt <= Date.now()) {
    store.delete(key);
    statsState.misses += 1;
    return null;
  }
  statsState.hits += 1;
  return item.value as T;
}

export function cacheSet(key: string, value: unknown, ttlSeconds = 300): void {
  store.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  statsState.sets += 1;
}

export function cacheDelete(key: string): boolean {
  const existed = store.delete(key);
  if (existed) statsState.invalidations += 1;
  return existed;
}

export function cacheDeleteByPrefix(prefix: string): number {
  let removed = 0;
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) {
      store.delete(key);
      removed += 1;
    }
  }
  statsState.invalidations += removed;
  return removed;
}

export function cacheClear(): number {
  const count = store.size;
  store.clear();
  statsState.invalidations += count;
  return count;
}

export function cacheStats() {
  const total = statsState.hits + statsState.misses;
  const hitRate = total > 0 ? Math.round((statsState.hits / total) * 10000) / 100 : 0;
  return {
    ...statsState,
    hit_rate_percent: hitRate,
    memory_entries: store.size,
    backend_redis: false,
    backend_memory: true,
    backend_file: false,
  };
}
