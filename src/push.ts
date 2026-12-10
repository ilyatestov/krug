import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router, type Response } from 'express';
import { requireUser, type AuthenticatedRequest } from './auth.ts';
import { getDataDir, isAutoPersistenceEnabled } from './backup.ts';
import { savePushSubscriptionInDb } from './db/repository.ts';
import { logAction } from './logging.ts';
import { db, nowIso } from './store.ts';

export const pushRouter = Router();

export interface PushSubscriptionEntry {
  user_id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string;
  created_at: string;
}

interface VapidKeyPair {
  publicKey: string;
  privateKeyPem: string;
}

const subscriptions = new Map<string, PushSubscriptionEntry>();
const vapidCacheByPath = new Map<string, VapidKeyPair>();
let subsLoadedFromDisk = false;

export function getVapidPath(): string {
  return path.join(getDataDir(), 'vapid.json');
}

function getPushSubscriptionsPath(): string {
  return path.join(getDataDir(), 'push-subscriptions.json');
}

function ensureSubscriptionsLoaded(): void {
  if (subsLoadedFromDisk || !isAutoPersistenceEnabled()) return;
  subsLoadedFromDisk = true;
  const subPath = getPushSubscriptionsPath();
  try {
    if (fs.existsSync(subPath)) {
      const rows = JSON.parse(fs.readFileSync(subPath, 'utf-8')) as PushSubscriptionEntry[];
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (r && r.endpoint) subscriptions.set(r.endpoint, r);
        }
      }
    }
  } catch {
    // Non-fatal
  }
}

function persistPushSubscriptions(): void {
  if (!isAutoPersistenceEnabled()) return;
  const subPath = getPushSubscriptionsPath();
  try {
    fs.mkdirSync(path.dirname(subPath), { recursive: true });
    fs.writeFileSync(subPath, JSON.stringify(Array.from(subscriptions.values())), { encoding: 'utf-8', mode: 0o600 });
  } catch {
    // Non-fatal
  }
}

function getVapidKeys(): VapidKeyPair {
  const envPub = process.env['KRUG_VAPID_PUBLIC_KEY'];
  const envPriv = process.env['KRUG_VAPID_PRIVATE_KEY'];
  if (envPub && envPriv) {
    return { publicKey: envPub, privateKeyPem: envPriv };
  }

  const vapidPath = getVapidPath();
  const cached = vapidCacheByPath.get(vapidPath);
  if (cached) return cached;

  if (fs.existsSync(vapidPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(vapidPath, 'utf-8')) as Partial<VapidKeyPair>;
      if (parsed.publicKey && parsed.privateKeyPem) {
        const loaded = { publicKey: parsed.publicKey, privateKeyPem: parsed.privateKeyPem };
        vapidCacheByPath.set(vapidPath, loaded);
        return loaded;
      }
    } catch {
      // Regenerate if corrupt
    }
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const xBuf = Buffer.from(jwk.x, 'base64url');
  const yBuf = Buffer.from(jwk.y, 'base64url');
  const rawPublic = Buffer.concat([Buffer.from([0x04]), xBuf, yBuf]).toString('base64url');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pair: VapidKeyPair = { publicKey: rawPublic, privateKeyPem: privatePem };

  fs.mkdirSync(path.dirname(vapidPath), { recursive: true });
  fs.writeFileSync(vapidPath, JSON.stringify(pair, null, 2), { encoding: 'utf-8', mode: 0o600 });
  try {
    fs.chmodSync(vapidPath, 0o600);
  } catch {
    // Windows fallback no-op
  }
  vapidCacheByPath.set(vapidPath, pair);
  return pair;
}

export function getVapidPublicKey(): string {
  return getVapidKeys().publicKey;
}

export function createVapidJwt(audience: string, subject = 'mailto:admin@krug.local'): string {
  const keys = getVapidKeys();
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      sub: subject,
    })
  ).toString('base64url');
  const unsigned = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(unsigned), {
    key: keys.privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  });
  return `${unsigned}.${sig.toString('base64url')}`;
}

export function getUserPushSubscriptions(userId: number): PushSubscriptionEntry[] {
  ensureSubscriptionsLoaded();
  return Array.from(subscriptions.values()).filter((s) => s.user_id === userId);
}

export function clearPushSubscriptions(): void {
  subscriptions.clear();
  subsLoadedFromDisk = true;
}

export async function dispatchWebPushToUser(
  userId: number,
  notification: { title: string; body: string; url?: string; tag?: string }
): Promise<number> {
  const user = db.users.get(userId);
  if (user && (!user.notify_enabled || !user.notify_push)) return 0;

  const targets = getUserPushSubscriptions(userId);
  if (targets.length === 0) return 0;

  const keys = getVapidKeys();
  let sent = 0;
  for (const sub of targets) {
    try {
      const endpointUrl = new URL(sub.endpoint);
      if (endpointUrl.protocol !== 'https:' && endpointUrl.protocol !== 'http:') continue;
      const jwt = createVapidJwt(endpointUrl.origin);
      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          TTL: '120',
          Authorization: `vapid t=${jwt}, k=${keys.publicKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(notification),
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok || res.status === 201) {
        sent += 1;
      } else if (res.status === 404 || res.status === 410) {
        subscriptions.delete(sub.endpoint);
        persistPushSubscriptions();
      }
    } catch {
      // Non-fatal push delivery error
    }
  }
  return sent;
}

pushRouter.get('/users/me/push-vapid-key', requireUser, (_req: AuthenticatedRequest, res: Response) => {
  res.json({ public_key: getVapidPublicKey() });
});

pushRouter.post('/users/me/push-subscribe', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  ensureSubscriptionsLoaded();
  const endpoint = String(req.body?.endpoint || '').trim();
  const p256dh = String(req.body?.keys?.p256dh || req.body?.p256dh || '').trim();
  const auth = String(req.body?.keys?.auth || req.body?.auth || '').trim();
  if (!endpoint || !p256dh || !auth) {
    res.status(400).json({ detail: 'Требуются endpoint и ключи подписки (p256dh, auth)' });
    return;
  }
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('Invalid scheme');
    }
  } catch {
    res.status(400).json({ detail: 'Некорректный endpoint подписки Web Push' });
    return;
  }

  const ua = String(req.headers['user-agent'] || '').slice(0, 200);
  const entry: PushSubscriptionEntry = {
    user_id: req.userId!,
    endpoint,
    p256dh,
    auth,
    user_agent: ua,
    created_at: nowIso(),
  };
  subscriptions.set(endpoint, entry);
  persistPushSubscriptions();
  await savePushSubscriptionInDb(req.userId!, endpoint, p256dh, auth, ua).catch(() => {});
  logAction(req.userId!, 'push_subscribed', `endpoint=${endpoint.slice(0, 80)}`, req.ip || '');
  res.json({ message: 'Подписка Web Push сохранена', total_subscriptions: getUserPushSubscriptions(req.userId!).length });
});

pushRouter.delete('/users/me/push-subscribe', requireUser, (req: AuthenticatedRequest, res: Response) => {
  ensureSubscriptionsLoaded();
  const endpoint = String(req.body?.endpoint || req.query.endpoint || '').trim();
  if (endpoint) {
    subscriptions.delete(endpoint);
  } else {
    for (const [k, s] of subscriptions.entries()) {
      if (s.user_id === req.userId!) subscriptions.delete(k);
    }
  }
  persistPushSubscriptions();
  res.json({ message: 'Подписка Web Push отключена' });
});

pushRouter.post('/users/me/push-test', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const subs = getUserPushSubscriptions(req.userId!);
  const delivered = await dispatchWebPushToUser(req.userId!, {
    title: 'Круг',
    body: 'Проверка Web Push уведомлений прошла успешно!',
    url: '/',
    tag: 'krug-test',
  });
  res.json({ subscriptions: subs.length, delivered });
});
