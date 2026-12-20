import { type Request, type Response, type NextFunction } from 'express';
import { cacheDelete, cacheGet, cacheSet, getRedisClient, makeKey } from './cache.ts';
import { logSecurityEvent } from './logging.ts';
import { getClientIp } from './authHttp.ts';

const RATE_LIMIT_WINDOW = 60;
const RATE_LIMIT_MAX_ATTEMPTS = 5;
export const RATE_LIMIT_IP_MAX_ATTEMPTS = 25;
const GLOBAL_RATE_LIMIT_MAX = 300;

interface RateLimitRecord {
  count: number;
  firstSeen: number;
}

function rateLimitCheck(identifier: string, maxAttempts = RATE_LIMIT_MAX_ATTEMPTS): boolean {
  const key = makeKey('ratelimit', identifier);
  const record = cacheGet<RateLimitRecord>(key);
  const now = Date.now() / 1000;
  if (!record) {
    cacheSet(key, { count: 1, firstSeen: now }, RATE_LIMIT_WINDOW);
    return false;
  }
  if (record.count >= maxAttempts) {
    return true;
  }
  record.count += 1;
  const ttl = Math.max(1, Math.floor(RATE_LIMIT_WINDOW - (now - record.firstSeen)));
  cacheSet(key, record, ttl);
  return false;
}

export async function rateLimitCheckDistributed(
  identifier: string,
  maxAttempts = RATE_LIMIT_MAX_ATTEMPTS
): Promise<boolean> {
  const client = getRedisClient();
  if (client) {
    try {
      const count = await client.incr(`rl:${makeKey('ratelimit', identifier)}`, RATE_LIMIT_WINDOW);
      return count > maxAttempts;
    } catch {
      // Fall back to local cache
    }
  }
  return rateLimitCheck(identifier, maxAttempts);
}

export function rateLimitReset(identifier: string): void {
  const key = makeKey('ratelimit', identifier);
  cacheDelete(key);
  const client = getRedisClient();
  if (client) {
    void client.del(`rl:${key}`).catch(() => {});
  }
}

export async function globalRateLimiter(req: Request, res: Response, next: NextFunction): Promise<void> {
  const ip = getClientIp(req);
  const blocked = await rateLimitCheckDistributed(`global:${ip}`, GLOBAL_RATE_LIMIT_MAX);
  if (blocked) {
    logSecurityEvent('global_rate_limit', `ip=${ip}`, null, ip);
    res.status(429).json({ detail: 'Превышен лимит запросов. Повторите позже.' });
    return;
  }
  next();
}
