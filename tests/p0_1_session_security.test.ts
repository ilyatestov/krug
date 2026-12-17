import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { after, beforeEach, describe, it } from 'node:test';
import WebSocket from 'ws';
import { createApp } from '../server.ts';
import {
  createSession,
  destroySessionAsync,
  destroyUserSessionsAsync,
  hashPassword,
  tokenHash,
  validateSession,
  validateSessionAsync,
  verifyCsrfTokenAsync,
} from '../src/auth.ts';
import { cacheClear, cacheSet, initRedisClient, makeKey } from '../src/cache.ts';
import { setUserLookupForTests } from '../src/db/repository.ts';
import { RedisRespClient } from '../src/redis.ts';
import { db, nowIso, resetStore, type UserRecord } from '../src/store.ts';
import { attachSseRoutes, attachWebSocket, getSseConnectionCount, getWsConnectionCount } from '../src/ws.ts';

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

function makeTestUser(id: number, username: string, role = 'member', isActive = 1): UserRecord {
  const salt = '0'.repeat(32);
  const user: UserRecord = {
    id,
    username,
    password_hash: hashPassword('StrongPass123!', salt),
    salt,
    role,
    display_name: username,
    avatar_path: null,
    bio: null,
    email: null,
    phone: null,
    privacy_show_email: 0,
    privacy_show_phone: 0,
    privacy_online_visible: 1,
    theme: 'light',
    notify_enabled: 1,
    notify_push: 1,
    notify_email: 0,
    two_factor_secret: null,
    two_factor_enabled: 0,
    created_at: nowIso(),
    last_login_at: null,
    is_active: isActive,
  };
  return user;
}

function insertTestUser(id: number, username: string, role = 'member', isActive = 1): UserRecord {
  const u = makeTestUser(id, username, role, isActive);
  db.users.set(id, u);
  db.usersByUsername.set(username, id);
  if (id > db.seq.user) db.seq.user = id;
  return u;
}

function openWsClient(wsUrl: string, token?: string): Promise<{
  ws: WebSocket;
  waitClose: Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolve, reject) => {
    const ws = token
      ? new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } })
      : new WebSocket(wsUrl);
    let settled = false;
    const waitClose = new Promise<{ code: number; reason: string }>((resClose) => {
      ws.on('close', (code, reasonBuf) => {
        resClose({ code, reason: reasonBuf.toString('utf-8') });
      });
    });
    ws.on('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString()) as { event?: string };
        if (parsed.event === 'connected' && !settled) {
          settled = true;
          resolve({ ws, waitClose });
        }
      } catch {
        // ignore
      }
    });
    ws.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    ws.on('close', (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`WS closed before connected (code=${code})`));
      }
    });
  });
}

function openSseClient(url: string, token?: string): Promise<{
  chunks: string[];
  waitEnd: Promise<void>;
  abort: () => void;
}> {
  const ac = new AbortController();
  const chunks: string[] = [];
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(url, { signal: ac.signal, headers }).then((res) => {
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let resolveConnected!: () => void;
    const connectedPromise = new Promise<void>((r) => {
      resolveConnected = r;
    });
    let connectedFired = false;

    const waitEnd = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = decoder.decode(value, { stream: true });
          chunks.push(text);
          if (!connectedFired && chunks.join('').includes('"event":"connected"')) {
            connectedFired = true;
            resolveConnected();
          }
        }
      } catch {
        // aborted
      }
    })();

    return connectedPromise.then(() => ({
      chunks,
      waitEnd,
      abort: () => ac.abort(),
    }));
  });
}

describe('P0-1: Session Fail-Closed Validation, Distributed Redis CSRF, and Forced WS/SSE Disconnect', () => {
  beforeEach(() => {
    resetStore();
    cacheClear();
    initRedisClient('');
    setUserLookupForTests(null);
  });

  after(() => {
    initRedisClient('');
    setUserLookupForTests(null);
  });

  it('validateSession and validateSessionAsync reject missing or blocked users fail-closed and evict stale Redis entries', async () => {
    const mockRedis = await startMockRedisServer();
    try {
      initRedisClient(mockRedis.url);
      const u1 = insertTestUser(1, 'alice');
      const token = createSession(u1.id);
      const cacheKey = makeKey('session', tokenHash(token));

      // Wait briefly for initial async Redis cache write
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(mockRedis.kv.has(cacheKey), true);
      assert.equal(validateSession(token), u1.id);
      assert.equal(await validateSessionAsync(token), u1.id);

      // 1) User deleted from local store and DB fails closed
      db.users.delete(u1.id);
      db.usersByUsername.delete(u1.username);
      assert.equal(validateSession(token), null);
      assert.equal(await validateSessionAsync(token), null);
      assert.equal(mockRedis.kv.has(cacheKey), false);

      // 2) Cross-instance DB lookup hydrates active user from DB when missing locally
      const u2 = insertTestUser(2, 'bob');
      const token2 = createSession(u2.id);
      const cacheKey2 = makeKey('session', tokenHash(token2));
      await new Promise((r) => setTimeout(r, 40));

      db.users.delete(u2.id);
      db.usersByUsername.delete(u2.username);
      cacheClear();
      setUserLookupForTests(async (id) => (id === u2.id ? makeTestUser(u2.id, u2.username, 'member', 1) : null));
      assert.equal(await validateSessionAsync(token2), u2.id);
      assert.equal(db.users.get(u2.id)?.is_active, 1);

      // 3) Cross-instance DB lookup rejects blocked user (is_active=0) and evicts Redis
      db.users.delete(u2.id);
      db.usersByUsername.delete(u2.username);
      cacheClear();
      setUserLookupForTests(async (id) => (id === u2.id ? makeTestUser(u2.id, u2.username, 'member', 0) : null));
      assert.equal(await validateSessionAsync(token2), null);
      assert.equal(mockRedis.kv.has(cacheKey2), false);

      // 4) Sync validateSession rejects deactivated local user even if cache still exists
      const u3 = insertTestUser(3, 'carol');
      const token3 = createSession(u3.id);
      u3.is_active = 0;
      assert.equal(validateSession(token3), null);
      assert.equal(await validateSessionAsync(token3), null);

      // 5) Watermark revocation blocks stale cached session and allows subsequent re-login session
      const u4 = insertTestUser(4, 'dave');
      const staleToken = createSession(u4.id);
      await new Promise((r) => setTimeout(r, 40));
      await destroyUserSessionsAsync(u4.id);
      // Simulate stale replica Redis entry leftover
      await mockRedis.kv.set(
        makeKey('session', tokenHash(staleToken)),
        JSON.stringify({ user_id: u4.id, expires_at: Date.now() + 60_000, created_at: Date.now() - 1000 })
      );
      assert.equal(await validateSessionAsync(staleToken), null);
      const freshToken = createSession(u4.id);
      assert.equal(await validateSessionAsync(freshToken), u4.id);
      await destroySessionAsync(freshToken);
      assert.equal(await validateSessionAsync(freshToken), null);
    } finally {
      initRedisClient('');
      await mockRedis.close();
    }
  });

  it('CSRF token stored via /auth/csrf-token validates across instances via Redis after local cache clear', async () => {
    const mockRedis = await startMockRedisServer();
    const app = createApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as net.AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      initRedisClient(mockRedis.url);
      const u = insertTestUser(10, 'csrf_user');
      const token = createSession(u.id);
      await new Promise((r) => setTimeout(r, 30));

      const csrfRes = await fetch(`${baseUrl}/auth/csrf-token`, {
        headers: { Cookie: `krug_session=${encodeURIComponent(token)}` },
      });
      assert.equal(csrfRes.status, 200);
      const csrfBody = (await csrfRes.json()) as { csrf_token: string };
      assert.ok(csrfBody.csrf_token.length >= 16);

      // Simulate hitting a second instance whose local memory cache is completely empty
      cacheClear();
      // Keep session in Redis (created before cacheClear) & CSRF in Redis
      assert.equal(await verifyCsrfTokenAsync(u.id, csrfBody.csrf_token), true);
      assert.equal(await verifyCsrfTokenAsync(u.id, 'wrong-csrf-token'), false);

      // Cookie mutation with mismatched Origin requires valid X-CSRF-Token header
      const badMut = await fetch(`${baseUrl}/users/me/theme`, {
        method: 'PUT',
        headers: {
          Cookie: `krug_session=${encodeURIComponent(token)}`,
          Origin: 'https://other-origin.example',
          'Content-Type': 'application/json',
          'X-CSRF-Token': 'forged-token',
        },
        body: JSON.stringify({ theme: 'dark' }),
      });
      assert.equal(badMut.status, 403);

      const okMut = await fetch(`${baseUrl}/users/me/theme`, {
        method: 'PUT',
        headers: {
          Cookie: `krug_session=${encodeURIComponent(token)}`,
          Origin: 'https://other-origin.example',
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfBody.csrf_token,
        },
        body: JSON.stringify({ theme: 'dark' }),
      });
      assert.equal(okMut.status, 200);

      // If Redis explicitly does not contain the CSRF key, fail closed even if stale local cache had it
      const csrfKey = makeKey('csrf', String(u.id));
      cacheSet(csrfKey, csrfBody.csrf_token, 60);
      await new Promise((r) => setTimeout(r, 30));
      mockRedis.kv.delete(csrfKey);
      assert.equal(await verifyCsrfTokenAsync(u.id, csrfBody.csrf_token), false);
    } finally {
      initRedisClient('');
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await mockRedis.close();
    }
  });

  it('closes only revoked WS/SSE session on logout or session delete, and closes all on admin block/revoke + Pub/Sub', async () => {
    const mockRedis = await startMockRedisServer();
    const app = createApp();
    attachSseRoutes(app);
    const server = http.createServer(app);
    attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as net.AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const wsBaseUrl = `ws://127.0.0.1:${addr.port}`;

    try {
      initRedisClient(mockRedis.url);
      // Re-run attachWebSocket pubsub subscription against newly initialized Redis client
      const { ensureWsPubSubSubscription } = await import('../src/ws.ts');
      ensureWsPubSubSubscription();
      await new Promise((r) => setTimeout(r, 30));

      const admin = insertTestUser(1, 'root_admin', 'admin', 1);
      const adminToken = createSession(admin.id);
      const bob = insertTestUser(2, 'bob_rt', 'member', 1);
      const bobTokenA = createSession(bob.id);
      const bobTokenB = createSession(bob.id);

      const peerSub = new RedisRespClient(mockRedis.url);
      const pubsubEvents: Array<{ type?: string; userId?: number; tokenHash?: string; reason?: string }> = [];
      await peerSub.subscribe('krug:ws:broadcast', (msg) => {
        try {
          pubsubEvents.push(JSON.parse(msg));
        } catch {
          // ignore
        }
      });
      await new Promise((r) => setTimeout(r, 30));

      const wsA = await openWsClient(`${wsBaseUrl}/ws`, bobTokenA);
      const wsB = await openWsClient(`${wsBaseUrl}/ws`, bobTokenB);
      const sseA = await openSseClient(`${baseUrl}/events`, bobTokenA);

      assert.equal(getWsConnectionCount(), 2);
      assert.equal(getSseConnectionCount(), 1);

      // 1) Logout session A -> closes ONLY WS-A (4401) and SSE-A, keeping WS-B open
      const logoutRes = await fetch(`${baseUrl}/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bobTokenA}` },
      });
      assert.equal(logoutRes.status, 200);

      const closeA = await wsA.waitClose;
      assert.equal(closeA.code, 4401);
      await sseA.waitEnd;
      assert.ok(sseA.chunks.join('').includes('"event":"session_revoked"'));
      assert.equal(wsB.ws.readyState, WebSocket.OPEN);

      // Verify WS-B still responds to ping
      await new Promise<void>((resolve) => {
        wsB.ws.once('message', (raw) => {
          const d = JSON.parse(raw.toString()) as { event?: string };
          if (d.event === 'pong') resolve();
        });
        wsB.ws.send(JSON.stringify({ event: 'ping' }));
      });

      // Verify Pub/Sub published per-session revoke_realtime
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(
        pubsubEvents.some(
          (e) => e.type === 'revoke_realtime' && e.userId === bob.id && e.tokenHash === tokenHash(bobTokenA)
        )
      );

      // 2) Delete a specific session via DELETE /auth/sessions/:id
      const bobTokenC = createSession(bob.id);
      const sessionCId = db.sessionsByTokenHash.get(tokenHash(bobTokenC))!;
      const wsC = await openWsClient(`${wsBaseUrl}/ws`, bobTokenC);
      const delSessRes = await fetch(`${baseUrl}/auth/sessions/${sessionCId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${bobTokenB}` },
      });
      assert.equal(delSessRes.status, 200);
      const closeC = await wsC.waitClose;
      assert.equal(closeC.code, 4401);
      assert.equal(wsB.ws.readyState, WebSocket.OPEN);

      // 3) Admin blocks user -> closes ALL remaining WS & SSE for that user + broadcasts Pub/Sub
      const sseB = await openSseClient(`${baseUrl}/events`, bobTokenB);
      const blockRes = await fetch(`${baseUrl}/admin/users/${bob.id}/block?block=1`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(blockRes.status, 200);

      const closeB = await wsB.waitClose;
      assert.equal(closeB.code, 4401);
      await sseB.waitEnd;
      assert.ok(sseB.chunks.join('').includes('"event":"session_revoked"'));
      assert.equal(db.presence.get(bob.id)?.is_online, 0);

      await new Promise((r) => setTimeout(r, 50));
      assert.ok(
        pubsubEvents.some(
          (e) => e.type === 'revoke_realtime' && e.userId === bob.id && !e.tokenHash && e.reason === 'user_blocked'
        )
      );

      // Blocked user cannot reconnect WS or SSE or call REST
      const meRes = await fetch(`${baseUrl}/auth/me`, {
        headers: { Authorization: `Bearer ${bobTokenB}` },
      });
      assert.equal(meRes.status, 401);

      const sseBlockedRes = await fetch(`${baseUrl}/events`, {
        headers: { Authorization: `Bearer ${bobTokenB}` },
      });
      assert.equal(sseBlockedRes.status, 401);

      // 4) Admin DELETE /admin/users/:id/sessions also closes active WS & SSE
      const carol = insertTestUser(3, 'carol_rt', 'member', 1);
      const carolToken = createSession(carol.id);
      const wsCarol = await openWsClient(`${wsBaseUrl}/ws`, carolToken);
      const revokeAllRes = await fetch(`${baseUrl}/admin/users/${carol.id}/sessions`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(revokeAllRes.status, 200);
      const closeCarol = await wsCarol.waitClose;
      assert.equal(closeCarol.code, 4401);

      // 5) Remote Pub/Sub revoke_realtime message from another instance closes local WS
      const dave = insertTestUser(4, 'dave_rt', 'member', 1);
      const daveToken = createSession(dave.id);
      const wsDave = await openWsClient(`${wsBaseUrl}/ws`, daveToken);
      const publisher = new RedisRespClient(mockRedis.url);
      await publisher.publish(
        'krug:ws:broadcast',
        JSON.stringify({
          origin: 'remote-instance-id',
          type: 'revoke_realtime',
          userId: dave.id,
          tokenHash: tokenHash(daveToken),
          reason: 'logout',
        })
      );
      const closeDave = await wsDave.waitClose;
      assert.equal(closeDave.code, 4401);

      publisher.close();
      peerSub.close();
    } finally {
      initRedisClient('');
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await mockRedis.close();
    }
  });
});
