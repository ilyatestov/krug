import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

const FILE_CACHE_DIR = path.resolve(process.env.KRUG_CACHE_DIR || path.join(os.tmpdir(), 'krug-cache'));
const store = new Map<string, CacheEntry | number>();
const writeBehindQueue = new Map<string, { value: unknown; ttlSeconds: number; persist: (v: unknown) => void }>();

const statsState = {
  hits: 0,
  misses: 0,
  sets: 0,
  invalidations: 0,
  file_hits: 0,
  write_through_ops: 0,
  write_behind_flushes: 0,
};

function safeCachePath(key: string): string | null {
  const safeKey = key.replace(/[^A-Za-z0-9_.:-]/g, '_');
  const target = path.resolve(FILE_CACHE_DIR, `${safeKey}.json`);
  if (!target.startsWith(FILE_CACHE_DIR + path.sep)) return null;
  return target;
}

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
  if (item !== undefined && typeof item !== 'number') {
    if (item.expiresAt > Date.now()) {
      statsState.hits += 1;
      return item.value as T;
    }
    store.delete(key);
  }

  // Fallback to file cache
  const filePath = safeCachePath(key);
  if (filePath && fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as CacheEntry;
      if (parsed.expiresAt > Date.now()) {
        store.set(key, parsed);
        statsState.hits += 1;
        statsState.file_hits += 1;
        return parsed.value as T;
      }
      fs.unlinkSync(filePath);
    } catch {
      // Ignore corrupt file cache entry
    }
  }

  statsState.misses += 1;
  return null;
}

export function cacheSet(key: string, value: unknown, ttlSeconds = 300, persistToFile = false): void {
  const entry: CacheEntry = { value, expiresAt: Date.now() + ttlSeconds * 1000 };
  store.set(key, entry);
  statsState.sets += 1;

  if (persistToFile) {
    const filePath = safeCachePath(key);
    if (filePath) {
      try {
        fs.mkdirSync(FILE_CACHE_DIR, { recursive: true });
        fs.writeFileSync(filePath, JSON.stringify(entry), 'utf-8');
      } catch {
        // Non-fatal file cache write failure
      }
    }
  }
}

export function cacheWriteThrough<T>(
  key: string,
  value: T,
  persist: (val: T) => void,
  ttlSeconds = 300
): T {
  persist(value);
  cacheSet(key, value, ttlSeconds, true);
  statsState.write_through_ops += 1;
  return value;
}

export function cacheWriteBehind<T>(
  key: string,
  value: T,
  persist: (val: T) => void,
  ttlSeconds = 300
): T {
  cacheSet(key, value, ttlSeconds, false);
  writeBehindQueue.set(key, {
    value,
    ttlSeconds,
    persist: persist as (v: unknown) => void,
  });
  return value;
}

export function flushWriteBehind(): number {
  let flushed = 0;
  for (const [key, item] of writeBehindQueue.entries()) {
    try {
      item.persist(item.value);
      flushed += 1;
    } catch {
      // Keep error isolated
    }
    writeBehindQueue.delete(key);
  }
  statsState.write_behind_flushes += flushed;
  return flushed;
}

export function cacheDelete(key: string): boolean {
  const existed = store.delete(key);
  const filePath = safeCachePath(key);
  if (filePath && fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
  }
  if (existed) statsState.invalidations += 1;
  return existed;
}

export function cacheDeleteByPrefix(prefix: string): number {
  let removed = 0;
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) {
      cacheDelete(key);
      removed += 1;
    }
  }
  return removed;
}

export function cacheClear(): number {
  const count = store.size;
  store.clear();
  writeBehindQueue.clear();
  try {
    if (fs.existsSync(FILE_CACHE_DIR)) {
      for (const f of fs.readdirSync(FILE_CACHE_DIR)) {
        const p = path.resolve(FILE_CACHE_DIR, f);
        if (p.startsWith(FILE_CACHE_DIR + path.sep)) fs.unlinkSync(p);
      }
    }
  } catch {
    // ignore
  }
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
    write_behind_pending: writeBehindQueue.size,
    backend_redis: false,
    backend_memory: true,
    backend_file: true,
  };
}
