import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RedisRespClient } from './redis.ts';

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

function resolveCacheDir(raw: string | undefined): string {
  const v = String(raw || '').trim();
  return path.resolve(
    v && (path.isAbsolute(v) || v.includes('/') || v.includes('\\')) ? v : path.join(os.tmpdir(), 'krug-cache')
  );
}

const FILE_CACHE_DIR = resolveCacheDir(process.env.KRUG_CACHE_DIR);
const store = new Map<string, CacheEntry | number>();
const writeBehindQueue = new Map<string, { value: unknown; ttlSeconds: number; persist: (v: unknown) => void }>();

let redisClient: RedisRespClient | null = null;
let configuredRedisUrl = process.env['KRUG_REDIS_URL'] || '';

export function initRedisClient(url = process.env['KRUG_REDIS_URL'] || ''): RedisRespClient | null {
  const candidate = url.trim();
  configuredRedisUrl = /^rediss?:\/\//i.test(candidate) ? candidate : '';
  if (redisClient) {
    redisClient.close();
    redisClient = null;
  }
  if (!configuredRedisUrl) return null;
  try {
    redisClient = new RedisRespClient(configuredRedisUrl);
  } catch {
    redisClient = null;
  }
  return redisClient;
}

if (configuredRedisUrl) {
  initRedisClient(configuredRedisUrl);
}

export function getRedisClient(): RedisRespClient | null {
  return redisClient;
}

export function isRedisEnabled(): boolean {
  return Boolean(redisClient);
}

const statsState = {
  hits: 0,
  misses: 0,
  sets: 0,
  invalidations: 0,
  file_hits: 0,
  redis_ops: 0,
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
  get: async <T = unknown>(k: string): Promise<T | null> => {
    if (redisClient) {
      try {
        const raw = await redisClient.get(k);
        statsState.redis_ops += 1;
        if (raw !== null) {
          return JSON.parse(raw) as T;
        }
      } catch {
        // Fallback to local cache
      }
    }
    return cacheGet<T>(k);
  },
  set: async (k: string, v: unknown, ttlSeconds = 300): Promise<string> => {
    cacheSet(k, v, ttlSeconds);
    if (redisClient) {
      try {
        await redisClient.set(k, JSON.stringify(v), ttlSeconds);
        statsState.redis_ops += 1;
      } catch {
        // Non-fatal Redis fallback
      }
    }
    return 'OK';
  },
  del: async (k: string): Promise<boolean> => {
    const local = cacheDelete(k);
    if (redisClient) {
      try {
        await redisClient.del(k);
        statsState.redis_ops += 1;
      } catch {
        // Non-fatal Redis fallback
      }
    }
    return local;
  },
  incr: async (k: string, ttlSeconds = 60): Promise<number> => {
    if (redisClient) {
      try {
        const n = await redisClient.incr(k, ttlSeconds);
        statsState.redis_ops += 1;
        return n;
      } catch {
        // Fallback to local counter
      }
    }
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

  if (redisClient) {
    void redisClient
      .set(key, JSON.stringify(value), ttlSeconds)
      .then(() => {
        statsState.redis_ops += 1;
      })
      .catch(() => {});
  }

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
  if (redisClient) {
    void redisClient.del(key).catch(() => {});
  }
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
    backend_redis: Boolean(redisClient),
    redis_connected: Boolean(redisClient?.connected),
    backend_memory: true,
    backend_file: true,
  };
}
