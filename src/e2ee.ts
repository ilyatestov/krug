import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { getClientIp, requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { canPostInChat, ChatActionError, createChatMessage, ensureChatMemberAsync, getChatRole, isSystemAdmin } from './chatService.ts';
import { logAction } from './logging.ts';
import { db, getChatMembers, nowIso } from './store.ts';
import { broadcastChat } from './ws.ts';

export const e2eeRouter = Router();

const MAX_DEVICES_PER_USER = 10;
const MAX_ENVELOPE_CT_CHARS = 32_768;
const MAX_BACKUP_BYTES = 64 * 1024;
const MIN_PBKDF2_ITERATIONS = 100_000;
const MAX_PBKDF2_ITERATIONS = 600_000;

export interface E2eePublicJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
}

export interface E2eeDeviceRecord {
  id: number;
  user_id: number;
  label: string;
  public_jwk: E2eePublicJwk;
  fingerprint: string;
  created_at: string;
}

export interface E2eeKeyEnvelope {
  chat_id: number;
  from_user_id: number;
  from_device_id: number;
  to_user_id: number;
  to_device_id: number;
  ephemeral_pub_jwk: E2eePublicJwk;
  iv: string;
  ct: string;
  updated_at: string;
}

export interface E2eeRecoveryBackup {
  user_id: number;
  version: number;
  salt: string;
  iv: string;
  ciphertext: string;
  iterations: number;
  updated_at: string;
}

const devicesById = new Map<number, E2eeDeviceRecord>();
const deviceIdsByUser = new Map<number, Set<number>>();
const e2eeEnabledChats = new Set<number>();
const envelopesByChatRecipient = new Map<string, E2eeKeyEnvelope>();
const backupsByUser = new Map<number, E2eeRecoveryBackup>();
let deviceSeq = 0;

export function isChatE2eeEnabled(chatId: number): boolean {
  return e2eeEnabledChats.has(chatId);
}

export function resetE2eeForTests(): void {
  devicesById.clear();
  deviceIdsByUser.clear();
  e2eeEnabledChats.clear();
  envelopesByChatRecipient.clear();
  backupsByUser.clear();
  deviceSeq = 0;
}

function isBase64Like(s: unknown, minLen = 8, maxLen = 65536): s is string {
  return typeof s === 'string' && s.length >= minLen && s.length <= maxLen && /^[A-Za-z0-9+/=_-]+$/.test(s);
}

/**
 * Strictly validates a public ECDH P-256 JWK and rejects any private key component (`d`).
 */
export function validatePublicEcJwk(raw: unknown): E2eePublicJwk | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if ('d' in obj && obj.d !== undefined && obj.d !== null) return null;
  if (obj.kty !== 'EC' || obj.crv !== 'P-256') return null;
  if (!isBase64Like(obj.x, 32, 64) || !isBase64Like(obj.y, 32, 64)) return null;
  return { kty: 'EC', crv: 'P-256', x: obj.x, y: obj.y };
}

export function computeKeyFingerprint(parts: string[]): string {
  const hash = crypto.createHash('sha256').update(parts.sort().join('|'), 'utf8').digest();
  const digits: string[] = [];
  for (let i = 0; i < 12; i += 2) {
    const val = ((hash[i] << 8) | hash[i + 1]) % 100_000;
    digits.push(String(val).padStart(5, '0'));
  }
  return digits.join(' ');
}

function deviceKeyMaterial(d: E2eeDeviceRecord): string {
  return `${d.user_id}:${d.public_jwk.x}:${d.public_jwk.y}`;
}

export function computeChatSafetyFingerprint(chatId: number): string | null {
  const members = getChatMembers(chatId);
  const materials: string[] = [];
  for (const m of members) {
    const devIds = deviceIdsByUser.get(m.user_id);
    if (!devIds) continue;
    for (const did of devIds) {
      const dev = devicesById.get(did);
      if (dev) materials.push(deviceKeyMaterial(dev));
    }
  }
  if (materials.length === 0) return null;
  return computeKeyFingerprint(materials);
}

function validateCiphertextEnvelope(raw: unknown): { iv: string; ct: string; sender_key_id?: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1 || obj.alg !== 'AES-GCM') return null;
  if (!isBase64Like(obj.iv, 12, 32) || !isBase64Like(obj.ct, 16, MAX_ENVELOPE_CT_CHARS)) return null;
  const senderKeyId =
    typeof obj.sender_key_id === 'string' && obj.sender_key_id.length <= 64
      ? obj.sender_key_id.replace(/[^A-Za-z0-9:_-]/g, '')
      : undefined;
  return { iv: obj.iv, ct: obj.ct, ...(senderKeyId ? { sender_key_id: senderKeyId } : {}) };
}

function canToggleChatE2ee(chatId: number, userId: number): boolean {
  if (isSystemAdmin(userId)) return true;
  const chat = db.chats.get(chatId);
  if (chat?.kind === 'direct') return true;
  const role = getChatRole(chatId, userId);
  return role === 'owner' || role === 'admin';
}

e2eeRouter.post('/devices', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const jwk = validatePublicEcJwk(req.body?.public_jwk);
  if (!jwk) {
    res.status(400).json({ detail: 'Требуется корректный публичный ключ ECDH P-256 (приватный ключ передавать запрещено)' });
    return;
  }
  const label = sanitizeText(String(req.body?.label || 'Браузер')).slice(0, 60) || 'Браузер';
  let userDevs = deviceIdsByUser.get(userId);
  if (!userDevs) {
    userDevs = new Set<number>();
    deviceIdsByUser.set(userId, userDevs);
  }
  // Deduplicate identical public key for this user
  for (const existingId of userDevs) {
    const existing = devicesById.get(existingId);
    if (existing && existing.public_jwk.x === jwk.x && existing.public_jwk.y === jwk.y) {
      res.json({ device: existing });
      return;
    }
  }
  if (userDevs.size >= MAX_DEVICES_PER_USER) {
    res.status(400).json({ detail: `Максимум ${MAX_DEVICES_PER_USER} устройств на пользователя` });
    return;
  }
  const id = ++deviceSeq;
  const device: E2eeDeviceRecord = {
    id,
    user_id: userId,
    label,
    public_jwk: jwk,
    fingerprint: computeKeyFingerprint([`${userId}:${jwk.x}:${jwk.y}`]),
    created_at: nowIso(),
  };
  devicesById.set(id, device);
  userDevs.add(id);
  logAction(userId, 'e2ee_device_registered', `device_id=${id}`, getClientIp(req));
  res.json({ device });
});

e2eeRouter.get('/devices/me', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userDevs = deviceIdsByUser.get(req.userId!);
  const devices = userDevs
    ? Array.from(userDevs)
        .map((id) => devicesById.get(id))
        .filter((d): d is E2eeDeviceRecord => Boolean(d))
    : [];
  res.json({ devices });
});

e2eeRouter.delete('/devices/:device_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const deviceId = Number(req.params.device_id);
  const dev = devicesById.get(deviceId);
  if (!dev || dev.user_id !== userId) {
    res.status(404).json({ detail: 'Устройство не найдено' });
    return;
  }
  devicesById.delete(deviceId);
  deviceIdsByUser.get(userId)?.delete(deviceId);
  for (const [k, env] of envelopesByChatRecipient.entries()) {
    if (env.to_device_id === deviceId) envelopesByChatRecipient.delete(k);
  }
  logAction(userId, 'e2ee_device_revoked', `device_id=${deviceId}`, getClientIp(req));
  res.json({ message: 'Устройство отозвано' });
});

e2eeRouter.get('/chats/:chat_id/keys', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!(await ensureChatMemberAsync(chatId, req.userId!, res))) return;
  const members = getChatMembers(chatId);
  const participants = members.map((m) => {
    const u = db.users.get(m.user_id);
    const devIds = deviceIdsByUser.get(m.user_id);
    const devices = devIds
      ? Array.from(devIds)
          .map((id) => devicesById.get(id))
          .filter((d): d is E2eeDeviceRecord => Boolean(d))
      : [];
    return {
      user_id: m.user_id,
      username: u?.username || `user_${m.user_id}`,
      display_name: u?.display_name || null,
      devices,
    };
  });
  res.json({
    chat_id: chatId,
    e2ee_enabled: e2eeEnabledChats.has(chatId),
    safety_fingerprint: computeChatSafetyFingerprint(chatId),
    participants,
  });
});

e2eeRouter.post('/chats/:chat_id/enable', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;
  if (!canToggleChatE2ee(chatId, userId)) {
    res.status(403).json({ detail: 'Включить E2EE могут только администраторы чата или участники личной переписки' });
    return;
  }
  e2eeEnabledChats.add(chatId);
  broadcastChat(chatId, { event: 'chat_e2ee_enabled', chat_id: chatId }, 0);
  logAction(userId, 'chat_e2ee_enabled', `chat_id=${chatId}`, getClientIp(req));
  res.json({
    chat_id: chatId,
    e2ee_enabled: true,
    safety_fingerprint: computeChatSafetyFingerprint(chatId),
  });
});

e2eeRouter.put('/chats/:chat_id/key-envelopes', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;
  if (!e2eeEnabledChats.has(chatId)) {
    res.status(409).json({ detail: 'Для этого чата режим E2EE не включён' });
    return;
  }
  const fromDeviceId = Number(req.body?.from_device_id);
  const fromDevice = devicesById.get(fromDeviceId);
  if (!fromDevice || fromDevice.user_id !== userId) {
    res.status(400).json({ detail: 'Укажите зарегистрированное устройство отправителя' });
    return;
  }
  const rawList = Array.isArray(req.body?.envelopes) ? req.body.envelopes : [];
  if (rawList.length === 0 || rawList.length > 200) {
    res.status(400).json({ detail: 'Ожидается от 1 до 200 конвертов ключей' });
    return;
  }
  const memberIds = new Set(getChatMembers(chatId).map((m) => m.user_id));
  const now = nowIso();
  let stored = 0;
  for (const item of rawList) {
    const toUserId = Number(item?.to_user_id);
    const toDeviceId = Number(item?.to_device_id);
    const toDevice = devicesById.get(toDeviceId);
    const ephJwk = validatePublicEcJwk(item?.ephemeral_pub_jwk);
    if (!memberIds.has(toUserId) || !toDevice || toDevice.user_id !== toUserId || !ephJwk) continue;
    if (!isBase64Like(item?.iv, 12, 32) || !isBase64Like(item?.ct, 16, 4096)) continue;
    const key = `${chatId}:${toUserId}:${toDeviceId}`;
    envelopesByChatRecipient.set(key, {
      chat_id: chatId,
      from_user_id: userId,
      from_device_id: fromDeviceId,
      to_user_id: toUserId,
      to_device_id: toDeviceId,
      ephemeral_pub_jwk: ephJwk,
      iv: item.iv,
      ct: item.ct,
      updated_at: now,
    });
    stored += 1;
  }
  res.json({ stored });
});

e2eeRouter.get('/chats/:chat_id/key-envelopes/me', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;
  const envelopes: E2eeKeyEnvelope[] = [];
  for (const env of envelopesByChatRecipient.values()) {
    if (env.chat_id === chatId && env.to_user_id === userId) {
      envelopes.push(env);
    }
  }
  res.json({ envelopes });
});

e2eeRouter.put('/recovery-backup', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const salt = req.body?.salt;
  const iv = req.body?.iv;
  const ciphertext = req.body?.ciphertext;
  const iterations = Number(req.body?.iterations || 0);
  if (
    !isBase64Like(salt, 16, 128) ||
    !isBase64Like(iv, 12, 32) ||
    !isBase64Like(ciphertext, 24, MAX_BACKUP_BYTES) ||
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    res.status(400).json({ detail: 'Некорректный формат зашифрованной резервной копии ключей' });
    return;
  }
  const backup: E2eeRecoveryBackup = {
    user_id: userId,
    version: 1,
    salt,
    iv,
    ciphertext,
    iterations,
    updated_at: nowIso(),
  };
  backupsByUser.set(userId, backup);
  logAction(userId, 'e2ee_recovery_backup_saved', `iterations=${iterations}`, getClientIp(req));
  res.json({ saved: true, updated_at: backup.updated_at });
});

e2eeRouter.get('/recovery-backup', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const backup = backupsByUser.get(req.userId!) || null;
  if (!backup) {
    res.json({ backup: null });
    return;
  }
  res.json({
    backup: {
      version: backup.version,
      salt: backup.salt,
      iv: backup.iv,
      ciphertext: backup.ciphertext,
      iterations: backup.iterations,
      updated_at: backup.updated_at,
    },
  });
});

// Stores ONLY client-encrypted ciphertext envelopes — never plaintext!
e2eeRouter.post('/chats/:chat_id/messages', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;
  if (!e2eeEnabledChats.has(chatId)) {
    res.status(409).json({ detail: 'Для этого чата режим E2EE не включён' });
    return;
  }
  const chat = db.chats.get(chatId);
  if (!canPostInChat(chat, userId)) {
    res.status(403).json({ detail: 'В канале могут публиковать только администраторы' });
    return;
  }
  const env = validateCiphertextEnvelope(req.body?.envelope);
  if (!env) {
    res.status(400).json({ detail: 'Ожидается корректный зашифрованный конверт сообщения (E2EE v1 AES-GCM)' });
    return;
  }
  const body = `e2ee_v1:${JSON.stringify({ v: 1, alg: 'AES-GCM', ...env })}`;
  try {
    const payload = await createChatMessage({
      chatId,
      userId,
      body,
      msgType: 'e2ee',
      replyTo: req.body?.reply_to ? Number(req.body.reply_to) : null,
    });
    res.json(payload);
  } catch (err) {
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка отправки E2EE-сообщения' });
  }
});
