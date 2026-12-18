import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface EncryptedPayloadEnvelope {
  alg: 'aes-256-gcm';
  key_id: string;
  iv_b64: string;
  auth_tag_b64: string;
  ciphertext_b64: string;
}

const keyCacheByPath = new Map<string, Buffer>();
let warnedMissingProdKey = false;

export function resolveConfiguredPath(envVal: string | undefined, fallback: string): string {
  const raw = String(envVal || '').trim();
  if (raw && (path.isAbsolute(raw) || raw.includes('/') || raw.includes('\\'))) {
    return path.resolve(raw);
  }
  return path.resolve(fallback);
}

export function getDataDir(): string {
  return resolveConfiguredPath(process.env['KRUG_DATA_DIR'], path.join(process.cwd(), 'data'));
}

export function getBackupDir(): string {
  return resolveConfiguredPath(process.env['KRUG_BACKUP_DIR'], path.join(getDataDir(), 'backups'));
}

export function getSqlitePath(): string {
  return resolveConfiguredPath(process.env['KRUG_SQLITE_PATH'], path.join(getDataDir(), 'krug.sqlite'));
}

export function isRunningUnderTestRunner(): boolean {
  return process.argv.some((arg) => arg.includes('.test.'));
}

export function isAutoPersistenceEnabled(): boolean {
  if (process.env['KRUG_AUTO_PERSIST'] === '0') return false;
  if (process.env['KRUG_AUTO_PERSIST'] === '1') return true;
  return !isRunningUnderTestRunner();
}

export function isAutoRestoreEnabled(): boolean {
  if (process.env['KRUG_AUTO_RESTORE'] === '0') return false;
  if (process.env['KRUG_AUTO_RESTORE'] === '1') return true;
  return !isRunningUnderTestRunner();
}

export function validateProductionEncryptionConfig(): void {
  if (process.env['KRUG_FILE_ENCRYPTION_KEY']) {
    return;
  }
  if (process.env['KRUG_REQUIRE_ENCRYPTION_KEY'] === '1') {
    throw new Error('KRUG_FILE_ENCRYPTION_KEY обязателен при KRUG_REQUIRE_ENCRYPTION_KEY=1');
  }
  if (process.env['NODE_ENV'] === 'production' && !warnedMissingProdKey) {
    warnedMissingProdKey = true;
    console.warn(
      '[krug][security] KRUG_FILE_ENCRYPTION_KEY не задан при NODE_ENV=production; используется локальный ключ data/encryption.key'
    );
  }
}

export function getEncryptionKeyPath(): string {
  return path.join(getDataDir(), 'encryption.key');
}

export function getActiveEncryptionKeyId(): string {
  const raw = String(process.env['KRUG_FILE_ENCRYPTION_KEY_ID'] || '').trim();
  return raw || 'v1';
}

function parseConfiguredKeyRing(): Map<string, string> {
  const map = new Map<string, string>();
  const raw = String(process.env['KRUG_FILE_ENCRYPTION_KEYS'] || '').trim();
  if (!raw) return map;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        if (k.trim() && typeof v === 'string' && v) {
          map.set(k.trim(), v);
        }
      }
      return map;
    } catch {
      return map;
    }
  }
  for (const part of raw.split(',')) {
    const idx = part.indexOf(':');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k && v) map.set(k, v);
    }
  }
  return map;
}

export function getFileEncryptionKeyById(keyId?: string): Buffer {
  const targetId = (keyId || getActiveEncryptionKeyId()).trim() || 'v1';
  const keyring = parseConfiguredKeyRing();
  const ringSecret = keyring.get(targetId);
  if (ringSecret) {
    return crypto.createHash('sha256').update(ringSecret).digest();
  }

  const raw = process.env['KRUG_FILE_ENCRYPTION_KEY'];
  if (raw && (targetId === getActiveEncryptionKeyId() || targetId === 'v1')) {
    return crypto.createHash('sha256').update(raw).digest();
  }
  if (keyring.size > 0 && targetId !== 'v1') {
    throw new Error(`Ключ шифрования "${targetId}" не найден в KRUG_FILE_ENCRYPTION_KEYS`);
  }
  validateProductionEncryptionConfig();

  const keyPath = getEncryptionKeyPath();
  const cached = keyCacheByPath.get(keyPath);
  if (cached) return cached;

  try {
    if (fs.existsSync(keyPath)) {
      const content = fs.readFileSync(keyPath, 'utf-8').trim();
      if (/^[0-9a-fA-F]{64}$/.test(content)) {
        const buf = Buffer.from(content, 'hex');
        keyCacheByPath.set(keyPath, buf);
        return buf;
      }
      const rawBuf = fs.readFileSync(keyPath);
      if (rawBuf.length === 32) {
        keyCacheByPath.set(keyPath, rawBuf);
        return rawBuf;
      }
    }
  } catch {
    // Fallback to generating a fresh key below
  }

  const generated = crypto.randomBytes(32);
  try {
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, generated.toString('hex'), { encoding: 'utf-8', mode: 0o600 });
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {
      // Windows fallback no-op
    }
  } catch {
    // Non-fatal fallback on read-only filesystem
  }
  keyCacheByPath.set(keyPath, generated);
  return generated;
}

export function getFileEncryptionKey(): Buffer {
  return getFileEncryptionKeyById(getActiveEncryptionKeyId());
}

export function deriveBackupKey(keyId?: string): { keyId: string; key: Buffer } {
  const resolvedId = (keyId || getActiveEncryptionKeyId()).trim() || 'v1';
  const masterKey = getFileEncryptionKeyById(resolvedId);
  const derived = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      masterKey,
      Buffer.from('krug-backup-salt-v1', 'utf-8'),
      Buffer.from(`krug-backup-aes-256-gcm:${resolvedId}`, 'utf-8'),
      32
    )
  );
  return { keyId: resolvedId, key: derived };
}

export function encryptAesGcmPayload(
  plaintext: string | Buffer,
  purpose: string,
  requestedKeyId?: string
): EncryptedPayloadEnvelope {
  const { keyId, key } = deriveBackupKey(requestedKeyId);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${purpose}:${keyId}`, 'utf-8'));
  const dataBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf-8');
  const encrypted = Buffer.concat([cipher.update(dataBuf), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    key_id: keyId,
    iv_b64: iv.toString('base64'),
    auth_tag_b64: authTag.toString('base64'),
    ciphertext_b64: encrypted.toString('base64'),
  };
}

export function decryptAesGcmPayload(envelope: EncryptedPayloadEnvelope, purpose: string): Buffer {
  if (
    !envelope ||
    envelope.alg !== 'aes-256-gcm' ||
    typeof envelope.iv_b64 !== 'string' ||
    typeof envelope.auth_tag_b64 !== 'string' ||
    typeof envelope.ciphertext_b64 !== 'string'
  ) {
    throw new Error('Некорректный формат зашифрованных данных');
  }
  const { keyId, key } = deriveBackupKey(envelope.key_id);
  const iv = Buffer.from(envelope.iv_b64, 'base64');
  const authTag = Buffer.from(envelope.auth_tag_b64, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext_b64, 'base64');
  if (iv.length !== 12 || authTag.length !== 16) {
    throw new Error('Повреждён заголовок шифрования резервной копии');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(`${purpose}:${keyId}`, 'utf-8'));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
