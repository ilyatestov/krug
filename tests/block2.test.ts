import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { createApp } from '../server.ts';
import {
  flushPersistenceSync,
  getBackupDir,
  restoreLatestBackupIfEmpty,
} from '../src/backup.ts';
import { cacheClear } from '../src/cache.ts';
import { getEncryptionKeyPath, validateProductionEncryptionConfig } from '../src/files.ts';
import { clearPushSubscriptions, getVapidPath, getVapidPublicKey } from '../src/push.ts';
import { db, resetStore } from '../src/store.ts';
import { attachWebSocket } from '../src/ws.ts';

function withTempEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const backup: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    backup[key] = process.env[key];
    const next = vars[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  const restore = () => {
    for (const key of Object.keys(vars)) {
      const prev = backup[key];
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).finally === 'function') {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

describe('Block 2: Free Deploy Persistence, Security, WS & GraphQL Parity', () => {
  let server: http.Server;
  let baseUrl = '';
  let wsBaseUrl = '';
  let tempDataDir = '';

  async function reqJson(
    reqPath: string,
    options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ) {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method: options.method || 'GET',
      headers,
      body,
    });
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { status: res.status, headers: res.headers, data: data as Record<string, unknown> };
  }

  before(async () => {
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-block2-'));
    process.env['KRUG_DATA_DIR'] = tempDataDir;
    delete process.env['KRUG_BACKUP_DIR'];
    delete process.env['KRUG_SQLITE_PATH'];
    process.env['KRUG_AUTO_PERSIST'] = '1';
    process.env['KRUG_AUTO_RESTORE'] = '0';

    resetStore();
    cacheClear();
    clearPushSubscriptions();

    const app = createApp();
    server = http.createServer(app);
    attachWebSocket(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as net.AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    delete process.env['KRUG_DATA_DIR'];
    delete process.env['KRUG_AUTO_PERSIST'];
    delete process.env['KRUG_AUTO_RESTORE'];
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  });

  it('uses ./data/backups by default, persists encryption.key (0600) & vapid.json (0600), and auto-restores full user+message+file state', async () => {
    await withTempEnv(
      { KRUG_DATA_DIR: undefined, KRUG_BACKUP_DIR: undefined },
      () => {
        assert.equal(getBackupDir(), path.resolve(process.cwd(), 'data', 'backups'));
      }
    );

    // Production defaults to persistent data/encryption.key when KRUG_FILE_ENCRYPTION_KEY is absent (Cloud Run / Docker)
    // and enforces strict fail-fast when KRUG_REQUIRE_ENCRYPTION_KEY=1
    await withTempEnv(
      { NODE_ENV: 'production', KRUG_FILE_ENCRYPTION_KEY: undefined, KRUG_REQUIRE_ENCRYPTION_KEY: undefined },
      () => {
        assert.doesNotThrow(() => validateProductionEncryptionConfig());
        assert.doesNotThrow(() => createApp());
      }
    );
    await withTempEnv(
      { NODE_ENV: 'production', KRUG_FILE_ENCRYPTION_KEY: undefined, KRUG_REQUIRE_ENCRYPTION_KEY: '1' },
      () => {
        assert.throws(() => validateProductionEncryptionConfig(), /KRUG_FILE_ENCRYPTION_KEY/);
        assert.throws(() => createApp(), /KRUG_FILE_ENCRYPTION_KEY/);
      }
    );

    // VAPID key persisted in data/vapid.json with 0600 permissions
    const pub1 = getVapidPublicKey();
    assert.ok(pub1.length > 40);
    assert.ok(fs.existsSync(getVapidPath()));
    assert.equal(fs.statSync(getVapidPath()).mode & 0o777, 0o600);
    assert.equal(getVapidPublicKey(), pub1);

    // Register, upload file, send message
    const reg = await reqJson('/auth/register', {
      method: 'POST',
      body: { username: 'persist_alice', password: 'Password123!' },
    });
    assert.equal(reg.status, 200);

    const reg2 = await reqJson('/auth/register', {
      method: 'POST',
      body: { username: 'persist_bob', password: 'Password123!' },
    });
    assert.equal(reg2.status, 200);

    const login = await reqJson('/auth/login', {
      method: 'POST',
      body: { username: 'persist_alice', password: 'Password123!' },
    });
    assert.equal(login.status, 200);
    const token = String(login.data.token);

    const chatsRes = await reqJson('/chats/', { token });
    const chatId = ((chatsRes.data.items as Array<{ chat: { id: number } }>)[0]).chat.id;

    const upload = await reqJson('/files/upload', {
      method: 'POST',
      token,
      body: {
        chat_id: chatId,
        filename: 'hello.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('Секретный текст для проверки рестарта').toString('base64'),
      },
    });
    assert.equal(upload.status, 200);
    const fileId = Number(upload.data.id);
    assert.ok(fs.existsSync(getEncryptionKeyPath()));
    assert.equal(fs.statSync(getEncryptionKeyPath()).mode & 0o777, 0o600);

    const sent = await reqJson(`/chats/${chatId}/messages`, {
      method: 'POST',
      token,
      body: { body: 'Сообщение до рестарта', file_id: fileId },
    });
    assert.equal(sent.status, 200);

    // Flush explicitly & simulate clean server restart (wipe in-memory store, then auto-restore)
    flushPersistenceSync();
    resetStore();
    assert.equal(db.users.size, 0);

    // KRUG_AUTO_RESTORE=0 must NOT restore
    await withTempEnv({ KRUG_AUTO_RESTORE: '0' }, () => {
      const skipped = restoreLatestBackupIfEmpty();
      assert.equal(skipped.restored, false);
      assert.equal(db.users.size, 0);
    });

    // KRUG_AUTO_RESTORE=1 restores users, messages, encrypted files, and sessions
    await withTempEnv({ KRUG_AUTO_RESTORE: '1' }, () => {
      const restored = restoreLatestBackupIfEmpty();
      assert.equal(restored.restored, true);
      assert.equal(restored.restored_users, 2);
      assert.ok(restored.restored_messages >= 2);
    });

    // Login again with the same password and verify message + decrypted file survived
    const loginAfter = await reqJson('/auth/login', {
      method: 'POST',
      body: { username: 'persist_alice', password: 'Password123!' },
    });
    assert.equal(loginAfter.status, 200);
    const tokenAfter = String(loginAfter.data.token);

    const msgsAfter = await reqJson(`/chats/${chatId}/messages`, { token: tokenAfter });
    assert.equal(msgsAfter.status, 200);
    const items = msgsAfter.data as unknown as Array<{ body: string }>;
    assert.ok(items.some((m) => m.body === 'Сообщение до рестарта'));

    const dlRes = await fetch(`${baseUrl}/files/${fileId}`, {
      headers: { Authorization: `Bearer ${tokenAfter}` },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), 'Секретный текст для проверки рестарта');
  });

  it('enforces WebSocket Origin check, 64 KB maxPayload, and client exponential backoff reconnect', async () => {
    const aliceLogin = await reqJson('/auth/login', {
      method: 'POST',
      body: { username: 'persist_alice', password: 'Password123!' },
    });
    assert.equal(aliceLogin.status, 200);
    const aliceToken = String(aliceLogin.data.token);

    // Foreign Origin must fail WS handshake
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${wsBaseUrl}/ws`, {
            origin: 'https://evil.example',
            headers: { Authorization: `Bearer ${aliceToken}` },
          });
          ws.on('open', () => {
            ws.close();
            resolve();
          });
          ws.on('error', reject);
        })
    );

    // Same-origin connects, then > 64 KB payload triggers maxPayload close
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws`, {
        origin: baseUrl,
        headers: { Authorization: `Bearer ${aliceToken}` },
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { event?: string };
        if (msg.event === 'connected') {
          const oversized = JSON.stringify({ event: 'typing', pad: 'x'.repeat(70 * 1024) });
          ws.send(oversized);
        }
      });
      ws.on('close', (code) => {
        assert.equal(code, 1009);
        resolve();
      });
      ws.on('error', () => resolve());
      setTimeout(() => reject(new Error('WS maxPayload timeout')), 3000).unref();
    });

    // Verify frontend exponential backoff code (extracted into frontend/realtime.js)
    const appJs = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'frontend/app.js'), 'utf-8');
    const realtimeJs = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'frontend/realtime.js'), 'utf-8');
    assert.ok(appJs.includes('/realtime.js'));
    assert.ok(realtimeJs.includes('wsReconnectAttempt'));
    assert.ok(realtimeJs.includes('500 * Math.pow(2, wsReconnectAttempt)'));
    assert.ok(realtimeJs.includes('30000'));
  });

  it('unifies GraphQL sendMessage with REST (4000 char limit, notifications, enriched sender_username)', async () => {
    const login = await reqJson('/auth/login', {
      method: 'POST',
      body: { username: 'persist_alice', password: 'Password123!' },
    });
    assert.equal(login.status, 200);
    const token = String(login.data.token);
    const chatsRes = await reqJson('/chats/', { token });
    const chatId = ((chatsRes.data.items as Array<{ chat: { id: number } }>)[0]).chat.id;

    // Exceeds 4000 chars -> rejected
    const tooLong = await reqJson('/graphql', {
      method: 'POST',
      token,
      body: {
        query: 'mutation Send($chatId: Int!, $body: String!) { sendMessage(chatId: $chatId, body: $body) { id } }',
        variables: { chatId, body: 'а'.repeat(4001) },
      },
    });
    assert.equal(tooLong.status, 400);

    const prevNotifCount = db.notifications.length;
    const valid = await reqJson('/graphql', {
      method: 'POST',
      token,
      body: {
        query: 'mutation Send($chatId: Int!, $body: String!) { sendMessage(chatId: $chatId, body: $body) { id body sender_username } }',
        variables: { chatId, body: 'Привет через GraphQL!' },
      },
    });
    assert.equal(valid.status, 200);
    const sent = ((valid.data.data as { sendMessage: { id: number; body: string; sender_username: string } })).sendMessage;
    assert.equal(sent.body, 'Привет через GraphQL!');
    assert.equal(sent.sender_username, 'persist_alice');
    assert.ok(db.notifications.length > prevNotifCount);
  });

  it('blocks foreign CORS origins with credentials, keeps trust proxy off by default, and restricts unconfigured claim-admin', async () => {
    const foreignCors = await reqJson('/health', {
      headers: { Origin: 'https://evil.attacker.example' },
    });
    assert.equal(foreignCors.status, 200);
    assert.equal(foreignCors.headers.get('access-control-allow-origin'), null);
    assert.equal(foreignCors.headers.get('access-control-allow-credentials'), null);

    const sameOriginCors = await reqJson('/health', {
      headers: { Origin: baseUrl },
    });
    assert.equal(sameOriginCors.status, 200);
    assert.equal(sameOriginCors.headers.get('access-control-allow-origin'), baseUrl);
    assert.equal(sameOriginCors.headers.get('access-control-allow-credentials'), 'true');

    // Non-initial user (persist_bob, id=2) cannot claim admin without KRUG_ADMIN_PASSWORD
    const bobLogin = await reqJson('/auth/login', {
      method: 'POST',
      body: { username: 'persist_bob', password: 'Password123!' },
    });
    assert.equal(bobLogin.status, 200);
    const bobToken = String(bobLogin.data.token);
    const deniedClaim = await reqJson('/auth/claim-admin', {
      method: 'POST',
      token: bobToken,
      body: {},
    });
    assert.equal(deniedClaim.status, 403);

    // Trust proxy default false: spoofed X-Forwarded-For does not bypass IP rate limit
    for (let i = 0; i < 25; i++) {
      await reqJson('/auth/login', {
        method: 'POST',
        headers: { 'X-Forwarded-For': `203.0.113.${i + 1}` },
        body: { username: `ghost_ip_${i}`, password: 'wrongpass' },
      });
    }
    const blockedSpoof = await reqJson('/auth/login', {
      method: 'POST',
      headers: { 'X-Forwarded-For': '198.51.100.77' },
      body: { username: 'ghost_ip_next', password: 'wrongpass' },
    });
    assert.equal(blockedSpoof.status, 429);
  });
});
