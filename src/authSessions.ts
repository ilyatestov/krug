import { db } from './store.ts';
import { cacheDelete, cacheGet, cacheSet, getRedisClient, makeKey, redis } from './cache.ts';
import {
  createSessionRecordAsync,
  deleteSessionInDb,
  deleteSessionInDbAsync,
  deleteUserSessionsInDb,
  deleteUserSessionsInDbAsync,
  fetchUserByIdFromDb,
} from './db/repository.ts';
import { disconnectRealtimeSessions } from './ws.ts';
import { generateToken, timingSafeEqualStr, tokenHash } from './authCrypto.ts';
import { isSafeSessionToken, SESSION_TTL_MINUTES } from './authHttp.ts';

const REALTIME_TICKET_TTL_SECONDS = 30;

export function getSessionCacheKey(tokenHashValue: string): string {
  return makeKey('session', tokenHashValue);
}

export function getUserRevokedAfterCacheKey(userId: number): string {
  return makeKey('user_revoked_after', String(userId));
}

function getRealtimeTicketCacheKey(ticketHash: string): string {
  return makeKey('rt_ticket', ticketHash);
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
