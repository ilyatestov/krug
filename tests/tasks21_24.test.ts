import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { createApp } from '../server.ts';
import { exportStoreSnapshot, restoreStoreSnapshot } from '../src/backup.ts';
import {
  cacheClear,
  cacheStats,
  initRedisClient,
  isRedisEnabled,
  redis,
} from '../src/cache.ts';
import { isDatabaseConfigured } from '../src/db/index.ts';
import {
  isDbPersistenceActive,
  markDbHydrated,
  upsertFirebaseUser,
} from '../src/db/repository.ts';
import * as schema from '../src/db/schema.ts';
import { sendSmtpEmail } from '../src/mailer.ts';
import { consumeOAuthState, issueOAuthState } from '../src/oauth.ts';
import { clearPushSubscriptions, createVapidJwt, getVapidPublicKey } from '../src/push.ts';
import { parseRedisUrl, RedisRespClient } from '../src/redis.ts';
import {
  clearMemoryObjects,
  deleteEncryptedObject,
  getEncryptedObject,
  getStorageDriver,
  putEncryptedObject,
} from '../src/storage.ts';
import { db, resetStore } from '../src/store.ts';
import { formatWebhookPayload } from '../src/webhooks.ts';
import { attachWebSocket, broadcastChat } from '../src/ws.ts';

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
function encodeArray(items: string[]) {
  return `*${items.length}\r\n${items.map((x) => encodeBulk(x)).join('')}`;
}

function parseRespCommands(buf: Buffer): { cmds: string[][]; rest: Buffer } {
  const cmds: string[][] = [];
  let offset = 0;
  while (offset < buf.length) {
    if (buf[offset] !== 42) break; // '*'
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

function startMockRedisServer(): Promise<{
  url: string;
  kv: Map<string, string>;
  close: () => Promise<void>;
}> {
  const kv = new Map<string, string>();
  const counters = new Map<string, number>();
  const subscribers = new Map<string, Set<net.Socket>>();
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
        if (op === 'PING') {
          sock.write(encodeSimple('PONG'));
        } else if (op === 'AUTH' || op === 'SELECT') {
          sock.write(encodeSimple('OK'));
        } else if (op === 'SET') {
          kv.set(args[1], args[2]);
          sock.write(encodeSimple('OK'));
        } else if (op === 'GET') {
          const v = kv.get(args[1]);
          sock.write(encodeBulk(v === undefined ? null : v));
        } else if (op === 'DEL') {
          const had = kv.delete(args[1]) || counters.delete(args[1]);
          sock.write(encodeInt(had ? 1 : 0));
        } else if (op === 'INCR') {
          const n = (counters.get(args[1]) || 0) + 1;
          counters.set(args[1], n);
          sock.write(encodeInt(n));
        } else if (op === 'EXPIRE') {
          sock.write(encodeInt(1));
        } else if (op === 'SUBSCRIBE') {
          const ch = args[1];
          let set = subscribers.get(ch);
          if (!set) {
            set = new Set();
            subscribers.set(ch, set);
          }
          set.add(sock);
          sock.write(`*3\r\n${encodeBulk('subscribe')}${encodeBulk(ch)}${encodeInt(1)}`);
        } else if (op === 'PUBLISH') {
          const ch = args[1];
          const payload = args[2];
          const set = subscribers.get(ch);
          let sent = 0;
          if (set) {
            for (const subSock of set) {
              if (!subSock.destroyed) {
                subSock.write(encodeArray(['message', ch, payload]));
                sent += 1;
              }
            }
          }
          sock.write(encodeInt(sent));
        } else {
          sock.write(encodeSimple('OK'));
        }
      }
    });
    sock.on('close', () => {
      activeSockets.delete(sock);
      for (const set of subscribers.values()) set.delete(sock);
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        url: `redis://127.0.0.1:${addr.port}/0`,
        kv,
        close: () =>
          new Promise<void>((res) => {
            for (const s of activeSockets) {
              if (!s.destroyed) s.destroy();
            }
            server.close(() => res());
          }),
      });
    });
  });
}

function startMockSmtpServer(): Promise<{
  port: number;
  received: string[];
  close: () => Promise<void>;
}> {
  const received: string[] = [];
  const activeSockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    activeSockets.add(sock);
    sock.on('close', () => activeSockets.delete(sock));
    let dataMode = false;
    let bodyBuf = '';
    sock.write('220 mock.smtp.local ESMTP\r\n');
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
      const lines = text.split('\r\n').filter(Boolean);
      for (const line of lines) {
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) {
          sock.write('250 OK\r\n');
        } else if (upper === 'DATA') {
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
        close: () =>
          new Promise<void>((res) => {
            for (const s of activeSockets) {
              if (!s.destroyed) s.destroy();
            }
            server.close(() => res());
          }),
      });
    });
  });
}

describe('Tasks 21–24: Persistence, Distributed Redis, OAuth/Push/Alerts, DevOps', () => {
  let server: http.Server;
  let baseUrl = '';
  let wsBaseUrl = '';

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
    return { status: res.status, data: data as Record<string, unknown> };
  }

  before(async () => {
    resetStore();
    cacheClear();
    clearPushSubscriptions();
    clearMemoryObjects();
    markDbHydrated(false);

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
    initRedisClient('');
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('Task 21: Drizzle schema tables, config guard, Firebase user upsert & snapshot restart persistence', async () => {
    // 16 schema tables defined
    const expectedTables = [
      'users',
      'sessions',
      'chats',
      'chatMembers',
      'messages',
      'messageEdits',
      'reactions',
      'files',
      'notifications',
      'pushSubscriptions',
      'userGroups',
      'groupMembers',
      'webhooks',
      'webhookDeliveries',
      'auditLog',
      'schemaMigrations',
    ] as const;
    for (const t of expectedTables) {
      assert.ok((schema as Record<string, unknown>)[t], `Missing table export: ${t}`);
    }
    const drizzleCfgSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src/db/drizzle.config.ts'), 'utf-8');
    assert.ok(drizzleCfgSrc.includes("dialect: 'postgresql'"));
    assert.ok(drizzleCfgSrc.includes('SQL_ADMIN_USER'));
    assert.equal(typeof isDatabaseConfigured(), 'boolean');
    // Test suite guard keeps live Cloud SQL isolated unless KRUG_ENABLE_DB_TESTS=1
    assert.equal(isDbPersistenceActive(), false);

    // Upsert user + simulate server restart via snapshot export/reset/restore
    const u1 = await upsertFirebaseUser('uid-google-1', 'ivan.ivanov@example.com', 'Иван Иванов', 'google');
    assert.equal(u1.username, 'ivan.ivanov');
    assert.equal(u1.display_name, 'Иван Иванов');

    const snapshot = exportStoreSnapshot();
    resetStore();
    assert.equal(db.users.size, 0);
    const restored = restoreStoreSnapshot(snapshot);
    assert.equal(restored.restored_users, 1);
    assert.equal(db.users.get(u1.id)?.email, 'ivan.ivanov@example.com');
  });

  it('Task 22: Redis RESP2 cache, atomic INCR rate limiting, WS Pub/Sub & graceful fallback + fs storage', async () => {
    const mockRedis = await startMockRedisServer();
    try {
      const parsed = parseRedisUrl(mockRedis.url);
      assert.equal(parsed?.port, Number(new URL(mockRedis.url).port));

      const client = initRedisClient(mockRedis.url);
      assert.ok(client);
      assert.equal(isRedisEnabled(), true);
      assert.equal(await client!.ping(), true);

      await redis.set('krug:test:key', { hello: 'world' }, 60);
      assert.equal(mockRedis.kv.has('krug:test:key'), true);
      const val = await redis.get<{ hello: string }>('krug:test:key');
      assert.deepEqual(val, { hello: 'world' });

      const c1 = await redis.incr('krug:rl:ip1', 60);
      const c2 = await redis.incr('krug:rl:ip1', 60);
      assert.equal(c1, 1);
      assert.equal(c2, 2);

      assert.equal(cacheStats().backend_redis, true);

      // Pub/Sub cross-instance delivery verification
      const peerSub = new RedisRespClient(mockRedis.url);
      const receivedEvents: string[] = [];
      await peerSub.subscribe('krug:ws:broadcast', (msg) => {
        receivedEvents.push(msg);
      });
      await new Promise((r) => setTimeout(r, 30));

      broadcastChat(999, { event: 'new_message', chat_id: 999, message: { id: 1, body: 'hi' } }, 0);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(receivedEvents.length, 1);
      const evt = JSON.parse(receivedEvents[0]) as { chatId: number; payload: { event: string } };
      assert.equal(evt.chatId, 999);
      assert.equal(evt.payload.event, 'new_message');
      peerSub.close();

      await redis.del('krug:test:key');
      assert.equal(mockRedis.kv.has('krug:test:key'), false);
    } finally {
      initRedisClient('');
      await mockRedis.close();
    }

    // Graceful fallback when Redis server is down
    await redis.set('krug:fallback:key', { ok: 1 }, 30);
    assert.deepEqual(await redis.get<{ ok: number }>('krug:fallback:key'), { ok: 1 });
    initRedisClient('');

    // Pluggable encrypted storage fs round-trip + traversal check
    const prevDriver = process.env['KRUG_STORAGE_DRIVER'];
    process.env['KRUG_STORAGE_DRIVER'] = 'fs';
    try {
      assert.equal(getStorageDriver(), 'fs');
      const key = `test-obj-${Date.now()}.bin`;
      const payload = Buffer.from('encrypted-aes256gcm-ciphertext');
      await putEncryptedObject(key, payload);
      const loaded = await getEncryptedObject(key);
      assert.deepEqual(loaded, payload);
      await deleteEncryptedObject(key);
      assert.equal(await getEncryptedObject(key), null);

      await assert.rejects(() => getEncryptedObject('..'));
    } finally {
      if (prevDriver === undefined) delete process.env['KRUG_STORAGE_DRIVER'];
      else process.env['KRUG_STORAGE_DRIVER'] = prevDriver;
    }
  });

  it('Task 23: OAuth CSRF state anti-replay, account linking, Web Push VAPID, SMTP & Slack/Telegram webhooks', async () => {
    // Firebase config endpoint
    const fbCfg = await reqJson('/auth/firebase-config');
    assert.equal(fbCfg.status, 200);
    assert.equal(typeof fbCfg.data.projectId, 'string');
    assert.equal(typeof fbCfg.data.apiKey, 'string');

    const providers = await reqJson('/auth/oauth/providers');
    assert.equal(providers.status, 200);
    assert.ok(Array.isArray(providers.data.providers));

    // Single-use CSRF state
    const st = issueOAuthState('github', null);
    assert.ok(consumeOAuthState('github', st));
    assert.equal(consumeOAuthState('github', st), null); // replay blocked

    // Callback rejects missing/invalid CSRF state
    const badCb = await reqJson('/auth/oauth/github/callback?state=invalid&code=abc');
    assert.equal(badCb.status, 400);

    // Register user + become admin + link OAuth account
    const reg = await reqJson('/auth/register', {
      method: 'POST',
      body: { username: 'oauth_admin', password: 'Password123!' },
    });
    assert.equal(reg.status, 200);
    const login = await reqJson('/auth/login', {
      method: 'POST',
      body: { username: 'oauth_admin', password: 'Password123!' },
    });
    const token = String(login.data.token);
    await reqJson('/auth/claim-admin', { method: 'POST', token, body: {} });

    const linkStateRes = await reqJson('/auth/oauth/link/state', {
      method: 'POST',
      token,
      body: { provider: 'github' },
    });
    assert.equal(linkStateRes.status, 200);
    const linkOk = await reqJson('/auth/oauth/link', {
      method: 'POST',
      token,
      body: { provider: 'github', state: linkStateRes.data.state, subject: 'gh-98765' },
    });
    assert.equal(linkOk.status, 200);

    // Replay of link state fails
    const linkReplay = await reqJson('/auth/oauth/link', {
      method: 'POST',
      token,
      body: { provider: 'github', state: linkStateRes.data.state, subject: 'gh-98765' },
    });
    assert.equal(linkReplay.status, 400);

    // Web Push VAPID key, JWT & subscription
    const vapidKey = getVapidPublicKey();
    assert.ok(vapidKey.length > 40);
    const jwt = createVapidJwt('https://push.example.org');
    assert.equal(jwt.split('.').length, 3);

    const keyRes = await reqJson('/users/me/push-vapid-key', { token });
    assert.equal(keyRes.status, 200);
    assert.equal(keyRes.data.public_key, vapidKey);

    const subRes = await reqJson('/users/me/push-subscribe', {
      method: 'POST',
      token,
      body: {
        endpoint: 'https://push.example.org/sub/123',
        keys: { p256dh: 'BTestKey', auth: 'TestAuth' },
      },
    });
    assert.equal(subRes.status, 200);
    assert.equal(subRes.data.total_subscriptions, 1);

    // SMTP transport & CRLF injection sanitization
    const smtp = await startMockSmtpServer();
    const prevSmtpHost = process.env['KRUG_SMTP_HOST'];
    const prevSmtpPort = process.env['KRUG_SMTP_PORT'];
    process.env['KRUG_SMTP_HOST'] = '127.0.0.1';
    process.env['KRUG_SMTP_PORT'] = String(smtp.port);
    try {
      const ok = await sendSmtpEmail({
        to: 'sec@example.com\r\nBcc: attacker@evil.test',
        subject: 'Alert\r\nX-Injected: 1',
        text: 'Security alert test body',
      });
      assert.equal(ok, true);
      assert.equal(smtp.received.length, 1);
      assert.ok(!smtp.received[0].includes('\r\nBcc:'));
      assert.ok(!smtp.received[0].includes('\r\nX-Injected:'));
    } finally {
      if (prevSmtpHost === undefined) delete process.env['KRUG_SMTP_HOST'];
      else process.env['KRUG_SMTP_HOST'] = prevSmtpHost;
      if (prevSmtpPort === undefined) delete process.env['KRUG_SMTP_PORT'];
      else process.env['KRUG_SMTP_PORT'] = prevSmtpPort;
      await smtp.close();
    }

    // Slack & Telegram webhook formatting + API creation
    const slackPayload = formatWebhookPayload('slack', 'security_alert', { ip: '1.2.3.4' });
    assert.ok(Array.isArray(slackPayload.blocks));
    assert.ok(String(slackPayload.text).includes('[Круг]'));

    const tgPayload = formatWebhookPayload(
      'telegram',
      'new_message',
      { body: '<script>hi</script>' },
      'https://api.telegram.org/botTEST/sendMessage?chat_id=-100123'
    );
    assert.equal(tgPayload.chat_id, '-100123');
    assert.equal(tgPayload.parse_mode, 'HTML');

    const hookCreate = await reqJson('/webhooks', {
      method: 'POST',
      token,
      body: { url: 'https://hooks.slack.com/services/T0/B0/XX', event: 'security_alert', channel: 'slack' },
    });
    assert.equal(hookCreate.status, 200);
    assert.equal(hookCreate.data.channel, 'slack');

    // WebSocket ping sanity check
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { event: string };
        if (msg.event === 'connected') ws.send(JSON.stringify({ event: 'ping' }));
        if (msg.event === 'pong') {
          ws.close();
          resolve();
        }
      });
      ws.on('error', reject);
    });
  });

  it('Task 24: DevOps artifacts (Dockerfile, compose, CI, Dependabot, Playwright, sw.js push) exist and are valid', async () => {
    const root = path.resolve(import.meta.dirname, '..');
    const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf-8');
    assert.ok(dockerfile.includes('USER krug'));
    assert.ok(dockerfile.includes('EXPOSE 3000'));

    const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf-8');
    assert.ok(compose.includes('postgres:16-alpine'));
    assert.ok(compose.includes('redis:7-alpine'));

    const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf-8');
    assert.ok(ci.includes('npm run lint'));
    assert.ok(ci.includes('npm test'));
    assert.ok(ci.includes('test:coverage'));

    assert.ok(fs.existsSync(path.join(root, '.github/dependabot.yml')));
    assert.ok(fs.existsSync(path.join(root, 'playwright.config.ts')));
    assert.ok(fs.existsSync(path.join(root, 'tests/e2e/krug.e2e.spec.ts')));

    const sw = fs.readFileSync(path.join(root, 'frontend/sw.js'), 'utf-8');
    assert.ok(sw.includes("addEventListener('push'"));
    assert.ok(sw.includes("addEventListener('notificationclick'"));

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('googleLoginBtn'));
  });
});
