import crypto from 'node:crypto';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { db, nowIso, type UserRecord } from './store.ts';
import { cacheDelete, cacheGet, cacheSet, makeKey } from './cache.ts';

export const authRouter = Router();

const SESSION_TTL_MINUTES = Number(process.env.KRUG_JWT_EXPIRE_MINUTES || 30);
const RATE_LIMIT_WINDOW = 60;
const RATE_LIMIT_MAX_ATTEMPTS = 5;
const PASSWORD_MIN_LENGTH = 6;

const XSS_PATTERN = /<\s*script|javascript\s*:|on\w+\s*=/i;
const USERNAME_PATTERN = /^[A-Za-z0-9_.-]{3,32}$/;

export interface AuthenticatedRequest extends Request {
  userId?: number;
  bearerToken?: string;
}

export function sanitizeText(value: string): string {
  if (XSS_PATTERN.test(value)) {
    throw new Error('Текст содержит недопустимые HTML/JS конструкции');
  }
  return value.trim();
}

export function validateUsername(username: string): string {
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error('Имя пользователя: 3-32 символа, только латиница, цифры, . _ -');
  }
  return username;
}

export function validatePasswordStrength(password: string): string {
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw new Error(`Пароль должен быть не короче ${PASSWORD_MIN_LENGTH} символов`);
  }
  return password;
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

function generateToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function generateSalt(): string {
  return crypto.randomBytes(32).toString('hex');
}

function tokenHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

interface RateLimitRecord {
  count: number;
  firstSeen: number;
}

function rateLimitCheck(identifier: string): boolean {
  const key = makeKey('ratelimit', identifier);
  const record = cacheGet<RateLimitRecord>(key);
  const now = Date.now() / 1000;
  if (!record) {
    cacheSet(key, { count: 1, firstSeen: now }, RATE_LIMIT_WINDOW);
    return false;
  }
  if (record.count >= RATE_LIMIT_MAX_ATTEMPTS) {
    return true;
  }
  record.count += 1;
  const ttl = Math.max(1, Math.floor(RATE_LIMIT_WINDOW - (now - record.firstSeen)));
  cacheSet(key, record, ttl);
  return false;
}

function rateLimitReset(identifier: string): void {
  cacheDelete(makeKey('ratelimit', identifier));
}

export function createSession(userId: number, ipAddress = '', userAgent = ''): string {
  const token = generateToken();
  const th = tokenHash(token);
  const expiresAt = Date.now() + SESSION_TTL_MINUTES * 60 * 1000;
  const id = ++db.seq.session;

  db.sessions.set(id, {
    id,
    user_id: userId,
    token_hash: th,
    created_at: nowIso(),
    expires_at: expiresAt,
    ip_address: ipAddress,
    user_agent: userAgent.slice(0, 200),
  });
  db.sessionsByTokenHash.set(th, id);

  cacheSet(makeKey('session', th), { user_id: userId, expires_at: expiresAt }, SESSION_TTL_MINUTES * 60);
  return token;
}

export function validateSession(token: string): number | null {
  if (!token) return null;
  const th = tokenHash(token);
  const cached = cacheGet<{ user_id: number; expires_at: number }>(makeKey('session', th));
  if (cached && cached.expires_at > Date.now()) {
    return cached.user_id;
  }

  const sessionId = db.sessionsByTokenHash.get(th);
  if (!sessionId) return null;
  const session = db.sessions.get(sessionId);
  if (!session || session.expires_at <= Date.now()) {
    if (session) {
      db.sessions.delete(sessionId);
      db.sessionsByTokenHash.delete(th);
    }
    return null;
  }

  cacheSet(
    makeKey('session', th),
    { user_id: session.user_id, expires_at: session.expires_at },
    SESSION_TTL_MINUTES * 60
  );
  return session.user_id;
}

export function destroySession(token: string): boolean {
  const th = tokenHash(token);
  cacheDelete(makeKey('session', th));
  const sessionId = db.sessionsByTokenHash.get(th);
  if (!sessionId) return false;
  db.sessionsByTokenHash.delete(th);
  return db.sessions.delete(sessionId);
}

export function requireUser(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    res.status(401).json({ detail: 'Требуется авторизация' });
    return;
  }
  const token = authHeader.slice(7).trim();
  const userId = validateSession(token);
  if (userId === null) {
    res.status(401).json({ detail: 'Недействительный токен' });
    return;
  }
  req.userId = userId;
  req.bearerToken = token;
  next();
}

export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  requireUser(req, res, () => {
    const user = req.userId ? db.users.get(req.userId) : undefined;
    if (!user || user.role !== 'admin') {
      res.status(403).json({ detail: 'Требуются права администратора' });
      return;
    }
    next();
  });
}

function ensureWelcomeChatForUser(userId: number): void {
  if (db.chats.size === 0) {
    const chatId = ++db.seq.chat;
    const now = nowIso();
    db.chats.set(chatId, {
      id: chatId,
      kind: 'group',
      title: 'Общий круг',
      description: 'Общий чат сообщества Круг',
      topic: 'Добро пожаловать',
      is_private: 0,
      is_archived: 0,
      created_by: userId,
      created_at: now,
      updated_at: now,
    });
    db.chatMembers.push({
      chat_id: chatId,
      user_id: userId,
      role: 'owner',
      joined_at: now,
      last_read_at: null,
    });
    const msgId = ++db.seq.message;
    db.messages.set(msgId, {
      id: msgId,
      chat_id: chatId,
      sender_id: userId,
      body: 'Добро пожаловать в чат «Общий круг»!',
      msg_type: 'text',
      file_id: null,
      reply_to: null,
      created_at: now,
      edited_at: null,
      read_at: null,
      delivered_at: now,
      is_deleted: 0,
      deleted_by: null,
    });
  } else {
    const firstChat = db.chats.values().next().value;
    if (firstChat && !db.chatMembers.some((m) => m.chat_id === firstChat.id && m.user_id === userId)) {
      db.chatMembers.push({
        chat_id: firstChat.id,
        user_id: userId,
        role: 'member',
        joined_at: nowIso(),
        last_read_at: null,
      });
    }
  }
}

authRouter.post('/register', (req: Request, res: Response) => {
  try {
    const username = validateUsername(sanitizeText(String(req.body?.username || '')));
    const password = validatePasswordStrength(String(req.body?.password || ''));
    const email = req.body?.email ? String(req.body.email) : null;

    if (db.usersByUsername.has(username)) {
      res.status(400).json({ detail: 'Пользователь с таким именем уже существует' });
      return;
    }

    const salt = generateSalt();
    const passwordHash = hashPassword(password, salt);
    const id = ++db.seq.user;
    const now = nowIso();
    const user: UserRecord = {
      id,
      username,
      password_hash: passwordHash,
      salt,
      role: 'member',
      display_name: null,
      avatar_path: null,
      bio: null,
      email,
      phone: null,
      privacy_show_email: 0,
      privacy_show_phone: 0,
      privacy_online_visible: 1,
      theme: 'light',
      notify_enabled: 1,
      notify_push: 1,
      notify_email: 0,
      created_at: now,
      last_login_at: null,
      is_active: 1,
    };
    db.users.set(id, user);
    db.usersByUsername.set(username, id);
    ensureWelcomeChatForUser(id);

    res.json({
      message: 'Пользователь успешно зарегистрирован',
      user: { id, username, role: user.role },
    });
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка регистрации' });
  }
});

authRouter.post('/login', (req: Request, res: Response) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');

  if (rateLimitCheck(username)) {
    res.status(429).json({ detail: 'Слишком много попыток входа. Подождите минуту.' });
    return;
  }

  const userId = db.usersByUsername.get(username);
  const user = userId ? db.users.get(userId) : undefined;

  if (!user || !verifyPassword(password, user.password_hash, user.salt)) {
    res.status(401).json({ detail: 'Неверное имя пользователя или пароль' });
    return;
  }

  if (!user.is_active) {
    res.status(403).json({ detail: 'Учетная запись заблокирована' });
    return;
  }

  rateLimitReset(username);
  const ip = req.ip || '';
  const ua = String(req.headers['user-agent'] || '');
  const token = createSession(user.id, ip, ua);

  const now = nowIso();
  user.last_login_at = now;
  db.presence.set(user.id, { user_id: user.id, is_online: 1, last_seen_at: now });

  res.json({
    token,
    user: { id: user.id, username: user.username, role: user.role },
  });
});

authRouter.post('/logout', requireUser, (req: AuthenticatedRequest, res: Response) => {
  if (req.bearerToken) {
    destroySession(req.bearerToken);
  }
  res.json({ message: 'Выход выполнен успешно' });
});

authRouter.get('/me', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const user = req.userId ? db.users.get(req.userId) : undefined;
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  res.json({
    id: user.id,
    username: user.username,
    role: user.role,
    email: user.email,
    display_name: user.display_name,
    bio: user.bio,
    theme: user.theme,
    two_factor_enabled: 0,
    created_at: user.created_at,
    last_login_at: user.last_login_at,
  });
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

authRouter.delete('/sessions/:session_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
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
  db.sessions.delete(sessionId);
  db.sessionsByTokenHash.delete(session.token_hash);
  cacheDelete(makeKey('session', session.token_hash));
  res.json({ message: 'Сессия завершена' });
});

authRouter.get('/csrf-token', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const token = crypto.randomBytes(24).toString('base64url');
  cacheSet(makeKey('csrf', String(req.userId)), token, SESSION_TTL_MINUTES * 60);
  res.json({ csrf_token: token });
});

authRouter.post('/2fa/setup', requireUser, (_req: Request, res: Response) => {
  res.status(501).json({ error: 'Not yet migrated' });
});

authRouter.post('/2fa/enable', requireUser, (_req: Request, res: Response) => {
  res.status(501).json({ error: 'Not yet migrated' });
});
