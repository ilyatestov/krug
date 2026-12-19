import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import {
  enqueueOfflineMessage,
  getOfflineQueueStorageKey,
  readOfflineQueue,
  removeOfflineMessagesByIds,
  writeOfflineQueue,
} from '../frontend/format.js';
import { createApp } from '../server.ts';
import { cacheClear, initRedisClient } from '../src/cache.ts';
import { startFileRetentionScheduler, stopFileRetentionScheduler } from '../src/files.ts';
import { clearSmtpDeliveryHistory, enqueueSmtpEmail } from '../src/mailer.ts';
import { db, resetStore } from '../src/store.ts';
import { attachWebSocket } from '../src/ws.ts';

function encodeSimple(s: string) {
  return `+${s}\r\n`;
}
function encodeBulk(s: string | null) {
  if (s === null) return '$-1\r\n';
  return `$${Buffer.byteLength(s, 'utf-8')}\r\n${s}\r\n`;
}
function encodeInt(n: number) {
  return `:${n}\r\n`;
}
function parseRespCommands(buf: Buffer): { cmds: string[][]; rest: Buffer } {
  const cmds: string[][] = [];
  let offset = 0;
  while (offset < buf.length) {
    if (buf[offset] !== 42) break;
    const firstCrLf = buf.indexOf('\r\n', offset);
    if (firstCrLf === -1) break;
    const count = Number(buf.subarray(offset + 1, firstCrLf).toString('utf-8'));
    let pos = firstCrLf + 2;
    const args: string[] = [];
    let incomplete = false;
    for (let i = 0; i < count; i++) {
      if (pos >= buf.length || buf[pos] !== 36) {
        incomplete = true;
        break;
      }
      const lenCrLf = buf.indexOf('\r\n', pos);
      if (lenCrLf === -1) {
        incomplete = true;
        break;
      }
      const len = Number(buf.subarray(pos + 1, lenCrLf).toString('utf-8'));
      const dataStart = lenCrLf + 2;
      const dataEnd = dataStart + len;
      if (buf.length < dataEnd + 2) {
        incomplete = true;
        break;
      }
      args.push(buf.subarray(dataStart, dataEnd).toString('utf-8'));
      pos = dataEnd + 2;
    }
    if (incomplete) break;
    cmds.push(args);
    offset = pos;
  }
  return { cmds, rest: buf.subarray(offset) };
}

function startMockRedis(): Promise<{ url: string; kv: Map<string, string>; close: () => Promise<void> }> {
  const kv = new Map<string, string>();
  const activeSockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    activeSockets.add(sock);
    let rx = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      const parsed = parseRespCommands(rx);
      rx = parsed.rest;
      for (const args of parsed.cmds) {
        const op = (args[0] || '').toUpperCase();
        if (op === 'PING') sock.write(encodeSimple('PONG'));
        else if (op === 'AUTH' || op === 'SELECT') sock.write(encodeSimple('OK'));
        else if (op === 'SET') {
          kv.set(args[1], args[2]);
          sock.write(encodeSimple('OK'));
        } else if (op === 'GET') {
          const val = kv.get(args[1]);
          sock.write(encodeBulk(val === undefined ? null : val));
        } else if (op === 'DEL') {
          sock.write(encodeInt(kv.delete(args[1]) ? 1 : 0));
        } else {
          sock.write(encodeSimple('OK'));
        }
      }
    });
    sock.on('close', () => activeSockets.delete(sock));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        url: `redis://127.0.0.1:${addr.port}/0`,
        kv,
        close: () =>
          new Promise<void>((res) => {
            for (const s of activeSockets) s.destroy();
            server.close(() => res());
          }),
      });
    });
  });
}

function startFlakyMockSmtpServer(failFirstConnections = 1): Promise<{
  port: number;
  received: string[];
  attemptsSeen: number;
  getAttempts: () => number;
  close: () => Promise<void>;
}> {
  const received: string[] = [];
  let attemptsSeen = 0;
  const activeSockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    activeSockets.add(sock);
    sock.on('close', () => activeSockets.delete(sock));
    attemptsSeen += 1;
    if (attemptsSeen <= failFirstConnections) {
      sock.write('421 Temporary service unavailable\r\n');
      sock.end();
      return;
    }

    let dataMode = false;
    let bodyBuf = '';
    sock.write('220 flaky.smtp.local ESMTP\r\n');
    sock.on('data', (chunk) => {
      const text = chunk.toString('utf-8');
      if (dataMode) {
        bodyBuf += text;
        if (bodyBuf.includes('\r\n.\r\n')) {
          received.push(bodyBuf);
          dataMode = false;
          bodyBuf = '';
          sock.write('250 OK queued\r\n');
        }
        return;
      }
      for (const line of text.split('\r\n').filter(Boolean)) {
        const upper = line.toUpperCase();
        if (upper === 'DATA') {
          dataMode = true;
          sock.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          sock.write('221 Bye\r\n');
          sock.end();
        } else {
          sock.write('250 OK\r\n');
        }
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        received,
        attemptsSeen,
        getAttempts: () => attemptsSeen,
        close: () =>
          new Promise<void>((res) => {
            for (const s of activeSockets) s.destroy();
            server.close(() => res());
          }),
      });
    });
  });
}

describe('Block 8: Shared Redis Sessions, SMTP Retries, File Quotas/Retention, Offline Queue & OpenAPI 3.1', () => {
  let server: http.Server;
  let baseUrl = '';
  let wsBaseUrl = '';
  let tmpDir = '';

  const savedEnv: Record<string, string | undefined> = {
    KRUG_BACKUP_DIR: process.env.KRUG_BACKUP_DIR,
    KRUG_ADMIN_PASSWORD: process.env.KRUG_ADMIN_PASSWORD,
    KRUG_SMTP_HOST: process.env.KRUG_SMTP_HOST,
    KRUG_SMTP_PORT: process.env.KRUG_SMTP_PORT,
    KRUG_SMTP_RETRY_MS: process.env.KRUG_SMTP_RETRY_MS,
    KRUG_MAX_USER_STORAGE_BYTES: process.env.KRUG_MAX_USER_STORAGE_BYTES,
    KRUG_MAX_CHAT_STORAGE_BYTES: process.env.KRUG_MAX_CHAT_STORAGE_BYTES,
  };

  before(async () => {
    resetStore();
    cacheClear();
    clearSmtpDeliveryHistory();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-block8-'));
    process.env.KRUG_BACKUP_DIR = path.join(tmpDir, 'backups');
    process.env.KRUG_ADMIN_PASSWORD = 'block8-admin-pass';

    const app = createApp();
    server = http.createServer(app);
    attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as net.AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    stopFileRetentionScheduler();
    initRedisClient('');
    clearSmtpDeliveryHistory();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetStore();
    cacheClear();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(route: string, options: { method?: string; token?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = {};
    if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${route}`, {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, headers: res.headers, json, text };
  }

  it('looks up shared sessions in Redis for HTTP and WebSocket even after local session eviction', async () => {
    const mockRedis = await startMockRedis();
    initRedisClient(mockRedis.url);

    try {
      const reg = await api('/auth/register', {
        method: 'POST',
        body: { username: 'b8_redis_user', password: 'Password123!' },
      });
      assert.equal(reg.status, 200);

      const login = await api('/auth/login', {
        method: 'POST',
        body: { username: 'b8_redis_user', password: 'Password123!' },
      });
      assert.equal(login.status, 200);
      const token = String(login.json.token);

      // Give fire-and-forget cacheSet -> Redis write a moment to complete
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(mockRedis.kv.size >= 1);

      // Simulate another server instance by wiping local session maps & local cache
      db.sessions.clear();
      db.sessionsByTokenHash.clear();
      cacheClear();

      const me = await api('/auth/me', { token });
      assert.equal(me.status, 200);
      assert.equal(me.json.username, 'b8_redis_user');

      // Evict local cache again and verify WebSocket handshake resolves session from Redis
      db.sessions.clear();
      db.sessionsByTokenHash.clear();
      cacheClear();

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as { event: string; user_id?: number };
          if (msg.event === 'connected') {
            assert.equal(msg.user_id, reg.json.user.id);
            ws.close();
          }
        });
        ws.on('close', () => resolve());
        ws.on('error', reject);
      });

      // Logout clears session across local store and Redis
      const out = await api('/auth/logout', { method: 'POST', token });
      assert.equal(out.status, 200);
      await new Promise((r) => setTimeout(r, 40));
      db.sessions.clear();
      db.sessionsByTokenHash.clear();
      cacheClear();

      const afterLogout = await api('/auth/me', { token });
      assert.equal(afterLogout.status, 401);
    } finally {
      initRedisClient('');
      await mockRedis.close();
    }
  });

  it('queues SMTP emails with exponential retry backoff and tracks delivery history for admin', async () => {
    const smtp = await startFlakyMockSmtpServer(1);
    process.env.KRUG_SMTP_HOST = '127.0.0.1';
    process.env.KRUG_SMTP_PORT = String(smtp.port);
    process.env.KRUG_SMTP_RETRY_MS = '15';

    try {
      const record = enqueueSmtpEmail({
        to: 'ops@krug.local',
        subject: 'Block 8 Retry Test',
        text: 'Testing async SMTP retry queue',
      });
      assert.equal(record.status, 'pending');

      await new Promise((r) => setTimeout(r, 120));
      assert.equal(record.status, 'sent');
      assert.equal(record.attempts, 2);
      assert.equal(record.last_error, null);
      assert.equal(smtp.getAttempts(), 2);
      assert.equal(smtp.received.length, 1);

      const login = await api('/auth/login', {
        method: 'POST',
        body: { username: 'b8_redis_user', password: 'Password123!' },
      });
      const token = String(login.json.token);
      await api('/auth/claim-admin', {
        method: 'POST',
        token,
        body: { passcode: 'block8-admin-pass' },
      });

      const hist = await api('/admin/smtp-deliveries', { token });
      assert.equal(hist.status, 200);
      assert.ok(Array.isArray(hist.json.deliveries));
      assert.equal(hist.json.deliveries[0].status, 'sent');
      assert.equal(hist.json.deliveries[0].attempts, 2);
    } finally {
      delete process.env.KRUG_SMTP_HOST;
      delete process.env.KRUG_SMTP_PORT;
      delete process.env.KRUG_SMTP_RETRY_MS;
      await smtp.close();
    }
  });

  it('enforces per-user & per-chat storage quotas and runs scheduled file retention cleanup', async () => {
    await api('/auth/register', {
      method: 'POST',
      body: { username: 'b8_quota_alice', password: 'Password123!' },
    });
    const regBob = await api('/auth/register', {
      method: 'POST',
      body: { username: 'b8_quota_bob', password: 'Password123!' },
    });
    const bobId = regBob.json.user.id as number;

    const loginAlice = await api('/auth/login', {
      method: 'POST',
      body: { username: 'b8_quota_alice', password: 'Password123!' },
    });
    const loginBob = await api('/auth/login', {
      method: 'POST',
      body: { username: 'b8_quota_bob', password: 'Password123!' },
    });
    const tokenAlice = String(loginAlice.json.token);
    const tokenBob = String(loginBob.json.token);

    const chatRes = await api('/chats/', {
      method: 'POST',
      token: tokenAlice,
      body: { kind: 'group', title: 'Квота-чат', member_ids: [bobId] },
    });
    const chatId = chatRes.json.id as number;

    process.env.KRUG_MAX_USER_STORAGE_BYTES = '2048';
    process.env.KRUG_MAX_CHAT_STORAGE_BYTES = '3072';

    try {
      const payload1500 = Buffer.alloc(1500, 'a').toString('base64');
      const up1 = await api(`/files/upload?chat_id=${chatId}`, {
        method: 'POST',
        token: tokenAlice,
        body: { filename: 'part1.txt', mime_type: 'text/plain', content_base64: payload1500 },
      });
      assert.equal(up1.status, 200);

      const quotaRes = await api(`/files/quota?chat_id=${chatId}`, { token: tokenAlice });
      assert.equal(quotaRes.status, 200);
      assert.equal(quotaRes.json.user_used_bytes, 1500);
      assert.equal(quotaRes.json.user_quota_bytes, 2048);
      assert.equal(quotaRes.json.chat_used_bytes, 1500);
      assert.equal(quotaRes.json.chat_quota_bytes, 3072);

      // Exceeds Alice user quota (1500 + 1000 > 2048)
      const payload1000 = Buffer.alloc(1000, 'b').toString('base64');
      const upUserLimit = await api(`/files/upload?chat_id=${chatId}`, {
        method: 'POST',
        token: tokenAlice,
        body: { filename: 'over_user.txt', mime_type: 'text/plain', content_base64: payload1000 },
      });
      assert.equal(upUserLimit.status, 413);

      // Bob uploads 1000 bytes (chat usage becomes 2500 <= 3072 -> 200)
      const upBob1 = await api(`/files/upload?chat_id=${chatId}`, {
        method: 'POST',
        token: tokenBob,
        body: { filename: 'bob1.txt', mime_type: 'text/plain', content_base64: payload1000 },
      });
      assert.equal(upBob1.status, 200);

      // Bob uploads another 1000 bytes (Bob user usage would be 2000 <= 2048, but chat usage would be 3500 > 3072 -> 413)
      const upChatLimit = await api(`/files/upload?chat_id=${chatId}`, {
        method: 'POST',
        token: tokenBob,
        body: { filename: 'over_chat.txt', mime_type: 'text/plain', content_base64: payload1000 },
      });
      assert.equal(upChatLimit.status, 413);

      // Scheduled retention cleanup removes expired attachment
      const shortTtlRes = await api(`/files/upload?chat_id=${chatId}&ttl_seconds=0.05`, {
        method: 'POST',
        token: tokenBob,
        body: { filename: 'ephemeral.txt', mime_type: 'text/plain', content_base64: Buffer.from('bye').toString('base64') },
      });
      assert.equal(shortTtlRes.status, 200);
      const shortFileId = shortTtlRes.json.id as number;
      assert.ok(db.files.has(shortFileId));

      startFileRetentionScheduler(50);
      await new Promise((r) => setTimeout(r, 130));
      assert.equal(db.files.has(shortFileId), false);
    } finally {
      stopFileRetentionScheduler();
      delete process.env.KRUG_MAX_USER_STORAGE_BYTES;
      delete process.env.KRUG_MAX_CHAT_STORAGE_BYTES;
    }
  });

  it('persists offline queue messages across simulated reloads and keeps sw.js cache updated', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };

    assert.equal(getOfflineQueueStorageKey(7), 'krug_offline_queue_7');
    enqueueOfflineMessage(storage, 7, 12, { body: 'Первое офлайн сообщение' });
    const afterSecond = enqueueOfflineMessage(storage, 7, 15, { body: 'Второе офлайн сообщение' });
    assert.equal(afterSecond.length, 2);

    // Reload recovery reads same queued messages from storage
    const reloaded = readOfflineQueue(storage, 7);
    assert.equal(reloaded.length, 2);
    assert.equal(reloaded[0].chatId, 12);
    assert.equal(reloaded[1].payload.body, 'Второе офлайн сообщение');

    // Partial removal after sending first item
    const remaining = removeOfflineMessagesByIds(storage, 7, [reloaded[0].id]);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, reloaded[1].id);

    // Clearing queue deletes key
    writeOfflineQueue(storage, 7, []);
    assert.equal(store.has('krug_offline_queue_7'), false);

    // Corrupt JSON resilient fallback
    store.set('krug_offline_queue_7', '{broken-json');
    assert.deepEqual(readOfflineQueue(storage, 7), []);

    const swContent = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'frontend/sw.js'), 'utf-8');
    assert.match(swContent, /krug-shell-v(?:[1-9]\d+|[3-9])/);
    assert.ok(swContent.includes("addEventListener('push'"));
  });

  it('serves valid OpenAPI 3.1 YAML specification and interactive HTML /api/docs', async () => {
    const apiRoot = await api('/api');
    assert.equal(apiRoot.status, 200);
    assert.equal(apiRoot.json.openapi, '/openapi.yaml');
    assert.equal(apiRoot.json.docs, '/api/docs');

    const yamlRes = await api('/openapi.yaml');
    assert.equal(yamlRes.status, 200);
    assert.ok((yamlRes.headers.get('content-type') || '').includes('yaml'));
    assert.ok(yamlRes.text.includes('openapi: 3.1.0'));
    assert.ok(yamlRes.text.includes('/auth/login:'));
    assert.ok(yamlRes.text.includes('/files/quota:'));
    assert.ok(yamlRes.text.includes('/admin/smtp-deliveries:'));

    const docsRes = await api('/api/docs');
    assert.equal(docsRes.status, 200);
    assert.ok((docsRes.headers.get('content-type') || '').includes('text/html'));
    assert.ok(docsRes.text.includes('/openapi.yaml'));
    assert.ok(docsRes.text.includes('OpenAPI 3.1'));
  });
});
