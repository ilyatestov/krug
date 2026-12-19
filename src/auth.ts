import crypto from 'node:crypto';
import { Router, type Request, type Response, type NextFunction } from 'express';
import {
  db,
  nowIso,
  setPresenceRecord,
  type UserRecord,
} from './store.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { cacheDelete, cacheGet, cacheSet, getRedisClient, makeKey, redis } from './cache.ts';
import {
  deleteSessionInDb,
  deleteSessionInDbAsync,
  deleteUserSessionsInDb,
  deleteUserSessionsInDbAsync,
  DatabasePersistenceError,
  DuplicateUsernameError,
  createSessionRecordAsync,
  ensureWelcomeChatForUserAsync,
  ensureWelcomeChatStandalone,
  fetchUserByIdFromDb,
  fetchUserByUsernameFromDb,
  persistUserAsync,
  registerUserWithWelcomeChatAsync,
  upsertFirebaseUser,
} from './db/repository.ts';
import { disconnectRealtimeSessions } from './ws.ts';
import { adminAuth } from './lib/firebase-admin.ts';
import { logAction, logSecurityEvent } from './logging.ts';
import {
  isAllowedOrigin,
  isHttpsRequest,
  parseAllowedOriginsEnv,
  resolveClientIp,
} from './proxy.ts';
import {
  parsePositiveInt,
  sanitizeText,
  validateEmail,
  validatePasswordStrength,
  validateUsername,
} from './validation.ts';

export { sanitizeText, validateUsername, validatePasswordStrength, validateEmail, parsePositiveInt };

export const authRouter = Router();

const rawSessionTtlMinutes = Number(process.env.KRUG_JWT_EXPIRE_MINUTES);
const SESSION_TTL_MINUTES =
  Number.isFinite(rawSessionTtlMinutes) && rawSessionTtlMinutes >= 1 ? rawSessionTtlMinutes : 30;
const RATE_LIMIT_WINDOW = 60;
const RATE_LIMIT_MAX_ATTEMPTS = 5;
const RATE_LIMIT_IP_MAX_ATTEMPTS = 25;
const GLOBAL_RATE_LIMIT_MAX = 300;
const TOTP_PERIOD = 30;
const TOTP_DIGITS = 6;
const REALTIME_TICKET_TTL_SECONDS = 30;
const COOKIE_NAME = 'krug_session';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export interface AuthenticatedRequest extends Request {
  userId?: number;
  bearerToken?: string;
  authSource?: 'bearer' | 'cookie';
}

export function hashPassword(password: string, salt: string): string {
  return crypto.pbkdf2Sync(password, salt, 120000, 32, 'sha256').toString('hex');
}

export function verifyPassword(password: string, storedHash: string, salt: string): boolean {
  const computed = Buffer.from(hashPassword(password, salt), 'hex');
  const stored = Buffer.from(storedHash, 'hex');
  if (computed.length !== stored.length) return false;
  return crypto.timingSafeEqual(computed, stored);
}

export function hashPasswordAsync(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(password, salt, 120000, 32, 'sha256', (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey.toString('hex'));
    });
  });
}

export async function verifyPasswordAsync(password: string, storedHash: string, salt: string): Promise<boolean> {
  const computedHex = await hashPasswordAsync(password, salt);
  const computed = Buffer.from(computedHex, 'hex');
  const stored = Buffer.from(storedHash, 'hex');
  if (computed.length !== stored.length) return false;
  return crypto.timingSafeEqual(computed, stored);
}

function generateToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function generateSalt(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function tokenHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// ---------------- TOTP 2FA (RFC 6238) ----------------

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str: string): Buffer {
  const clean = str.toUpperCase().replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('Некорректный base32 секрет');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function totpCode(secret: string, atTimeSec?: number): string {
  const key = base32Decode(secret);
  const nowSec = atTimeSec !== undefined ? atTimeSec : Date.now() / 1000;
  const counter = Math.floor(nowSec / TOTP_PERIOD);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter), 0);
  const digest = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const codeInt =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(codeInt % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export function verifyTotp(secret: string, code: string, window = 1): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  const nowSec = Date.now() / 1000;
  for (let delta = -window; delta <= window; delta++) {
    const expected = totpCode(secret, nowSec + delta * TOTP_PERIOD);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(code))) {
      return true;
    }
  }
  return false;
}

// ---------------- Rate Limiting ----------------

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

async function rateLimitCheckDistributed(identifier: string, maxAttempts = RATE_LIMIT_MAX_ATTEMPTS): Promise<boolean> {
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

function rateLimitReset(identifier: string): void {
  const key = makeKey('ratelimit', identifier);
  cacheDelete(key);
  const client = getRedisClient();
  if (client) {
    void client.del(`rl:${key}`).catch(() => {});
  }
}

export function getClientIp(req: Request): string {
  const trustProxy = req.app?.get ? (req.app.get('trust proxy') as boolean | number | string) : false;
  return resolveClientIp(req, trustProxy);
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

// ---------------- Sessions & Cookies ----------------

export function isSafeSessionToken(token: string): boolean {
  return token.length > 0 && token.length <= 4096 && !/[\r\n\0]/.test(token);
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (!k || v.length > 4096) continue;
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  const trustProxy = req.app?.get ? (req.app.get('trust proxy') as boolean | number | string) : true;
  const isHttps = isHttpsRequest(req, trustProxy || true);
  const maxAge = SESSION_TTL_MINUTES * 60;
  const parts = [`${COOKIE_NAME}=${encodeURIComponent(token)}`, 'HttpOnly', 'Path=/', `Max-Age=${maxAge}`];
  if (isHttps) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: Request, res: Response): void {
  const trustProxy = req.app?.get ? (req.app.get('trust proxy') as boolean | number | string) : true;
  const isHttps = isHttpsRequest(req, trustProxy || true);
  const parts = [`${COOKIE_NAME}=`, 'HttpOnly', 'Path=/', 'Max-Age=0'];
  if (isHttps) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function getSessionCacheKey(tokenHashValue: string): string {
  return makeKey('session', tokenHashValue);
}

function getUserRevokedAfterCacheKey(userId: number): string {
  return makeKey('user_revoked_after', String(userId));
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

interface CachedSessionPayload {
  user_id: number;
  expires_at: number;
  created_at?: number;
}

interface RealtimeTicketPayload {
  user_id: number;
  session_token_hash: string;
  require_active_session: boolean;
  expires_at: number;
  created_at: number;
}

function getRealtimeTicketCacheKey(ticketHash: string): string {
  return makeKey('rt_ticket', ticketHash);
}

export async function createRealtimeTicketAsync(
  userId: number,
  sessionTokenHash: string,
  requireActiveSession = true
): Promise<{ ticket: string; expires_in: number }> {
  const ticket = generateToken();
  const key = getRealtimeTicketCacheKey(tokenHash(ticket));
  const now = Date.now();
  const payload: RealtimeTicketPayload = {
    user_id: userId,
    session_token_hash: sessionTokenHash,
    require_active_session: requireActiveSession,
    expires_at: now + REALTIME_TICKET_TTL_SECONDS * 1000,
    created_at: now,
  };
  await redis.set(key, payload, REALTIME_TICKET_TTL_SECONDS);
  return { ticket, expires_in: REALTIME_TICKET_TTL_SECONDS };
}

export async function consumeRealtimeTicketAsync(
  ticket: string
): Promise<{ userId: number; tokenHash: string } | null> {
  if (!isSafeSessionToken(ticket)) return null;
  const key = getRealtimeTicketCacheKey(tokenHash(ticket));
  const client = getRedisClient();
  let payload: RealtimeTicketPayload | null = null;

  if (client) {
    try {
      const raw = await client.get(key);
      if (raw !== null) {
        const deletedCount = await client.del(key);
        cacheDelete(key);
        if (deletedCount >= 1) {
          payload = JSON.parse(raw) as RealtimeTicketPayload;
        }
      }
    } catch {
      payload = null;
    }
  } else {
    const localPayload = cacheGet<RealtimeTicketPayload>(key);
    if (localPayload) {
      cacheDelete(key);
      payload = localPayload;
    }
  }

  if (
    !payload ||
    typeof payload.user_id !== 'number' ||
    typeof payload.session_token_hash !== 'string' ||
    typeof payload.expires_at !== 'number' ||
    payload.expires_at <= Date.now()
  ) {
    return null;
  }

  const localRevokedAfter = cacheGet<number>(getUserRevokedAfterCacheKey(payload.user_id));
  if (typeof localRevokedAfter === 'number' && (payload.created_at ?? 0) <= localRevokedAfter) {
    return null;
  }

  if (client) {
    try {
      const revokedRaw = await client.get(getUserRevokedAfterCacheKey(payload.user_id));
      if (revokedRaw !== null) {
        const revokedAfter = Number(revokedRaw);
        if (Number.isFinite(revokedAfter) && (payload.created_at ?? 0) <= revokedAfter) {
          return null;
        }
      }
    } catch {
      // Fail-closed user/session checks still apply below
    }
  }

  if (payload.require_active_session) {
    const sessionKey = getSessionCacheKey(payload.session_token_hash);
    let sessionAlive = db.sessionsByTokenHash.has(payload.session_token_hash);
    if (!sessionAlive && client) {
      try {
        const sessionRaw = await client.get(sessionKey);
        if (sessionRaw) {
          const sess = JSON.parse(sessionRaw) as CachedSessionPayload;
          sessionAlive = Boolean(sess && typeof sess.expires_at === 'number' && sess.expires_at > Date.now());
        }
      } catch {
        sessionAlive = false;
      }
    }
    if (!sessionAlive) {
      return null;
    }
  }

  let user = db.users.get(payload.user_id);
  if (!user) {
    user = (await fetchUserByIdFromDb(payload.user_id)) ?? undefined;
  }
  if (!user || !user.is_active) {
    return null;
  }

  return { userId: payload.user_id, tokenHash: payload.session_token_hash };
}

export function createSession(userId: number, ipAddress = '', userAgent = ''): string {
  const token = generateToken();
  const th = tokenHash(token);
  const watermark = cacheGet<number>(getUserRevokedAfterCacheKey(userId));
  const createdAtMs = Math.max(Date.now(), (typeof watermark === 'number' ? watermark : 0) + 1);
  const expiresAt = Date.now() + SESSION_TTL_MINUTES * 60 * 1000;
  const id = ++db.seq.session;
  const ua = userAgent.slice(0, 200);

  db.sessions.set(id, {
    id,
    user_id: userId,
    token_hash: th,
    created_at: new Date(createdAtMs).toISOString(),
    expires_at: expiresAt,
    ip_address: ipAddress,
    user_agent: ua,
  });
  db.sessionsByTokenHash.set(th, id);
  cacheSet(
    getSessionCacheKey(th),
    { user_id: userId, expires_at: expiresAt, created_at: createdAtMs } satisfies CachedSessionPayload,
    SESSION_TTL_MINUTES * 60
  );
  return token;
}

export async function createSessionAsync(userId: number, ipAddress = '', userAgent = ''): Promise<string> {
  const token = generateToken();
  const th = tokenHash(token);
  const watermark = cacheGet<number>(getUserRevokedAfterCacheKey(userId));
  const createdAtMs = Math.max(Date.now(), (typeof watermark === 'number' ? watermark : 0) + 1);
  const expiresAt = Date.now() + SESSION_TTL_MINUTES * 60 * 1000;
  const ua = userAgent.slice(0, 200);

  await createSessionRecordAsync(userId, th, createdAtMs, expiresAt, ipAddress, ua);
  cacheSet(
    getSessionCacheKey(th),
    { user_id: userId, expires_at: expiresAt, created_at: createdAtMs } satisfies CachedSessionPayload,
    SESSION_TTL_MINUTES * 60
  );
  return token;
}

let sessionCleanupTimer: ReturnType<typeof setInterval> | null = null;

export function startSessionCleanupScheduler(intervalMs = 5 * 60 * 1000): void {
  if (sessionCleanupTimer) return;
  const safeInterval = Math.max(50, intervalMs);
  sessionCleanupTimer = setInterval(() => {
    try {
      pruneExpiredSessions();
    } catch {
      // Non-fatal cleanup tick
    }
  }, safeInterval);
  sessionCleanupTimer.unref();
}

export function stopSessionCleanupScheduler(): void {
  if (sessionCleanupTimer) {
    clearInterval(sessionCleanupTimer);
    sessionCleanupTimer = null;
  }
}

export function pruneExpiredSessions(): number {
  const now = Date.now();
  let removed = 0;
  for (const [id, session] of db.sessions.entries()) {
    if (session.expires_at <= now) {
      db.sessions.delete(id);
      db.sessionsByTokenHash.delete(session.token_hash);
      cacheDelete(getSessionCacheKey(session.token_hash));
      deleteSessionInDb(session.token_hash);
      removed += 1;
    }
  }
  return removed;
}

export function validateSession(token: string): number | null {
  if (!token) return null;
  const th = tokenHash(token);
  const cacheKey = getSessionCacheKey(th);
  const now = Date.now();
  const cached = cacheGet<CachedSessionPayload>(cacheKey);
  if (cached && cached.expires_at > now) {
    const user = db.users.get(cached.user_id);
    if (!user) {
      return null;
    }
    if (!user.is_active) {
      cacheDelete(cacheKey);
      return null;
    }
    const revokedAfter = cacheGet<number>(getUserRevokedAfterCacheKey(cached.user_id));
    if (typeof revokedAfter === 'number' && (cached.created_at ?? 0) <= revokedAfter) {
      cacheDelete(cacheKey);
      return null;
    }
    return cached.user_id;
  }

  const sessionId = db.sessionsByTokenHash.get(th);
  if (!sessionId) return null;
  const session = db.sessions.get(sessionId);
  if (!session) return null;
  if (session.expires_at <= now) {
    db.sessions.delete(sessionId);
    db.sessionsByTokenHash.delete(th);
    cacheDelete(cacheKey);
    deleteSessionInDb(th);
    return null;
  }

  const user = db.users.get(session.user_id);
  if (!user) {
    return null;
  }
  if (!user.is_active) {
    db.sessions.delete(sessionId);
    db.sessionsByTokenHash.delete(th);
    cacheDelete(cacheKey);
    deleteSessionInDb(th);
    return null;
  }

  const createdAtMs = Date.parse(session.created_at) || 0;
  const revokedAfter = cacheGet<number>(getUserRevokedAfterCacheKey(session.user_id));
  if (typeof revokedAfter === 'number' && createdAtMs <= revokedAfter) {
    db.sessions.delete(sessionId);
    db.sessionsByTokenHash.delete(th);
    cacheDelete(cacheKey);
    return null;
  }

  cacheSet(
    cacheKey,
    { user_id: session.user_id, expires_at: session.expires_at, created_at: createdAtMs } satisfies CachedSessionPayload,
    SESSION_TTL_MINUTES * 60
  );
  return session.user_id;
}

function purgeLocalSessionByHash(th: string): void {
  const sessionId = db.sessionsByTokenHash.get(th);
  if (sessionId) {
    db.sessionsByTokenHash.delete(th);
    db.sessions.delete(sessionId);
  }
}

export function invalidateLocalSessionByHash(th: string): void {
  cacheDelete(getSessionCacheKey(th));
  purgeLocalSessionByHash(th);
}

export function invalidateLocalUserSessions(userId: number, markBlocked = false): void {
  if (markBlocked) {
    const user = db.users.get(userId);
    if (user) {
      user.is_active = 0;
    }
  }
  for (const [id, s] of db.sessions.entries()) {
    if (s.user_id === userId) {
      cacheDelete(getSessionCacheKey(s.token_hash));
      db.sessionsByTokenHash.delete(s.token_hash);
      db.sessions.delete(id);
    }
  }
}

export async function validateSessionAsync(token: string): Promise<number | null> {
  if (!token) return null;
  const th = tokenHash(token);
  const cacheKey = getSessionCacheKey(th);
  const client = getRedisClient();

  const local = validateSession(token);
  if (local !== null) {
    if (client) {
      try {
        const revokedRaw = await client.get(getUserRevokedAfterCacheKey(local));
        if (revokedRaw !== null) {
          const revokedAfter = Number(revokedRaw);
          const cached = cacheGet<CachedSessionPayload>(cacheKey);
          const sid = db.sessionsByTokenHash.get(th);
          const sess = sid ? db.sessions.get(sid) : undefined;
          const createdAtMs = cached?.created_at ?? (sess ? Date.parse(sess.created_at) || 0 : 0);
          if (Number.isFinite(revokedAfter) && createdAtMs <= revokedAfter) {
            purgeLocalSessionByHash(th);
            await redis.del(cacheKey);
            return null;
          }
        }
      } catch {
        // Keep validated local session on transient Redis error
      }
    }
    return local;
  }

  let candidateUserId: number | null = null;
  let expiresAtMs = 0;
  let createdAtMs = 0;

  if (client) {
    try {
      const raw = await client.get(cacheKey);
      if (raw) {
        const parsed = JSON.parse(raw) as CachedSessionPayload;
        if (parsed && typeof parsed.user_id === 'number' && typeof parsed.expires_at === 'number') {
          if (parsed.expires_at <= Date.now()) {
            void client.del(cacheKey).catch(() => {});
            return null;
          }
          candidateUserId = parsed.user_id;
          expiresAtMs = parsed.expires_at;
          createdAtMs = typeof parsed.created_at === 'number' ? parsed.created_at : 0;
        }
      }
    } catch {
      return null;
    }
  }

  if (candidateUserId === null) {
    const localCached = cacheGet<CachedSessionPayload>(cacheKey);
    if (localCached && localCached.expires_at > Date.now()) {
      candidateUserId = localCached.user_id;
      expiresAtMs = localCached.expires_at;
      createdAtMs = typeof localCached.created_at === 'number' ? localCached.created_at : 0;
    } else {
      const sid = db.sessionsByTokenHash.get(th);
      const sess = sid ? db.sessions.get(sid) : undefined;
      if (sess && sess.expires_at > Date.now()) {
        candidateUserId = sess.user_id;
        expiresAtMs = sess.expires_at;
        createdAtMs = Date.parse(sess.created_at) || 0;
      }
    }
  }

  if (candidateUserId === null) return null;

  if (client) {
    try {
      const revokedRaw = await client.get(getUserRevokedAfterCacheKey(candidateUserId));
      if (revokedRaw !== null) {
        const revokedAfter = Number(revokedRaw);
        if (Number.isFinite(revokedAfter) && createdAtMs <= revokedAfter) {
          purgeLocalSessionByHash(th);
          await redis.del(cacheKey);
          return null;
        }
      }
    } catch {
      // Ignore transient Redis error for watermark check; user status check still enforces fail-closed
    }
  }

  let user = db.users.get(candidateUserId);
  if (!user) {
    user = (await fetchUserByIdFromDb(candidateUserId)) ?? undefined;
  }

  if (!user || !user.is_active) {
    purgeLocalSessionByHash(th);
    await redis.del(cacheKey);
    return null;
  }

  const remainingMs = expiresAtMs - Date.now();
  if (remainingMs <= 0) {
    purgeLocalSessionByHash(th);
    await redis.del(cacheKey);
    return null;
  }

  const ttlSeconds = Math.max(1, Math.floor(remainingMs / 1000));
  cacheSet(
    cacheKey,
    { user_id: candidateUserId, expires_at: expiresAtMs, created_at: createdAtMs || Date.now() } satisfies CachedSessionPayload,
    ttlSeconds
  );
  return candidateUserId;
}

export function destroySession(token: string): boolean {
  const th = tokenHash(token);
  cacheDelete(getSessionCacheKey(th));
  deleteSessionInDb(th);
  const sessionId = db.sessionsByTokenHash.get(th);
  if (!sessionId) return false;
  db.sessionsByTokenHash.delete(th);
  return db.sessions.delete(sessionId);
}

export async function destroySessionAsync(token: string): Promise<boolean> {
  const th = tokenHash(token);
  await deleteSessionInDbAsync(th);
  cacheDelete(getSessionCacheKey(th));
  const sessionId = db.sessionsByTokenHash.get(th);
  let removed = false;
  if (sessionId) {
    db.sessionsByTokenHash.delete(th);
    removed = db.sessions.delete(sessionId);
  }
  await redis.del(getSessionCacheKey(th));
  return removed;
}

export function destroyUserSessions(userId: number): number {
  let count = 0;
  cacheSet(getUserRevokedAfterCacheKey(userId), Date.now(), SESSION_TTL_MINUTES * 60);
  for (const [id, s] of db.sessions.entries()) {
    if (s.user_id === userId) {
      cacheDelete(getSessionCacheKey(s.token_hash));
      db.sessionsByTokenHash.delete(s.token_hash);
      db.sessions.delete(id);
      count += 1;
    }
  }
  cacheDelete(makeKey('csrf', String(userId)));
  deleteUserSessionsInDb(userId);
  return count;
}

export async function destroyUserSessionsAsync(userId: number, skipDbDelete = false): Promise<number> {
  const hashes: string[] = [];
  for (const s of db.sessions.values()) {
    if (s.user_id === userId) {
      hashes.push(s.token_hash);
    }
  }
  if (!skipDbDelete) {
    await deleteUserSessionsInDbAsync(userId);
  }
  const revokedAt = Date.now();
  cacheSet(getUserRevokedAfterCacheKey(userId), revokedAt, SESSION_TTL_MINUTES * 60);
  let count = 0;
  for (const [id, s] of db.sessions.entries()) {
    if (s.user_id === userId) {
      cacheDelete(getSessionCacheKey(s.token_hash));
      db.sessionsByTokenHash.delete(s.token_hash);
      db.sessions.delete(id);
      count += 1;
    }
  }
  cacheDelete(makeKey('csrf', String(userId)));
  await Promise.all([
    redis.set(getUserRevokedAfterCacheKey(userId), revokedAt, SESSION_TTL_MINUTES * 60),
    redis.del(makeKey('csrf', String(userId))),
    ...hashes.map((th) => redis.del(getSessionCacheKey(th))),
  ]);
  return count;
}

export async function revokeSessionRecordByIdAsync(sessionId: number): Promise<{ userId: number; sessionId: number } | null> {
  const session = db.sessions.get(sessionId);
  if (!session) return null;
  await deleteSessionInDbAsync(session.token_hash);
  cacheDelete(getSessionCacheKey(session.token_hash));
  db.sessions.delete(sessionId);
  db.sessionsByTokenHash.delete(session.token_hash);
  await redis.del(getSessionCacheKey(session.token_hash));
  disconnectRealtimeSessions({
    userId: session.user_id,
    tokenHash: session.token_hash,
    reason: 'session_revoked',
    broadcast: true,
  });
  return { userId: session.user_id, sessionId };
}

export function verifyCsrfToken(userId: number, token: string): boolean {
  const stored = cacheGet<string>(makeKey('csrf', String(userId)));
  if (typeof stored !== 'string') return false;
  return timingSafeEqualStr(stored, token);
}

export async function verifyCsrfTokenAsync(userId: number, token: string): Promise<boolean> {
  if (!token) return false;
  const key = makeKey('csrf', String(userId));
  const client = getRedisClient();
  if (client) {
    try {
      const raw = await client.get(key);
      if (raw === null) return false;
      const parsed = JSON.parse(raw) as unknown;
      return typeof parsed === 'string' && timingSafeEqualStr(parsed, token);
    } catch {
      // Fall back to local cache only on Redis connection failure
    }
  }
  return verifyCsrfToken(userId, token);
}

function isSameOriginMutationAllowed(req: Request): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
  const origin = req.headers.origin;
  const allowedOrigins = parseAllowedOriginsEnv(process.env['KRUG_ALLOWED_ORIGINS']);
  if (origin) {
    return isAllowedOrigin(origin, req.headers, allowedOrigins);
  }
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') return true;
  return false;
}

export async function requireUser(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization || '';
  let token = '';
  let source: 'bearer' | 'cookie' = 'bearer';

  if (authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
    source = 'bearer';
  } else {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[COOKIE_NAME]) {
      token = cookies[COOKIE_NAME];
      source = 'cookie';
    }
  }

  if (!isSafeSessionToken(token)) {
    res.status(401).json({ detail: 'Требуется авторизация' });
    return;
  }

  if (source === 'cookie' && !isSameOriginMutationAllowed(req)) {
    const csrfHeader = String(req.headers['x-csrf-token'] || '');
    const uid = await validateSessionAsync(token);
    if (!uid || !(await verifyCsrfTokenAsync(uid, csrfHeader))) {
      logSecurityEvent('csrf_blocked', `path=${req.path}`, uid, getClientIp(req));
      res.status(403).json({ detail: 'CSRF проверка не пройдена' });
      return;
    }
  }

  let userId = await validateSessionAsync(token);
  if (userId === null && source === 'bearer' && token.split('.').length === 3) {
    try {
      const decoded = await adminAuth.verifyIdToken(token);
      const user = await upsertFirebaseUser(
        decoded.uid,
        decoded.email || `${decoded.uid}@firebase.local`,
        typeof decoded.name === 'string' ? decoded.name : null,
        'google'
      );
      if (!user.is_active) {
        res.status(403).json({ detail: 'Учетная запись заблокирована' });
        return;
      }
      await ensureWelcomeChatForUserAsync(user.id);
      userId = user.id;
    } catch {
      userId = null;
    }
  }

  if (userId === null) {
    res.status(401).json({ detail: 'Недействительный токен' });
    return;
  }

  req.userId = userId;
  req.bearerToken = token;
  req.authSource = source;
  next();
}

export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  void requireUser(req, res, () => {
    const user = req.userId ? db.users.get(req.userId) : undefined;
    if (!user || user.role !== 'admin') {
      logSecurityEvent('unauthorized_admin_access', `path=${req.path}`, req.userId || null, getClientIp(req));
      res.status(403).json({ detail: 'Требуются права администратора' });
      return;
    }
    next();
  });
}

export function ensureWelcomeChatForUser(userId: number): void {
  ensureWelcomeChatStandalone(userId);
}

export { ensureWelcomeChatForUserAsync };

export function hasAnyAdmin(): boolean {
  for (const u of db.users.values()) {
    if (u.role === 'admin') return true;
  }
  return false;
}

// ---------------- Auth Endpoints ----------------

authRouter.post('/register', async (req: Request, res: Response) => {
  try {
    const username = validateUsername(sanitizeText(String(req.body?.username || '')));
    const password = validatePasswordStrength(String(req.body?.password || ''));
    const email = req.body?.email ? validateEmail(String(req.body.email)) : null;

    const existingFromDb = await fetchUserByUsernameFromDb(username);
    if (db.usersByUsername.has(username) || existingFromDb) {
      res.status(400).json({ detail: 'Пользователь с таким именем уже существует' });
      return;
    }

    const salt = generateSalt();
    const passwordHash = await hashPasswordAsync(password, salt);
    const now = nowIso();
    const user = await registerUserWithWelcomeChatAsync({
      username,
      passwordHash,
      salt,
      email,
      now,
    });
    schedulePersistenceFlush(true);

    logAction(user.id, 'register', `username=${username}`, getClientIp(req));
    res.json({
      message: 'Пользователь успешно зарегистрирован',
      user: { id: user.id, username: user.username, role: user.role },
    });
  } catch (err) {
    if (err instanceof DuplicateUsernameError) {
      res.status(400).json({ detail: err.message });
      return;
    }
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка регистрации' });
  }
});

authRouter.post('/login', async (req: Request, res: Response) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const totpInput = req.body?.totp_code ? String(req.body.totp_code).trim() : '';
  const ip = getClientIp(req);

  const userBlocked = await rateLimitCheckDistributed(`login:${username}`);
  const ipBlocked = await rateLimitCheckDistributed(`login_ip:${ip}`, RATE_LIMIT_IP_MAX_ATTEMPTS);
  if (userBlocked || ipBlocked) {
    logSecurityEvent('bruteforce_blocked', `username=${username}`, null, ip);
    res.status(429).json({ detail: 'Слишком много попыток входа. Подождите минуту.' });
    return;
  }

  let user = await fetchUserByUsernameFromDb(username);
  if (!user) {
    const userId = db.usersByUsername.get(username);
    user = (userId ? db.users.get(userId) : undefined) ?? null;
  }

  if (!user || !(await verifyPasswordAsync(password, user.password_hash, user.salt))) {
    logSecurityEvent('failed_login', `username=${username}`, user?.id || null, ip);
    res.status(401).json({ detail: 'Неверное имя пользователя или пароль' });
    return;
  }

  if (!user.is_active) {
    res.status(403).json({ detail: 'Учетная запись заблокирована' });
    return;
  }

  if (user.two_factor_enabled) {
    if (!user.two_factor_secret || !totpInput || !verifyTotp(user.two_factor_secret, totpInput)) {
      logSecurityEvent('failed_2fa', `username=${username}`, user.id, ip);
      res.status(401).json({ detail: 'Требуется корректный 2FA-код', two_factor_required: true });
      return;
    }
  }

  const client = getRedisClient();
  if (client) {
    try {
      const revokedRaw = await client.get(getUserRevokedAfterCacheKey(user.id));
      if (revokedRaw !== null) {
        const revokedAfter = Number(revokedRaw);
        if (Number.isFinite(revokedAfter)) {
          cacheSet(getUserRevokedAfterCacheKey(user.id), revokedAfter, SESSION_TTL_MINUTES * 60);
        }
      }
    } catch {
      // Non-fatal
    }
  }

  try {
    const ua = String(req.headers['user-agent'] || '');
    const now = nowIso();
    const updatedUser: UserRecord = { ...user, last_login_at: now };
    await persistUserAsync(updatedUser);
    const token = await createSessionAsync(user.id, ip, ua);

    rateLimitReset(`login:${username}`);
    setSessionCookie(req, res, token);
    user.last_login_at = now;
    setPresenceRecord(user.id, true, now);
    schedulePersistenceFlush(true);
    logAction(user.id, 'login', '', ip);

    res.json({
      token,
      user: { id: user.id, username: user.username, role: user.role },
    });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Ошибка создания сессии' });
  }
});

authRouter.post('/logout', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  if (req.bearerToken) {
    const th = tokenHash(req.bearerToken);
    await destroySessionAsync(req.bearerToken);
    disconnectRealtimeSessions({ userId, tokenHash: th, reason: 'logout', broadcast: true });
  }
  const now = Date.now();
  const hasOtherSessions = Array.from(db.sessions.values()).some(
    (s) => s.user_id === userId && s.expires_at > now
  );
  if (!hasOtherSessions) {
    setPresenceRecord(userId, false, nowIso());
  }
  clearSessionCookie(req, res);
  schedulePersistenceFlush();
  logAction(userId, 'logout', '', getClientIp(req));
  res.json({ message: 'Выход выполнен успешно' });
});

function formatUserMePayload(user: UserRecord) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    email: user.email,
    phone: user.phone,
    display_name: user.display_name,
    avatar_path: user.avatar_path || null,
    bio: user.bio,
    theme: user.theme,
    privacy_show_email: user.privacy_show_email,
    privacy_show_phone: user.privacy_show_phone,
    privacy_online_visible: user.privacy_online_visible,
    notify_enabled: user.notify_enabled,
    notify_push: user.notify_push,
    notify_email: user.notify_email,
    two_factor_enabled: user.two_factor_enabled,
    can_claim_admin: !hasAnyAdmin() && (Boolean(process.env.KRUG_ADMIN_PASSWORD) || user.id === 1),
    created_at: user.created_at,
    last_login_at: user.last_login_at,
  };
}

authRouter.get('/session', async (req: Request, res: Response) => {
  const authHeader = req.headers.authorization || '';
  let token = '';
  let source: 'bearer' | 'cookie' = 'bearer';

  if (authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
    source = 'bearer';
  } else {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[COOKIE_NAME]) {
      token = cookies[COOKIE_NAME];
      source = 'cookie';
    }
  }

  if (!isSafeSessionToken(token)) {
    res.json({ authenticated: false, user: null });
    return;
  }

  let userId = await validateSessionAsync(token);
  if (userId === null && source === 'bearer' && token.split('.').length === 3) {
    try {
      const decoded = await adminAuth.verifyIdToken(token);
      const fbUser = await upsertFirebaseUser(
        decoded.uid,
        decoded.email || `${decoded.uid}@firebase.local`,
        typeof decoded.name === 'string' ? decoded.name : null,
        'google'
      );
      if (fbUser.is_active) {
        await ensureWelcomeChatForUserAsync(fbUser.id);
        userId = fbUser.id;
      }
    } catch {
      userId = null;
    }
  }

  const user = userId !== null ? db.users.get(userId) : undefined;
  if (!user || !user.is_active) {
    res.json({ authenticated: false, user: null });
    return;
  }
  res.json({ authenticated: true, user: formatUserMePayload(user) });
});

authRouter.get('/me', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const user = req.userId ? db.users.get(req.userId) : undefined;
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  res.json(formatUserMePayload(user));
});

authRouter.post('/claim-admin', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const user = req.userId ? db.users.get(req.userId) : undefined;
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  const envPasscode = process.env.KRUG_ADMIN_PASSWORD || '';
  const providedPasscode = String(req.body?.passcode || '');

  if (envPasscode) {
    if (
      providedPasscode.length !== envPasscode.length ||
      !crypto.timingSafeEqual(Buffer.from(providedPasscode), Buffer.from(envPasscode))
    ) {
      logSecurityEvent('failed_admin_claim', 'invalid_passcode', user.id, getClientIp(req));
      res.status(403).json({ detail: 'Неверный пароль администратора' });
      return;
    }
  } else {
    if (hasAnyAdmin()) {
      res.status(403).json({ detail: 'Администратор уже назначен' });
      return;
    }
    const isProduction = process.env['NODE_ENV'] === 'production';
    const firstChat = db.chats.get(1);
    const isFirstChatCreator = Boolean(firstChat && firstChat.created_by === user.id);
    const allowedInBootstrap = isProduction
      ? db.users.size === 1 && user.id === 1
      : db.users.size === 1 ||
        (db.users.size <= 2 && (user.id === 1 || isFirstChatCreator));
    if (!allowedInBootstrap) {
      logSecurityEvent('failed_admin_claim', 'non_empty_store_without_password', user.id, getClientIp(req));
      res.status(403).json({ detail: 'Для получения прав администратора задайте KRUG_ADMIN_PASSWORD' });
      return;
    }
    console.warn(`[krug][security] /auth/claim-admin executed without KRUG_ADMIN_PASSWORD by user #${user.id} (${user.username})`);
    logSecurityEvent('admin_claimed_without_password', `username=${user.username}`, user.id, getClientIp(req));
  }

  try {
    const updated: UserRecord = { ...user, role: 'admin' };
    await persistUserAsync(updated);
    user.role = 'admin';
    schedulePersistenceFlush(true);
    logAction(user.id, 'admin_claimed', `username=${user.username}`, getClientIp(req));
    res.json({ message: 'Права администратора назначены', role: user.role });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Ошибка сохранения прав администратора' });
  }
});

authRouter.get('/sessions', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const now = Date.now();
  const list = Array.from(db.sessions.values())
    .filter((s) => s.user_id === req.userId && s.expires_at > now)
    .sort((a, b) => b.id - a.id)
    .map((s) => ({
      id: s.id,
      created_at: s.created_at,
      expires_at: new Date(s.expires_at).toISOString(),
      ip_address: s.ip_address,
      user_agent: s.user_agent,
    }));
  res.json({ sessions: list });
});

authRouter.delete('/sessions/:session_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const sessionId = Number(req.params.session_id);
  const session = db.sessions.get(sessionId);
  if (!session) {
    res.status(404).json({ detail: 'Сессия не найдена' });
    return;
  }
  if (session.user_id !== req.userId) {
    res.status(403).json({ detail: 'Чужая сессия' });
    return;
  }
  try {
    await deleteSessionInDbAsync(session.token_hash);
    db.sessions.delete(sessionId);
    db.sessionsByTokenHash.delete(session.token_hash);
    await redis.del(getSessionCacheKey(session.token_hash));
    disconnectRealtimeSessions({
      userId: req.userId!,
      tokenHash: session.token_hash,
      reason: 'session_revoked',
      broadcast: true,
    });
    schedulePersistenceFlush();
    logAction(req.userId!, 'revoke_session', `session_id=${sessionId}`, getClientIp(req));
    res.json({ message: 'Сессия завершена' });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Ошибка завершения сессии' });
  }
});

authRouter.post('/2fa/setup', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const user = db.users.get(req.userId!);
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  try {
    const secret = generateTotpSecret();
    const updated: UserRecord = { ...user, two_factor_secret: secret };
    await persistUserAsync(updated);
    user.two_factor_secret = secret;
    schedulePersistenceFlush();
    res.json({
      secret,
      otpauth: `otpauth://totp/Krug:${encodeURIComponent(user.username)}?secret=${secret}&issuer=Krug`,
    });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Ошибка настройки 2FA' });
  }
});

authRouter.post('/2fa/enable', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const user = db.users.get(req.userId!);
  if (!user || !user.two_factor_secret) {
    res.status(400).json({ detail: 'Сначала запросите секрет 2FA' });
    return;
  }
  const code = String(req.query.code || req.body?.code || '').trim();
  if (!verifyTotp(user.two_factor_secret, code)) {
    res.status(400).json({ detail: 'Неверный код подтверждения' });
    return;
  }
  try {
    const updated: UserRecord = { ...user, two_factor_enabled: 1 };
    await persistUserAsync(updated);
    user.two_factor_enabled = 1;
    schedulePersistenceFlush(true);
    logAction(user.id, '2fa_enabled', '', getClientIp(req));
    res.json({ message: 'Двухфакторная аутентификация включена' });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Ошибка включения 2FA' });
  }
});

authRouter.post('/2fa/disable', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const user = db.users.get(req.userId!);
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  if (user.two_factor_enabled) {
    const password = String(req.body?.password || '');
    const code = String(req.query.code || req.body?.code || '').trim();
    const passwordOk = password ? await verifyPasswordAsync(password, user.password_hash, user.salt) : false;
    const totpOk = code && user.two_factor_secret ? verifyTotp(user.two_factor_secret, code) : false;
    if (!passwordOk && !totpOk) {
      logSecurityEvent('failed_2fa_disable', `username=${user.username}`, user.id, getClientIp(req));
      res.status(403).json({ detail: 'Для отключения 2FA подтвердите пароль или текущий 6-значный код' });
      return;
    }
  }
  try {
    const updated: UserRecord = { ...user, two_factor_enabled: 0, two_factor_secret: null };
    await persistUserAsync(updated);
    user.two_factor_enabled = 0;
    user.two_factor_secret = null;
    schedulePersistenceFlush(true);
    logAction(user.id, '2fa_disabled', '', getClientIp(req));
    res.json({ message: 'Двухфакторная аутентификация отключена' });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Ошибка отключения 2FA' });
  }
});

authRouter.get('/csrf-token', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const token = crypto.randomBytes(24).toString('base64url');
  await redis.set(makeKey('csrf', String(req.userId)), token, SESSION_TTL_MINUTES * 60);
  res.json({ csrf_token: token });
});

authRouter.post('/realtime-ticket', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const token = req.bearerToken || '';
  const th = token ? tokenHash(token) : '';
  const isSession = Boolean(token && (await validateSessionAsync(token)) !== null);
  const ticketPayload = await createRealtimeTicketAsync(req.userId!, th, isSession);
  res.setHeader('Cache-Control', 'no-store');
  res.json(ticketPayload);
});
