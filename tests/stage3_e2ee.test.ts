import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

let server: http.Server;
let baseUrl = '';
let resetStore: () => void;
let resetE2eeForTests: () => void;

async function req(
  method: string,
  urlPath: string,
  opts: { token?: string; body?: unknown } = {}
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function registerUser(username: string): Promise<{ token: string; userId: number }> {
  const password = 'StrongPassword123!';
  const r = await req('POST', '/auth/register', { body: { username, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  if (r.json?.token) return { token: r.json.token, userId: r.json.user?.id || r.json.id };
  const login = await req('POST', '/auth/login', { body: { username, password } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  return { token: login.json.token || login.json.access_token, userId: login.json.user?.id || r.json.id };
}

describe('Stage 3 E2EE: Device Keys, Safety Fingerprint, Recovery Backup & Ciphertext Messages', () => {
  before(async () => {
    process.env.KRUG_SKIP_AUTO_LISTEN = '1';
    delete process.env.SQL_HOST;
    delete process.env.SQL_USER;
    delete process.env.SQL_PASSWORD;
    delete process.env.SQL_DB_NAME;
    delete process.env.KRUG_REDIS_URL;

    const serverMod = await import('../server.ts');
    ({ resetStore } = await import('../src/store.ts'));
    ({ resetE2eeForTests } = await import('../src/e2ee.ts'));

    resetStore();
    resetE2eeForTests();
    const app = serverMod.createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  after(async () => {
    resetE2eeForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('registers public device keys, blocks private keys, enforces chat ACL, and stores ciphertext-only messages', async () => {
    const e2eeClient = await import('../frontend/e2ee.js');
    const alice = await registerUser('e2ee_alice');
    const bob = await registerUser('e2ee_bob');
    const eve = await registerUser('e2ee_eve');

    const alicePair = await e2eeClient.generateDeviceKeyPair();
    const alicePub = await e2eeClient.exportPublicJwk(alicePair.publicKey);
    const alicePriv = await e2eeClient.exportPrivateJwk(alicePair.privateKey);
    const bobPair = await e2eeClient.generateDeviceKeyPair();
    const bobPub = await e2eeClient.exportPublicJwk(bobPair.publicKey);

    // Server MUST reject private key component `d`
    const leakAttempt = await req('POST', '/e2ee/devices', {
      token: alice.token,
      body: { label: 'Leak', public_jwk: alicePriv },
    });
    assert.equal(leakAttempt.status, 400);

    // Register public device keys
    const aDev = await req('POST', '/e2ee/devices', {
      token: alice.token,
      body: { label: 'Alice Laptop', public_jwk: alicePub },
    });
    assert.equal(aDev.status, 200);
    assert.match(aDev.json.device.fingerprint, /^\d{5}( \d{5}){5}$/);

    const bDev = await req('POST', '/e2ee/devices', {
      token: bob.token,
      body: { label: 'Bob Phone', public_jwk: bobPub },
    });
    assert.equal(bDev.status, 200);

    // Create chat with Alice and Bob (not Eve)
    const chatRes = await req('POST', '/chats', {
      token: alice.token,
      body: { kind: 'group', title: 'Секретный круг', member_ids: [bob.userId] },
    });
    assert.equal(chatRes.status, 200);
    const chatId = chatRes.json.id;

    // Eve cannot view keys or enable E2EE
    assert.equal((await req('GET', `/e2ee/chats/${chatId}/keys`, { token: eve.token })).status, 403);
    assert.equal((await req('POST', `/e2ee/chats/${chatId}/enable`, { token: eve.token })).status, 403);

    // Regular member Bob cannot enable group E2EE; owner Alice can
    assert.equal((await req('POST', `/e2ee/chats/${chatId}/enable`, { token: bob.token })).status, 403);
    const enRes = await req('POST', `/e2ee/chats/${chatId}/enable`, { token: alice.token });
    assert.equal(enRes.status, 200);
    assert.equal(enRes.json.e2ee_enabled, true);

    // Both Alice and Bob see identical safety fingerprint
    const aKeys = await req('GET', `/e2ee/chats/${chatId}/keys`, { token: alice.token });
    const bKeys = await req('GET', `/e2ee/chats/${chatId}/keys`, { token: bob.token });
    assert.equal(aKeys.json.safety_fingerprint, bKeys.json.safety_fingerprint);
    assert.ok(aKeys.json.safety_fingerprint);

    // Store encrypted message envelope (plaintext NEVER sent to server)
    const aesKey = await globalThis.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const secretPlain = 'Секретное сообщение 42!';
    const envelope = await e2eeClient.encryptChatText(aesKey, secretPlain);
    const msgRes = await req('POST', `/e2ee/chats/${chatId}/messages`, {
      token: alice.token,
      body: { envelope },
    });
    assert.equal(msgRes.status, 200);
    assert.equal(msgRes.json.msg_type, 'e2ee');
    assert.ok(msgRes.json.body.startsWith('e2ee_v1:'));
    assert.ok(!msgRes.json.body.includes(secretPlain));

    // Decrypt back locally and match exact plaintext
    const storedEnv = JSON.parse(msgRes.json.body.slice('e2ee_v1:'.length));
    const decrypted = await e2eeClient.decryptChatText(aesKey, storedEnv);
    assert.equal(decrypted, secretPlain);

    // Recovery phrase encrypted backup round-trip (rejects weak iterations)
    const phrase = e2eeClient.generateRecoveryPhrase(12);
    const backup = await e2eeClient.encryptPrivateKeyBackup(alicePriv, phrase);
    const weak = await req('PUT', '/e2ee/recovery-backup', {
      token: alice.token,
      body: { ...backup, iterations: 1000 },
    });
    assert.equal(weak.status, 400);
    assert.equal((await req('PUT', '/e2ee/recovery-backup', { token: alice.token, body: backup })).status, 200);
    const fetched = await req('GET', '/e2ee/recovery-backup', { token: alice.token });
    assert.equal(fetched.status, 200);
    const restoredPriv = await e2eeClient.decryptPrivateKeyBackup(fetched.json.backup, phrase);
    assert.equal(restoredPriv.d, alicePriv.d);

    // Verify SW v28 registers E2EE modules
    const sw = fs.readFileSync(path.join(process.cwd(), 'frontend', 'sw.js'), 'utf8');
    assert.match(sw, /const CACHE_NAME = 'krug-shell-v(2[8-9]|[3-9]\d)'/);
    assert.ok(sw.includes("'/e2ee.js'"));
    assert.ok(sw.includes("'/modals/e2ee-modals.js'"));
  });
});
