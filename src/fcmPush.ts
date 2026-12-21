import { Router, type Response } from 'express';
import { requireUser, type AuthenticatedRequest } from './auth.ts';
import { logAction } from './logging.ts';
import { nowIso } from './store.ts';

export interface FcmTokenEntry {
  user_id: number;
  token: string;
  platform: 'android' | 'ios' | 'web';
  updated_at: string;
}

export interface FcmPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  chat_id?: number;
}

const MAX_TOKENS_PER_USER = 10;
const fcmTokensByUser = new Map<number, Map<string, FcmTokenEntry>>();

export function clearFcmTokensForTests(): void {
  fcmTokensByUser.clear();
}

export function isFcmConfigured(): boolean {
  const serverKey = String(process.env['KRUG_FCM_SERVER_KEY'] || '').trim();
  const projectId = String(process.env['KRUG_FCM_PROJECT_ID'] || '').trim();
  const bearer = String(process.env['KRUG_FCM_ACCESS_TOKEN'] || '').trim();
  return Boolean(serverKey || (projectId && bearer));
}

export function getUserFcmTokens(userId: number): FcmTokenEntry[] {
  const map = fcmTokensByUser.get(userId);
  return map ? Array.from(map.values()) : [];
}

function isValidFcmToken(raw: string): boolean {
  return raw.length >= 20 && raw.length <= 4096 && /^[A-Za-z0-9:_\-.]+$/.test(raw);
}

export async function dispatchFcmPushToUser(userId: number, payload: FcmPayload): Promise<number> {
  if (!isFcmConfigured()) return 0;
  const entries = getUserFcmTokens(userId);
  if (entries.length === 0) return 0;

  const serverKey = String(process.env['KRUG_FCM_SERVER_KEY'] || '').trim();
  const projectId = String(process.env['KRUG_FCM_PROJECT_ID'] || '').trim();
  const accessToken = String(process.env['KRUG_FCM_ACCESS_TOKEN'] || '').trim();
  const endpointOverride = String(process.env['KRUG_FCM_ENDPOINT'] || '').trim();

  let sent = 0;
  const userMap = fcmTokensByUser.get(userId);
  for (const entry of entries) {
    try {
      const useV1 = Boolean(projectId && accessToken && !serverKey);
      const url = endpointOverride
        ? endpointOverride
        : useV1
          ? `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`
          : 'https://fcm.googleapis.com/fcm/send';
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: useV1 ? `Bearer ${accessToken}` : `key=${serverKey}`,
      };
      const body = useV1
        ? JSON.stringify({
            message: {
              token: entry.token,
              notification: { title: payload.title, body: payload.body },
              data: {
                url: payload.url || '/',
                tag: payload.tag || 'krug-msg',
                ...(payload.chat_id ? { chat_id: String(payload.chat_id) } : {}),
              },
            },
          })
        : JSON.stringify({
            to: entry.token,
            priority: 'high',
            notification: { title: payload.title, body: payload.body, tag: payload.tag || 'krug-msg' },
            data: {
              url: payload.url || '/',
              tag: payload.tag || 'krug-msg',
              ...(payload.chat_id ? { chat_id: String(payload.chat_id) } : {}),
            },
          });

      const res = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        sent += 1;
      } else if (res.status === 404 || res.status === 410) {
        userMap?.delete(entry.token);
      }
    } catch {
      // Non-fatal optional FCM delivery error
    }
  }
  return sent;
}

export const fcmPushRouter = Router();

fcmPushRouter.get('/users/me/fcm/status', requireUser, (req: AuthenticatedRequest, res: Response) => {
  res.json({
    enabled: isFcmConfigured(),
    tokens: getUserFcmTokens(req.userId!).length,
  });
});

fcmPushRouter.post('/users/me/fcm/register', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const token = String(req.body?.token || '').trim();
  if (!isValidFcmToken(token)) {
    res.status(400).json({ detail: 'Некорректный FCM-токен устройства' });
    return;
  }
  const rawPlatform = String(req.body?.platform || 'android').toLowerCase();
  const platform: FcmTokenEntry['platform'] =
    rawPlatform === 'ios' || rawPlatform === 'web' ? rawPlatform : 'android';

  const userId = req.userId!;
  let userMap = fcmTokensByUser.get(userId);
  if (!userMap) {
    userMap = new Map<string, FcmTokenEntry>();
    fcmTokensByUser.set(userId, userMap);
  }
  if (!userMap.has(token) && userMap.size >= MAX_TOKENS_PER_USER) {
    const oldestKey = userMap.keys().next().value;
    if (oldestKey) userMap.delete(oldestKey);
  }
  userMap.set(token, { user_id: userId, token, platform, updated_at: nowIso() });
  logAction(userId, 'fcm_registered', `platform=${platform}`, req.ip || '');
  res.json({
    enabled: isFcmConfigured(),
    tokens: userMap.size,
  });
});

fcmPushRouter.delete('/users/me/fcm/unregister', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const token = String(req.body?.token || req.query.token || '').trim();
  const userMap = fcmTokensByUser.get(userId);
  if (userMap) {
    if (token) userMap.delete(token);
    else userMap.clear();
    if (userMap.size === 0) fcmTokensByUser.delete(userId);
  }
  res.json({ tokens: getUserFcmTokens(userId).length });
});
