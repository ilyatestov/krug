import crypto from 'node:crypto';
import { Router, type Request, type Response, type NextFunction } from 'express';
import {
  db,
  nowIso,
  setPresenceRecord,
  type UserRecord,
} from './store.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { cacheSet, getRedisClient, makeKey, redis } from './cache.ts';
import {
  deleteSessionInDbAsync,
  DatabasePersistenceError,
  DuplicateUsernameError,
  ensureWelcomeChatForUserAsync,
  ensureWelcomeChatStandalone,
  fetchUserByUsernameFromDb,
  persistUserAsync,
  registerUserWithWelcomeChatAsync,
  upsertFirebaseUser,
} from './db/repository.ts';
import { disconnectRealtimeSessions } from './ws.ts';
import { adminAuth } from './lib/firebase-admin.ts';
import { logAction, logSecurityEvent } from './logging.ts';
import {
  parsePositiveInt,
  sanitizeText,
  validateEmail,
  validatePasswordStrength,
  validateUsername,
} from './validation.ts';
import {
  generateSalt,
  generateTotpSecret,
  hashPassword,
  hashPasswordAsync,
  tokenHash,
  totpCode,
  verifyPassword,
  verifyPasswordAsync,
  verifyTotp,
} from './authCrypto.ts';
import {
  clearSessionCookie,
  COOKIE_NAME,
  getClientIp,
  isSameOriginMutationAllowed,
  isSafeSessionToken,
  parseCookies,
  SESSION_TTL_MINUTES,
  setSessionCookie,
  type AuthenticatedRequest,
} from './authHttp.ts';
import {
  globalRateLimiter,
  RATE_LIMIT_IP_MAX_ATTEMPTS,
  rateLimitCheckDistributed,
  rateLimitReset,
} from './authRateLimit.ts';
import {
  consumeRealtimeTicketAsync,
  createRealtimeTicketAsync,
  createSession,
  createSessionAsync,
  destroySession,
  destroySessionAsync,
  destroyUserSessions,
  destroyUserSessionsAsync,
  getSessionCacheKey,
  getUserRevokedAfterCacheKey,
  invalidateLocalSessionByHash,
  invalidateLocalUserSessions,
  pruneExpiredSessions,
  revokeSessionRecordByIdAsync,
  startSessionCleanupScheduler,
  stopSessionCleanupScheduler,
  validateSession,
  validateSessionAsync,
  verifyCsrfToken,
  verifyCsrfTokenAsync,
} from './authSessions.ts';

export { sanitizeText, validateUsername, validatePasswordStrength, validateEmail, parsePositiveInt };
export {
  hashPassword,
  verifyPassword,
  hashPasswordAsync,
  verifyPasswordAsync,
  tokenHash,
  generateTotpSecret,
  totpCode,
  verifyTotp,
  getClientIp,
  globalRateLimiter,
  isSafeSessionToken,
  parseCookies,
  setSessionCookie,
  createRealtimeTicketAsync,
  consumeRealtimeTicketAsync,
  createSession,
  createSessionAsync,
  startSessionCleanupScheduler,
  stopSessionCleanupScheduler,
  pruneExpiredSessions,
  validateSession,
  invalidateLocalSessionByHash,
  invalidateLocalUserSessions,
  validateSessionAsync,
  destroySession,
  destroySessionAsync,
  destroyUserSessions,
  destroyUserSessionsAsync,
  revokeSessionRecordByIdAsync,
  verifyCsrfToken,
  verifyCsrfTokenAsync,
  type AuthenticatedRequest,
};

export const authRouter = Router();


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
