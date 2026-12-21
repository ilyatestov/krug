import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router, type Response } from 'express';
import { requireUser, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import {
  decryptAesGcmPayload,
  encryptAesGcmPayload,
  getDataDir,
  isAutoPersistenceEnabled,
  type EncryptedPayloadEnvelope,
} from './cryptoKeys.ts';
import {
  deletePushSubscriptionInDb,
  isDbPersistenceActive,
  loadPushSubscriptionsFromDb,
  savePushSubscriptionInDb,
} from './db/repository.ts';
import { logAction } from './logging.ts';
import { db, nowIso, type PushSubscriptionRecord } from './store.ts';
import { dispatchFcmPushToUser, fcmPushRouter } from './fcmPush.ts';

export const pushRouter = Router();
pushRouter.use(fcmPushRouter);

export type PushSubscriptionEntry = PushSubscriptionRecord;

interface VapidKeyPair {
  publicKey: string;
  privateKeyPem: string;
}

interface EncryptedPushSubscriptionsFile extends EncryptedPayloadEnvelope {
  format: 'krug-encrypted-push-v1';
}

const vapidCacheByPath = new Map<string, VapidKeyPair>();
let subsLoadedFromDisk = false;
let subsLoadedFromDb = false;

export function getVapidPath(): string {
  return path.join(getDataDir(), 'vapid.json');
}

function getPushSubscriptionsPath(): string {
  return path.join(getDataDir(), 'push-subscriptions.json');
}

function isEncryptedPushFile(val: unknown): val is EncryptedPushSubscriptionsFile {
  return Boolean(
    val &&
      typeof val === 'object' &&
      (val as { format?: unknown }).format === 'krug-encrypted-push-v1'
  );
}

function ensureSubscriptionsLoaded(): void {
  if (subsLoadedFromDisk || !isAutoPersistenceEnabled()) return;
  subsLoadedFromDisk = true;
  const subPath = getPushSubscriptionsPath();
  try {
    if (fs.existsSync(subPath)) {
      const parsed = JSON.parse(fs.readFileSync(subPath, 'utf-8')) as unknown;
      let rows: PushSubscriptionEntry[] = [];
      if (isEncryptedPushFile(parsed)) {
        const plain = decryptAesGcmPayload(parsed, 'push-subscriptions-v1').toString('utf-8');
        const decoded = JSON.parse(plain) as unknown;
        if (Array.isArray(decoded)) {
          rows = decoded as PushSubscriptionEntry[];
        }
      } else if (Array.isArray(parsed)) {
        rows = parsed as PushSubscriptionEntry[];
      }
      for (const r of rows) {
        if (r && r.endpoint && !db.pushSubscriptions.has(r.endpoint)) {
          db.pushSubscriptions.set(r.endpoint, r);
        }
      }
    }
  } catch {
    // Non-fatal
  }
}

async function ensureSubscriptionsLoadedAsync(): Promise<void> {
  ensureSubscriptionsLoaded();
  if (subsLoadedFromDb || !isDbPersistenceActive()) return;
  subsLoadedFromDb = true;
  const dbRows = await loadPushSubscriptionsFromDb();
  for (const r of dbRows) {
    if (r.endpoint && !db.pushSubscriptions.has(r.endpoint)) {
      db.pushSubscriptions.set(r.endpoint, r);
    }
  }
}

export function persistPushSubscriptions(): void {
  if (!isAutoPersistenceEnabled()) return;
  const subPath = getPushSubscriptionsPath();
  try {
    fs.mkdirSync(path.dirname(subPath), { recursive: true });
    const rows = Array.from(db.pushSubscriptions.values());
    const encrypted: EncryptedPushSubscriptionsFile = {
      format: 'krug-encrypted-push-v1',
      ...encryptAesGcmPayload(JSON.stringify(rows), 'push-subscriptions-v1'),
    };
    fs.writeFileSync(subPath, JSON.stringify(encrypted), { encoding: 'utf-8', mode: 0o600 });
    try {
      fs.chmodSync(subPath, 0o600);
    } catch {
      // Windows fallback no-op
    }
  } catch {
    // Non-fatal
  }
}

function getVapidKeys(): VapidKeyPair {
  const envPub = String(process.env['KRUG_VAPID_PUBLIC_KEY'] || '').trim();
  const envPriv = String(process.env['KRUG_VAPID_PRIVATE_KEY'] || '').trim();
  if (envPub.length >= 40 && (envPriv.includes('PRIVATE KEY') || envPriv.length >= 40)) {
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

  try {
    fs.mkdirSync(path.dirname(vapidPath), { recursive: true });
    fs.writeFileSync(vapidPath, JSON.stringify(pair, null, 2), { encoding: 'utf-8', mode: 0o600 });
    try {
      fs.chmodSync(vapidPath, 0o600);
    } catch {
      // Windows fallback no-op
    }
  } catch {
    // Non-fatal fallback on read-only filesystem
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

export function canEncryptWebPush(p256dhB64Url: string, authB64Url: string): boolean {
  try {
    const uaPublic = Buffer.from(p256dhB64Url, 'base64url');
    const authSecret = Buffer.from(authB64Url, 'base64url');
    return uaPublic.length === 65 && uaPublic[0] === 0x04 && authSecret.length === 16;
  } catch {
    return false;
  }
}

export function encryptWebPushPayload(plaintext: Buffer, p256dhB64Url: string, authB64Url: string): Buffer {
  const uaPublic = Buffer.from(p256dhB64Url, 'base64url');
  const authSecret = Buffer.from(authB64Url, 'base64url');
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('Некорректный P-256 публичный ключ подписки');
  }
  if (authSecret.length !== 16) {
    throw new Error('Некорректный auth-секрет подписки Web Push');
  }

  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(null, 'uncompressed');
  const sharedSecret = ecdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\x00', 'ascii'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\x00', 'ascii'), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\x00', 'ascii'), 12)
  );

  const paddedPlaintext = Buffer.concat([plaintext, Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(paddedPlaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, encrypted, authTag]);
}

export function getUserPushSubscriptions(userId: number): PushSubscriptionEntry[] {
  ensureSubscriptionsLoaded();
  return Array.from(db.pushSubscriptions.values()).filter((s) => s.user_id === userId);
}

export function clearPushSubscriptions(): void {
  db.pushSubscriptions.clear();
  subsLoadedFromDisk = true;
  subsLoadedFromDb = true;
}

export function markPushSubscriptionsRestored(): void {
  subsLoadedFromDisk = true;
  subsLoadedFromDb = true;
}

export async function dispatchWebPushToUser(
  userId: number,
  notification: { title: string; body: string; url?: string; tag?: string }
): Promise<number> {
  const user = db.users.get(userId);
  if (user && (!user.notify_enabled || !user.notify_push)) return 0;

  await ensureSubscriptionsLoadedAsync();
  const targets = getUserPushSubscriptions(userId);
  if (targets.length === 0) {
    return dispatchFcmPushToUser(userId, notification);
  }

  const keys = getVapidKeys();
  const jsonPayload = Buffer.from(JSON.stringify(notification), 'utf-8');
  let sent = 0;

  for (const sub of targets) {
    try {
      const endpointUrl = new URL(sub.endpoint);
      if (endpointUrl.protocol !== 'https:' && endpointUrl.protocol !== 'http:') continue;
      const jwt = createVapidJwt(endpointUrl.origin);

      let headers: Record<string, string>;
      let body: BodyInit;

      if (canEncryptWebPush(sub.p256dh, sub.auth)) {
        const encryptedBody = encryptWebPushPayload(jsonPayload, sub.p256dh, sub.auth);
        const bytes = new Uint8Array(encryptedBody.byteLength);
        bytes.set(encryptedBody);
        headers = {
          TTL: '120',
          Urgency: 'normal',
          Authorization: `vapid t=${jwt}, k=${keys.publicKey}`,
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
        };
        body = bytes;
      } else {
        headers = {
          TTL: '120',
          Authorization: `vapid t=${jwt}, k=${keys.publicKey}`,
          'Content-Type': 'application/json',
        };
        body = jsonPayload.toString('utf-8');
      }

      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok || res.status === 201) {
        sent += 1;
      } else if (res.status === 404 || res.status === 410) {
        db.pushSubscriptions.delete(sub.endpoint);
        persistPushSubscriptions();
        schedulePersistenceFlush();
        await deletePushSubscriptionInDb(userId, sub.endpoint);
      }
    } catch {
      // Non-fatal push delivery error
    }
  }
  sent += await dispatchFcmPushToUser(userId, notification);
  return sent;
}

pushRouter.get('/users/me/push-vapid-key', requireUser, (_req: AuthenticatedRequest, res: Response) => {
  res.json({ public_key: getVapidPublicKey() });
});

pushRouter.post('/users/me/push-subscribe', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  await ensureSubscriptionsLoadedAsync();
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
  db.pushSubscriptions.set(endpoint, entry);
  persistPushSubscriptions();
  schedulePersistenceFlush();
  await savePushSubscriptionInDb(req.userId!, endpoint, p256dh, auth, ua).catch(() => {});
  logAction(req.userId!, 'push_subscribed', `endpoint=${endpoint.slice(0, 80)}`, req.ip || '');
  res.json({ message: 'Подписка Web Push сохранена', total_subscriptions: getUserPushSubscriptions(req.userId!).length });
});

pushRouter.delete('/users/me/push-subscribe', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  await ensureSubscriptionsLoadedAsync();
  const endpoint = String(req.body?.endpoint || req.query.endpoint || '').trim();
  if (endpoint) {
    db.pushSubscriptions.delete(endpoint);
  } else {
    for (const [k, s] of db.pushSubscriptions.entries()) {
      if (s.user_id === req.userId!) db.pushSubscriptions.delete(k);
    }
  }
  persistPushSubscriptions();
  schedulePersistenceFlush();
  await deletePushSubscriptionInDb(req.userId!, endpoint || undefined);
  res.json({ message: 'Подписка Web Push отключена' });
});

pushRouter.post('/users/me/push-test', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  await ensureSubscriptionsLoadedAsync();
  const subs = getUserPushSubscriptions(req.userId!);
  const delivered = await dispatchWebPushToUser(req.userId!, {
    title: 'Круг',
    body: 'Проверка Web Push уведомлений прошла успешно!',
    url: '/',
    tag: 'krug-test',
  });
  res.json({ subscriptions: subs.length, delivered });
});
