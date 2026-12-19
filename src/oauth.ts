import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import {
  createSessionAsync,
  ensureWelcomeChatForUserAsync,
  getClientIp,
  requireUser,
  setSessionCookie,
  type AuthenticatedRequest,
} from './auth.ts';
import { cacheDelete, cacheGet, cacheSet, makeKey } from './cache.ts';
import { DatabasePersistenceError, persistUserAsync, upsertFirebaseUser } from './db/repository.ts';
import { adminAuth, firebaseConfig } from './lib/firebase-admin.ts';
import { logAction, logSecurityEvent } from './logging.ts';
import { db, nowIso, setPresenceRecord } from './store.ts';

export const oauthRouter = Router();

interface OAuthStatePayload {
  provider: string;
  linkUserId: number | null;
  nonce: string;
  createdAt: number;
}

function isConfiguredCredential(raw: string | undefined, minLength = 6): boolean {
  const val = String(raw || '').trim();
  return val.length >= minLength;
}

function isHttpUrl(raw: string | undefined): boolean {
  return /^https?:\/\/[^/\s]+/i.test(String(raw || '').trim());
}

export function resolveOAuthBaseOrigin(req: Request): string {
  const appUrlRaw = String(process.env['APP_URL'] || '').trim();
  if (/^https?:\/\/[^/\s]+/i.test(appUrlRaw)) {
    return appUrlRaw.replace(/\/+$/, '');
  }
  const proto = req.protocol === 'https' ? 'https' : 'http';
  const rawHost = String(req.get('host') || '').trim();
  const safeHost = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(rawHost) ? rawHost : 'localhost:3000';
  return `${proto}://${safeHost}`;
}

function getOAuthProvidersConfig() {
  const githubClientId = String(process.env['KRUG_GITHUB_CLIENT_ID'] || '').trim();
  const githubClientSecret = String(process.env['KRUG_GITHUB_CLIENT_SECRET'] || '').trim();
  const oidcClientId = String(process.env['KRUG_OIDC_CLIENT_ID'] || '').trim();
  const oidcClientSecret = String(process.env['KRUG_OIDC_CLIENT_SECRET'] || '').trim();
  const oidcAuthUrl = String(process.env['KRUG_OIDC_AUTH_URL'] || '').trim();
  const oidcTokenUrl = String(process.env['KRUG_OIDC_TOKEN_URL'] || '').trim();
  const oidcUserUrl = String(process.env['KRUG_OIDC_USERINFO_URL'] || '').trim();

  return {
    google: {
      enabled: Boolean(firebaseConfig.projectId && firebaseConfig.apiKey),
      mode: 'firebase',
    },
    github: {
      enabled: isConfiguredCredential(githubClientId, 6) && isConfiguredCredential(githubClientSecret, 6),
      clientId: githubClientId,
      authorizeUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      userUrl: 'https://api.github.com/user',
      scope: 'read:user user:email',
    },
    oidc: {
      enabled: Boolean(
        isConfiguredCredential(oidcClientId, 4) &&
          isConfiguredCredential(oidcClientSecret, 4) &&
          isHttpUrl(oidcAuthUrl) &&
          isHttpUrl(oidcTokenUrl) &&
          isHttpUrl(oidcUserUrl)
      ),
      clientId: oidcClientId,
      authorizeUrl: oidcAuthUrl,
      tokenUrl: oidcTokenUrl,
      userUrl: oidcUserUrl,
      scope: 'openid email profile',
    },
  };
}

export function issueOAuthState(provider: string, linkUserId: number | null = null): string {
  const state = crypto.randomBytes(24).toString('base64url');
  const key = makeKey('oauth_state', state);
  const payload: OAuthStatePayload = {
    provider,
    linkUserId,
    nonce: crypto.randomBytes(12).toString('hex'),
    createdAt: Date.now(),
  };
  cacheSet(key, payload, 300);
  return state;
}

export function consumeOAuthState(provider: string, state: string): OAuthStatePayload | null {
  if (!state || state.length < 16) return null;
  const key = makeKey('oauth_state', state);
  const stored = cacheGet<OAuthStatePayload>(key);
  if (!stored) return null;
  cacheDelete(key); // Single-use anti-replay
  if (stored.provider !== provider) return null;
  return stored;
}

oauthRouter.get('/firebase-config', (_req: Request, res: Response) => {
  res.json({
    apiKey: firebaseConfig.apiKey,
    authDomain: firebaseConfig.authDomain,
    projectId: firebaseConfig.projectId,
    appId: firebaseConfig.appId,
    storageBucket: firebaseConfig.storageBucket,
    messagingSenderId: firebaseConfig.messagingSenderId,
  });
});

oauthRouter.post('/firebase', async (req: Request, res: Response) => {
  const authHeader = req.headers.authorization || '';
  const rawToken =
    (authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '') ||
    String(req.body?.idToken || '').trim();

  if (!rawToken) {
    res.status(401).json({ detail: 'Требуется Firebase ID token' });
    return;
  }

  try {
    const decoded = await adminAuth.verifyIdToken(rawToken);
    const email = decoded.email || `${decoded.uid}@firebase.local`;
    const displayName = typeof decoded.name === 'string' ? decoded.name : null;

    const user = await upsertFirebaseUser(decoded.uid, email, displayName, 'google');
    if (!user.is_active) {
      res.status(403).json({ detail: 'Учетная запись заблокирована' });
      return;
    }

    await ensureWelcomeChatForUserAsync(user.id);
    const ip = getClientIp(req);
    const ua = String(req.headers['user-agent'] || '');
    const sessionToken = await createSessionAsync(user.id, ip, ua);
    setSessionCookie(req, res, sessionToken);

    setPresenceRecord(user.id, true, nowIso());
    logAction(user.id, 'oauth_firebase_login', `uid=${decoded.uid}`, ip);

    res.json({
      token: sessionToken,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        email: user.email,
        display_name: user.display_name,
      },
    });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    logSecurityEvent('failed_firebase_oauth', err instanceof Error ? err.message : 'invalid_token', null, getClientIp(req));
    res.status(401).json({ detail: 'Недействительный Firebase ID token' });
  }
});

oauthRouter.get('/oauth/providers', (_req: Request, res: Response) => {
  const cfg = getOAuthProvidersConfig();
  res.json({
    providers: [
      { id: 'google', name: 'Google (Firebase Auth)', enabled: cfg.google.enabled },
      { id: 'github', name: 'GitHub OAuth 2.0', enabled: cfg.github.enabled },
      { id: 'oidc', name: 'Корпоративный OIDC', enabled: cfg.oidc.enabled },
    ],
  });
});

oauthRouter.get('/oauth/:provider/start', (req: Request, res: Response) => {
  const provider = String(req.params.provider || '').toLowerCase();
  const cfg = getOAuthProvidersConfig();
  if (provider !== 'github' && provider !== 'oidc') {
    res.status(400).json({ detail: 'Поддерживаются провайдеры github и oidc (для Google используйте Firebase Sign-In)' });
    return;
  }
  const p = cfg[provider];
  const state = issueOAuthState(provider, null);
  const baseOrigin = resolveOAuthBaseOrigin(req);
  const redirectUri = `${baseOrigin}/auth/oauth/${provider}/callback`;

  if (!p.enabled) {
    res.json({
      provider,
      configured: false,
      state,
      redirect_uri: redirectUri,
      detail: `Провайдер ${provider} не настроен (укажите CLIENT_ID и CLIENT_SECRET в переменных окружения)`,
    });
    return;
  }

  const url = new URL(p.authorizeUrl);
  url.searchParams.set('client_id', p.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', p.scope);
  url.searchParams.set('state', state);

  if (req.query.redirect === '1') {
    res.redirect(url.toString());
    return;
  }
  res.json({ provider, configured: true, state, authorize_url: url.toString(), redirect_uri: redirectUri });
});

oauthRouter.post('/oauth/link/state', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const provider = String(req.body?.provider || 'oidc').toLowerCase();
  const state = issueOAuthState(provider, req.userId!);
  res.json({ provider, state });
});

async function handleOAuthCallback(req: Request, res: Response): Promise<void> {
  const provider = String(req.params.provider || '').toLowerCase();
  const state = String(req.query.state || req.body?.state || '');
  const code = String(req.query.code || req.body?.code || '');

  const stateData = consumeOAuthState(provider, state);
  if (!stateData) {
    logSecurityEvent('oauth_csrf_state_invalid', `provider=${provider}`, null, getClientIp(req));
    res.status(400).json({ detail: 'CSRF проверка OAuth state не пройдена или токен уже использован' });
    return;
  }

  if (!code) {
    res.status(400).json({ detail: 'Отсутствует authorization code' });
    return;
  }

  const cfg = getOAuthProvidersConfig();
  if (provider !== 'github' && provider !== 'oidc') {
    res.status(400).json({ detail: 'Неподдерживаемый провайдер' });
    return;
  }
  const p = cfg[provider];
  if (!p.enabled) {
    res.status(503).json({ detail: `Провайдер ${provider} не настроен на сервере` });
    return;
  }

  const clientSecret =
    provider === 'github'
      ? process.env['KRUG_GITHUB_CLIENT_SECRET'] || ''
      : process.env['KRUG_OIDC_CLIENT_SECRET'] || '';

  const baseOrigin = resolveOAuthBaseOrigin(req);
  const redirectUri = `${baseOrigin}/auth/oauth/${provider}/callback`;

  try {
    const tokenRes = await fetch(p.tokenUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: p.clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (!tokenRes.ok) {
      res.status(401).json({ detail: 'Ошибка обмена OAuth кода на токен' });
      return;
    }
    const tokenData = (await tokenRes.json()) as { access_token?: string };
    if (!tokenData.access_token) {
      res.status(401).json({ detail: 'Провайдер не вернул access_token' });
      return;
    }

    const userRes = await fetch(p.userUrl, {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: 'application/json',
        'User-Agent': 'Krug-Chat',
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!userRes.ok) {
      res.status(401).json({ detail: 'Не удалось получить профиль пользователя OAuth' });
      return;
    }
    const profile = (await userRes.json()) as {
      id?: string | number;
      sub?: string;
      email?: string;
      login?: string;
      name?: string;
    };
    const subject = String(profile.sub || profile.id || '');
    if (!subject) {
      res.status(400).json({ detail: 'Провайдер не вернул идентификатор субъекта' });
      return;
    }

    if (stateData.linkUserId) {
      const existing = db.users.get(stateData.linkUserId);
      if (!existing) {
        res.status(404).json({ detail: 'Пользователь для привязки не найден' });
        return;
      }
      const nextEmail = !existing.email && profile.email ? profile.email : existing.email;
      const nextDisplayName =
        !existing.display_name && (profile.name || profile.login)
          ? profile.name || profile.login || null
          : existing.display_name;
      await persistUserAsync(
        { ...existing, email: nextEmail, display_name: nextDisplayName },
        { oauthProvider: provider, oauthSubject: subject }
      );
      existing.email = nextEmail;
      existing.display_name = nextDisplayName;
      logAction(existing.id, 'oauth_account_linked', `provider=${provider} sub=${subject}`, getClientIp(req));
      res.json({ message: 'Внешний аккаунт привязан', provider, subject });
      return;
    }

    const email = profile.email || `${provider}_${subject}@oauth.local`;
    const user = await upsertFirebaseUser(`${provider}:${subject}`, email, profile.name || profile.login || null, provider);
    await ensureWelcomeChatForUserAsync(user.id);
    const clientIp = getClientIp(req);
    const token = await createSessionAsync(user.id, clientIp, String(req.headers['user-agent'] || ''));
    setSessionCookie(req, res, token);
    logAction(user.id, 'oauth_login', `provider=${provider}`, clientIp);
    const acceptsHtml =
      req.method === 'GET' &&
      req.query.format !== 'json' &&
      String(req.headers.accept || '').includes('text/html');
    if (acceptsHtml) {
      res.redirect(302, '/');
      return;
    }
    res.json({ token, user: { id: user.id, username: user.username, role: user.role } });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(502).json({ detail: err instanceof Error ? err.message : 'Ошибка связи с OAuth провайдером' });
  }
}

oauthRouter.get('/oauth/:provider/callback', handleOAuthCallback);
oauthRouter.post('/oauth/:provider/callback', handleOAuthCallback);

oauthRouter.post('/oauth/link', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const provider = String(req.body?.provider || '').trim().toLowerCase();
  const state = String(req.body?.state || '').trim();
  const subject = String(req.body?.subject || '').trim();
  if (!provider || !subject) {
    res.status(400).json({ detail: 'Укажите provider и subject' });
    return;
  }
  const stateData = consumeOAuthState(provider, state);
  if (!stateData || (stateData.linkUserId !== null && stateData.linkUserId !== req.userId)) {
    logSecurityEvent('oauth_link_csrf_invalid', `provider=${provider}`, req.userId!, getClientIp(req));
    res.status(400).json({ detail: 'Недействительный или просроченный CSRF state' });
    return;
  }

  const user = db.users.get(req.userId!);
  if (!user) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  try {
    await persistUserAsync(user, { oauthProvider: provider, oauthSubject: subject });
    logAction(user.id, 'oauth_account_linked', `provider=${provider} sub=${subject}`, getClientIp(req));
    res.json({ message: 'Аккаунт успешно привязан', provider, subject });
  } catch (err) {
    if (err instanceof DatabasePersistenceError) {
      res.status(err.statusCode).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Ошибка привязки внешнего аккаунта' });
  }
});
