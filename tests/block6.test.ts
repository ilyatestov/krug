import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { createApp } from '../server.ts';
import { cacheClear, initRedisClient } from '../src/cache.ts';
import { clearPushSubscriptions, encryptWebPushPayload } from '../src/push.ts';
import { RedisRespClient } from '../src/redis.ts';
import { db, resetStore } from '../src/store.ts';
import { dispatchWebhook } from '../src/webhooks.ts';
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
function encodeArray(items: string[]) {
  return `*${items.length}\r\n${items.map((x) => encodeBulk(x)).join('')}`;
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

function startMockRedisWithSubDrop(): Promise<{
  url: string;
  kv: Map<string, string>;
  dropSubscribers: () => number;
  close: () => Promise<void>;
}> {
  const kv = new Map<string, string>();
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
          sock.write(encodeInt(kv.delete(args[1]) ? 1 : 0));
        } else if (op === 'SUBSCRIBE') {
          for (const ch of args.slice(1)) {
            let set = subscribers.get(ch);
            if (!set) {
              set = new Set();
              subscribers.set(ch, set);
            }
            set.add(sock);
          }
          sock.write(encodeArray(['subscribe', args[1] || '', '1']));
        } else if (op === 'PUBLISH') {
          const ch = args[1];
          const msg = args[2];
          const set = subscribers.get(ch);
          let delivered = 0;
          if (set) {
            for (const subSock of set) {
              if (!subSock.destroyed) {
                subSock.write(encodeArray(['message', ch, msg]));
                delivered += 1;
              }
            }
          }
          sock.write(encodeInt(delivered));
        } else {
          sock.write(encodeSimple('OK'));
        }
      }
    });
    sock.on('close', () => {
      activeSockets.delete(sock);
      for (const set of subscribers.values()) {
        set.delete(sock);
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `redis://127.0.0.1:${addr.port}/0`,
        kv,
        dropSubscribers: () => {
          let dropped = 0;
          for (const set of subscribers.values()) {
            for (const s of Array.from(set)) {
              if (!s.destroyed) {
                s.destroy();
                dropped += 1;
              }
              set.delete(s);
            }
          }
          return dropped;
        },
        close: async () => {
          for (const s of activeSockets) s.destroy();
          await new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
  });
}

function decryptRfc8291Payload(packet: Buffer, uaEcdh: crypto.ECDH, authSecret: Buffer): Buffer {
  const salt = packet.subarray(0, 16);
  const asPublicLen = packet.readUInt8(20);
  const asPublic = packet.subarray(21, 21 + asPublicLen);
  const bodyAndTag = packet.subarray(21 + asPublicLen);
  const ciphertext = bodyAndTag.subarray(0, bodyAndTag.length - 16);
  const tag = bodyAndTag.subarray(bodyAndTag.length - 16);

  const uaPublic = uaEcdh.getPublicKey(null, 'uncompressed');
  const sharedSecret = uaEcdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\x00', 'ascii'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\x00', 'ascii'), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\x00', 'ascii'), 12)
  );

  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  assert.equal(padded[padded.length - 1], 0x02);
  return padded.subarray(0, padded.length - 1);
}

describe('Block 6: Redis Auto-Reconnect, Distributed Presence, RFC 8291 Web Push & Webhook Retries', () => {
  let server: http.Server;
  let baseUrl = '';
  let wsBaseUrl = '';
  let tmpDir = '';

  const savedEnv = {
    KRUG_BACKUP_DIR: process.env.KRUG_BACKUP_DIR,
    KRUG_REDIS_RECONNECT_MS: process.env.KRUG_REDIS_RECONNECT_MS,
    KRUG_WEBHOOK_RETRY_MS: process.env.KRUG_WEBHOOK_RETRY_MS,
    KRUG_ADMIN_PASSWORD: process.env.KRUG_ADMIN_PASSWORD,
  };

  function restoreEnvKey(key: keyof typeof savedEnv): void {
    const val = savedEnv[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }

  before(async () => {
    resetStore();
    cacheClear();
    clearPushSubscriptions();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-block6-'));
    process.env.KRUG_BACKUP_DIR = path.join(tmpDir, 'backups');
    process.env.KRUG_REDIS_RECONNECT_MS = '15';
    process.env.KRUG_WEBHOOK_RETRY_MS = '15';
    process.env.KRUG_ADMIN_PASSWORD = 'block6-admin-pass';

    const app = createApp();
    server = http.createServer(app);
    attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    initRedisClient('');
    clearPushSubscriptions();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetStore();
    cacheClear();
    for (const key of Object.keys(savedEnv) as Array<keyof typeof savedEnv>) {
      restoreEnvKey(key);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(route: string, options: RequestInit = {}) {
    const res = await fetch(`${baseUrl}${route}`, options);
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json, text };
  }

  it('auto-reconnects Redis subSocket and resubscribes channels after socket drop', async () => {
    const mockRedis = await startMockRedisWithSubDrop();
    const client = new RedisRespClient(mockRedis.url);
    const received: string[] = [];

    try {
      await client.subscribe('krug:reconnect:test', (msg) => {
        received.push(msg);
      });
      await new Promise((r) => setTimeout(r, 30));

      await client.publish('krug:reconnect:test', 'before-drop');
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(received, ['before-drop']);

      const dropped = mockRedis.dropSubscribers();
      assert.equal(dropped, 1);

      // Wait for exponential backoff reconnect (~15ms) and re-SUBSCRIBE
      await new Promise((r) => setTimeout(r, 90));

      await client.publish('krug:reconnect:test', 'after-reconnect');
      await new Promise((r) => setTimeout(r, 40));
      assert.deepEqual(received, ['before-drop', 'after-reconnect']);
    } finally {
      client.close();
      await mockRedis.close();
    }
  });

  it('syncs WebSocket user online presence to Redis with TTL cleanup on disconnect', async () => {
    const reg = await api('/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'b6_presence_user', password: 'Password123!' }),
    });
    assert.equal(reg.status, 200);
    const userId = reg.json.user.id as number;

    const login = await api('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'b6_presence_user', password: 'Password123!' }),
    });
    const token = login.json.token as string;

    const mockRedis = await startMockRedisWithSubDrop();
    initRedisClient(mockRedis.url);
    try {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        ws.on('message', async (raw) => {
          const evt = JSON.parse(raw.toString()) as { event: string };
          if (evt.event === 'connected') {
            await new Promise((r) => setTimeout(r, 40));
            const rawPresence = mockRedis.kv.get(`krug:presence:${userId}`);
            assert.ok(rawPresence);
            const parsed = JSON.parse(rawPresence) as { is_online: number };
            assert.equal(parsed.is_online, 1);
            ws.close();
          }
        });
        ws.on('close', () => resolve());
        ws.on('error', reject);
      });

      await new Promise((r) => setTimeout(r, 40));
      assert.equal(mockRedis.kv.has(`krug:presence:${userId}`), false);
    } finally {
      initRedisClient('');
      await mockRedis.close();
    }
  });

  it('encrypts Web Push payloads according to RFC 8291 (aes128gcm) and cleans up on unsubscribe', async () => {
    const receiverEcdh = crypto.createECDH('prime256v1');
    receiverEcdh.generateKeys();
    const p256dh = receiverEcdh.getPublicKey(null, 'uncompressed').toString('base64url');
    const authSecret = crypto.randomBytes(16);
    const auth = authSecret.toString('base64url');

    const unitCipher = encryptWebPushPayload(Buffer.from('{"hello":"rfc8291"}', 'utf-8'), p256dh, auth);
    const unitPlain = decryptRfc8291Payload(unitCipher, receiverEcdh, authSecret);
    assert.equal(unitPlain.toString('utf-8'), '{"hello":"rfc8291"}');

    const login = await api('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'b6_presence_user', password: 'Password123!' }),
    });
    const token = login.json.token as string;
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const sub = await api('/users/me/push-subscribe', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        endpoint: 'https://push.example.org/rfc8291-endpoint',
        keys: { p256dh, auth },
      }),
    });
    assert.equal(sub.status, 200);
    assert.equal(sub.json.total_subscriptions, 1);

    const captured: Array<{ headers: Record<string, string>; body: Buffer }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://push.example.org/rfc8291-endpoint') {
        const hdrs = (init?.headers || {}) as Record<string, string>;
        const rawBody = init?.body ? Buffer.from(init.body as Uint8Array) : Buffer.alloc(0);
        captured.push({ headers: hdrs, body: rawBody });
        return new Response(null, { status: 201 });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const pushRes = await api('/users/me/push-test', {
        method: 'POST',
        headers: authHeaders,
      });
      assert.equal(pushRes.status, 200);
      assert.equal(pushRes.json.delivered, 1);
      assert.equal(captured.length, 1);

      assert.equal(captured[0].headers['Content-Encoding'], 'aes128gcm');
      assert.equal(captured[0].headers['Content-Type'], 'application/octet-stream');
      assert.ok(captured[0].headers['Authorization'].startsWith('vapid t='));

      const decryptedJson = JSON.parse(
        decryptRfc8291Payload(captured[0].body, receiverEcdh, authSecret).toString('utf-8')
      ) as { title: string; body: string };
      assert.equal(decryptedJson.title, 'Круг');
      assert.ok(decryptedJson.body.includes('Web Push'));
    } finally {
      globalThis.fetch = origFetch;
    }

    const delSub = await api('/users/me/push-subscribe', {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ endpoint: 'https://push.example.org/rfc8291-endpoint' }),
    });
    assert.equal(delSub.status, 200);

    const afterDelTest = await api('/users/me/push-test', {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(afterDelTest.json.subscriptions, 0);
  });

  it('retries transient 503 webhook deliveries with exponential backoff and succeeds on attempt 3', async () => {
    const login = await api('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'b6_presence_user', password: 'Password123!' }),
    });
    const token = login.json.token as string;
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const claim = await api('/auth/claim-admin', {
      method: 'POST',
      headers,
      body: JSON.stringify({ passcode: 'block6-admin-pass' }),
    });
    assert.equal(claim.status, 200);

    const hookCreate = await api('/webhooks', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        url: 'https://192.0.2.10/services/T6/B6/RETRY',
        event: 'new_message',
        channel: 'slack',
        secret: 'block6-secret',
      }),
    });
    assert.equal(hookCreate.status, 200);
    const hookId = hookCreate.json.id as number;

    let attempts = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://192.0.2.10/services/T6/B6/RETRY') {
        attempts += 1;
        if (attempts < 3) {
          return new Response('Service Unavailable', { status: 503 });
        }
        return new Response('ok', { status: 200 });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      dispatchWebhook('new_message', { id: 909, body: 'retry queue test' });
      const retryDeadline = Date.now() + 1_000;
      while (attempts < 3 && Date.now() < retryDeadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(attempts, 3);

      const deliveries = await api(`/webhooks/${hookId}/deliveries`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(deliveries.status, 200);
      assert.equal(deliveries.json.deliveries.length, 1);
      assert.equal(deliveries.json.deliveries[0].ok, true);
      assert.equal(deliveries.json.deliveries[0].status_code, 200);
    } finally {
      globalThis.fetch = origFetch;
      db.webhooks.delete(hookId);
    }
  });
});
