import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import WebSocket from 'ws';
import { createApp } from '../server.ts';
import {
  consumeRealtimeTicketAsync,
  createSession,
  destroyUserSessionsAsync,
  hashPassword,
  tokenHash,
} from '../src/auth.ts';
import { cacheClear, initRedisClient } from '../src/cache.ts';
import { setUserLookupForTests } from '../src/db/repository.ts';
import { db, nowIso, resetStore, type UserRecord } from '../src/store.ts';
import { attachSseRoutes, attachWebSocket } from '../src/ws.ts';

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
        if (op === 'PING') sock.write(encodeSimple('PONG'));
        else if (op === 'AUTH' || op === 'SELECT') sock.write(encodeSimple('OK'));
        else if (op === 'SET') {
          kv.set(args[1], args[2]);
          sock.write(encodeSimple('OK'));
        } else if (op === 'GET') {
          const v = kv.get(args[1]);
          sock.write(encodeBulk(v === undefined ? null : v));
        } else if (op === 'DEL') {
          const had = kv.delete(args[1]);
          sock.write(encodeInt(had ? 1 : 0));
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

function insertUser(id: number, username: string): UserRecord {
  const salt = '0'.repeat(32);
  const u: UserRecord = {
    id,
    username,
    password_hash: hashPassword('StrongPass123!', salt),
    salt,
    role: 'member',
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
    is_active: 1,
  };
  db.users.set(id, u);
  db.usersByUsername.set(username, id);
  if (id > db.seq.user) db.seq.user = id;
  return u;
}

describe('P0-2: SEC-01 Realtime ticket auth without URL session tokens', () => {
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

  it('rejects ?token= on /ws and /events while supporting single-use POST /auth/realtime-ticket, cookies, and logout revocation', async () => {
    const app = createApp();
    attachSseRoutes(app);
    const server = http.createServer(app);
    attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as net.AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const wsBaseUrl = `ws://127.0.0.1:${addr.port}`;

    try {
      const user = insertUser(1, 'ticket_alice');
      const token = createSession(user.id);

      // Unauthenticated ticket request must fail
      const unauthTicketRes = await fetch(`${baseUrl}/auth/realtime-ticket`, { method: 'POST' });
      assert.equal(unauthTicketRes.status, 401);

      // Valid ticket request with Bearer token
      const ticketRes = await fetch(`${baseUrl}/auth/realtime-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(ticketRes.status, 200);
      assert.equal(ticketRes.headers.get('cache-control'), 'no-store');
      const ticketBody = (await ticketRes.json()) as { ticket: string; expires_in: number };
      assert.ok(ticketBody.ticket.length >= 20);
      assert.equal(ticketBody.expires_in, 30);

      // 1) Reject long-lived ?token= on /events and /ws
      const sseTokenRes = await fetch(`${baseUrl}/events?token=${encodeURIComponent(token)}`);
      assert.equal(sseTokenRes.status, 401);

      const wsTokenClose = await new Promise<{ code: number }>((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(token)}`);
        ws.on('close', (code) => resolve({ code }));
        ws.on('error', reject);
      });
      assert.equal(wsTokenClose.code, 4401);

      // 2) Single-use ?ticket= succeeds on /ws, replay fails with 4401
      const { ws: ticketWs, waitClose: waitTicketWsClose } = await new Promise<{
        ws: WebSocket;
        waitClose: Promise<{ code: number }>;
      }>((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws?ticket=${encodeURIComponent(ticketBody.ticket)}`);
        const waitClose = new Promise<{ code: number }>((resClose) => {
          ws.on('close', (code) => resClose({ code }));
        });
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as { event?: string; user_id?: number };
          if (msg.event === 'connected') {
            assert.equal(msg.user_id, user.id);
            resolve({ ws, waitClose });
          }
        });
        ws.on('error', reject);
      });

      const replayWsClose = await new Promise<{ code: number }>((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws?ticket=${encodeURIComponent(ticketBody.ticket)}`);
        ws.on('close', (code) => resolve({ code }));
        ws.on('error', reject);
      });
      assert.equal(replayWsClose.code, 4401);

      // 3) Ticket binds to original session tokenHash so POST /auth/logout closes ticket-authenticated WS
      const logoutRes = await fetch(`${baseUrl}/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(logoutRes.status, 200);
      const closedAfterLogout = await waitTicketWsClose;
      assert.equal(closedAfterLogout.code, 4401);
      assert.notEqual(ticketWs.readyState, WebSocket.OPEN);

      // 4) Single-use ?ticket= works once on /events SSE, replay fails with 401
      const token2 = createSession(user.id);
      const sseTicketRes = await fetch(`${baseUrl}/auth/realtime-ticket`, {
        method: 'POST',
        headers: { Cookie: `krug_session=${encodeURIComponent(token2)}`, 'X-Requested-With': 'XMLHttpRequest' },
      });
      assert.equal(sseTicketRes.status, 200);
      const sseTicket = ((await sseTicketRes.json()) as { ticket: string }).ticket;

      const sseAbort = new AbortController();
      const sseOkRes = await fetch(`${baseUrl}/events?ticket=${encodeURIComponent(sseTicket)}`, {
        signal: sseAbort.signal,
      });
      assert.equal(sseOkRes.status, 200);
      sseAbort.abort();

      const sseReplayRes = await fetch(`${baseUrl}/events?ticket=${encodeURIComponent(sseTicket)}`);
      assert.equal(sseReplayRes.status, 401);

      // 5) HttpOnly cookie works without any query parameter on /ws and /events
      const cookieWsConnected = await new Promise<boolean>((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws`, {
          headers: { Cookie: `krug_session=${encodeURIComponent(token2)}` },
        });
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as { event?: string };
          if (msg.event === 'connected') {
            ws.close();
            resolve(true);
          }
        });
        ws.on('error', reject);
      });
      assert.equal(cookieWsConnected, true);

      // 6) Verify frontend/realtime.js has no ?token= anywhere
      const realtimeJs = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'frontend/realtime.js'), 'utf-8');
      assert.equal(realtimeJs.includes('?token='), false);
      assert.ok(realtimeJs.includes('/auth/realtime-ticket'));
      assert.ok(realtimeJs.includes('?ticket='));
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('works across instances via Redis and rejects tickets after session logout or user block', async () => {
    const mockRedis = await startMockRedisServer();
    const app = createApp();
    attachSseRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as net.AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      initRedisClient(mockRedis.url);
      const bob = insertUser(2, 'ticket_bob');
      const bobToken = createSession(bob.id);
      await new Promise((r) => setTimeout(r, 30));

      const ticketRes = await fetch(`${baseUrl}/auth/realtime-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bobToken}` },
      });
      assert.equal(ticketRes.status, 200);
      const ticket = ((await ticketRes.json()) as { ticket: string }).ticket;

      // Simulate consuming on a peer instance with empty local cache & empty local session map
      db.sessions.clear();
      db.sessionsByTokenHash.clear();
      cacheClear();

      const consumed = await consumeRealtimeTicketAsync(ticket);
      assert.deepEqual(consumed, { userId: bob.id, tokenHash: tokenHash(bobToken) });

      // Replay across instances is blocked
      assert.equal(await consumeRealtimeTicketAsync(ticket), null);

      // Ticket created before destroyUserSessionsAsync is rejected when consumed
      const bobToken2 = createSession(bob.id);
      await new Promise((r) => setTimeout(r, 20));
      const ticketRes2 = await fetch(`${baseUrl}/auth/realtime-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bobToken2}` },
      });
      const ticket2 = ((await ticketRes2.json()) as { ticket: string }).ticket;
      await destroyUserSessionsAsync(bob.id);
      assert.equal(await consumeRealtimeTicketAsync(ticket2), null);
    } finally {
      initRedisClient('');
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await mockRedis.close();
    }
  });
});
