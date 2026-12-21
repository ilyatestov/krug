const PBKDF2_ITERATIONS = 200_000;
const WORD_LIST = [
  'альфа', 'берег', 'ветер', 'город', 'дерево', 'ельник', 'жизнь', 'заря',
  'искра', 'камень', 'лента', 'море', 'небо', 'облако', 'парус', 'река',
  'свет', 'туман', 'утро', 'факел', 'холм', 'цветок', 'чайка', 'шаг',
  'эхо', 'якорь', 'волна', 'маяк', 'звезда', 'сосна', 'ключ', 'круг',
];

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function isWebCryptoAvailable() {
  return Boolean(globalThis.crypto && globalThis.crypto.subtle);
}

export async function generateDeviceKeyPair() {
  return globalThis.crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits']
  );
}

export async function exportPublicJwk(publicKey) {
  const full = await globalThis.crypto.subtle.exportKey('jwk', publicKey);
  return { kty: full.kty, crv: full.crv, x: full.x, y: full.y };
}

export async function exportPrivateJwk(privateKey) {
  return globalThis.crypto.subtle.exportKey('jwk', privateKey);
}

export async function importPrivateJwk(jwk) {
  return globalThis.crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits']
  );
}

export function generateRecoveryPhrase(wordCount = 12) {
  const rnd = new Uint8Array(wordCount);
  globalThis.crypto.getRandomValues(rnd);
  const words = [];
  for (let i = 0; i < wordCount; i += 1) {
    words.push(WORD_LIST[rnd[i] % WORD_LIST.length]);
  }
  return words.join(' ');
}

async function derivePassphraseKey(phrase, saltBytes, iterations = PBKDF2_ITERATIONS) {
  const baseKey = await globalThis.crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(phrase.trim().toLowerCase()),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return globalThis.crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptPrivateKeyBackup(privateJwk, phrase) {
  const salt = new Uint8Array(16);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(salt);
  globalThis.crypto.getRandomValues(iv);
  const aesKey = await derivePassphraseKey(phrase, salt, PBKDF2_ITERATIONS);
  const plaintext = new TextEncoder().encode(JSON.stringify(privateJwk));
  const ctBuf = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plaintext);
  return {
    version: 1,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ctBuf)),
    iterations: PBKDF2_ITERATIONS,
  };
}

export async function decryptPrivateKeyBackup(backup, phrase) {
  const salt = base64ToBytes(backup.salt);
  const iv = base64ToBytes(backup.iv);
  const ct = base64ToBytes(backup.ciphertext);
  const aesKey = await derivePassphraseKey(phrase, salt, Number(backup.iterations || PBKDF2_ITERATIONS));
  const ptBuf = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ct);
  return JSON.parse(new TextDecoder().decode(ptBuf));
}

export async function encryptChatText(aesKey, plaintext) {
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const encoded = new TextEncoder().encode(String(plaintext));
  const ctBuf = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, encoded);
  return {
    v: 1,
    alg: 'AES-GCM',
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(ctBuf)),
  };
}

export async function decryptChatText(aesKey, envelope) {
  const iv = base64ToBytes(envelope.iv);
  const ct = base64ToBytes(envelope.ct);
  const ptBuf = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ct);
  return new TextDecoder().decode(ptBuf);
}

// Ephemeral in-memory device key store per session (never uploaded unencrypted)
const memDeviceKeyStore = new Map();

export function setActiveDeviceKeys(userId, record) {
  memDeviceKeyStore.set(String(userId), record);
}

export function getActiveDeviceKeys(userId) {
  return memDeviceKeyStore.get(String(userId)) || null;
}

export function clearActiveDeviceKeys() {
  memDeviceKeyStore.clear();
}
