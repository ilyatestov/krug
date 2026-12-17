import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  extractActiveMention,
  getFirstUnreadMessageId,
  insertMention,
  renderSafeMarkdownHtml,
} from '../frontend/format.js';
import { createApp } from '../server.ts';
import { exportStoreSnapshot, restoreStoreSnapshot } from '../src/backup.ts';
import { cacheClear } from '../src/cache.ts';
import { MetricsCollector, normalizeRoutePath } from '../src/logging.ts';
import {
  isAllowedOrigin,
  isHttpsRequest,
  parseAllowedOriginsEnv,
  parseTrustProxySetting,
  resolveClientIp,
} from '../src/proxy.ts';
import { clearMemoryObjects } from '../src/storage.ts';
import { db, resetStore } from '../src/store.ts';
import { attachWebSocket, getSseConnectionCount } from '../src/ws.ts';

async function api(
  baseUrl: string,
  route: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
) {
  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  if (options.body !== undefined && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${route}`, {
    method: options.method || 'GET',
    headers,
    body:
      options.body === undefined
        ? undefined
        : options.body instanceof FormData
          ? options.body
          : JSON.stringify(options.body),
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

describe('Block 10: CDN/Proxy Resilience, SSE Fallback, Perf Indexes, Polls, Mentions & Unread', () => {
  let server: http.Server;
  let baseUrl = '';
  let tmpDir = '';

  const savedEnv: Record<string, string | undefined> = {
    KRUG_BACKUP_DIR: process.env.KRUG_BACKUP_DIR,
    KRUG_STORAGE_DIR: process.env.KRUG_STORAGE_DIR,
    KRUG_STORAGE_DRIVER: process.env.KRUG_STORAGE_DRIVER,
    KRUG_TRUST_PROXY: process.env.KRUG_TRUST_PROXY,
    KRUG_ALLOWED_ORIGINS: process.env.KRUG_ALLOWED_ORIGINS,
  };

  before(async () => {
    resetStore();
    cacheClear();
    clearMemoryObjects();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-block10-'));
    process.env.KRUG_BACKUP_DIR = path.join(tmpDir, 'backups');
    process.env.KRUG_STORAGE_DIR = path.join(tmpDir, 'objects');
    process.env.KRUG_STORAGE_DRIVER = 'memory';
    process.env.KRUG_TRUST_PROXY = '1';
    process.env.KRUG_ALLOWED_ORIGINS = 'https://*.krug-cdn.example,https://app.krug.local';

    const app = createApp();
    server = http.createServer(app);
    attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as net.AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetStore();
    cacheClear();
    clearMemoryObjects();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses proxy trust settings, resolves CDN client IPs/HTTPS, and checks wildcard origins safely', () => {
    assert.equal(parseTrustProxySetting('true'), 1);
    assert.equal(parseTrustProxySetting('false'), false);
    assert.equal(parseTrustProxySetting('2'), 2);
    assert.equal(parseTrustProxySetting('loopback'), 'loopback');

    const rules = parseAllowedOriginsEnv('https://*.cdn.krug.ru,https://exact.krug.ru');
    assert.equal(isAllowedOrigin('https://edge1.cdn.krug.ru', 'localhost', rules), true);
    assert.equal(isAllowedOrigin('https://exact.krug.ru', 'localhost', rules), true);
    assert.equal(isAllowedOrigin('https://evil.cdn.krug.ru.attacker.com', 'localhost', rules), false);
    assert.equal(isAllowedOrigin('http://edge1.cdn.krug.ru', 'localhost', rules), false);

    const fakeReqUntrusted: any = {
      headers: {
        'cf-connecting-ip': '203.0.113.10',
        'x-forwarded-for': '198.51.100.5, 10.0.0.1',
        'x-forwarded-proto': 'https',
      },
      socket: { remoteAddress: '127.0.0.1', encrypted: false },
    };
    assert.equal(resolveClientIp(fakeReqUntrusted, false), '127.0.0.1');
    assert.equal(isHttpsRequest(fakeReqUntrusted, false), false);

    assert.equal(resolveClientIp(fakeReqUntrusted, true), '203.0.113.10');
    assert.equal(isHttpsRequest(fakeReqUntrusted, true), true);

    const rfcReq: any = {
      headers: { forwarded: 'for="[2001:db8::42]:443";proto=https;by=proxy' },
      socket: { remoteAddress: '127.0.0.1', encrypted: false },
    };
    assert.equal(resolveClientIp(rfcReq, true), '2001:db8::42');
    assert.equal(isHttpsRequest(rfcReq, true), true);
  });

  it('bounds route metric cardinality and normalizes dynamic IDs', () => {
    assert.equal(normalizeRoutePath('/chats/42/messages/999?limit=50'), '/chats/:id/messages/:id');
    assert.equal(normalizeRoutePath('/files/123'), '/files/:id');

    const collector = new MetricsCollector();
    for (let i = 0; i < 250; i += 1) {
      collector.recordRequest('GET', `/custom-route-${i}`, 200, 1.5);
    }
    const snap = collector.snapshot();
    assert.ok(Object.keys(snap.latency).length <= 201);
    assert.ok('GET /__other__' in snap.latency);
  });

  it('supports mention extraction/insertion, unread divider index, and safe @mention highlighting', () => {
    const active = extractActiveMention('Привет @ali', 11);
    assert.deepEqual(active, { start: 7, end: 11, query: 'ali' });
    assert.equal(extractActiveMention('mail@example.com', 16), null);

    const inserted = insertMention('Привет @ali', active!, 'alice');
    assert.equal(inserted.value, 'Привет @alice ');
    assert.equal(inserted.caret, 14);

    const html = renderSafeMarkdownHtml('Привет @alice, проверь `code @bob` и https://example.com/@carol <script>x</script>');
    assert.ok(html.includes('<span class="md-mention">@alice</span>'));
    assert.ok(html.includes('<code>code @bob</code>'));
    assert.ok(!html.includes('<code>code <span'));
    assert.ok(!html.includes('&lt;script&gt;@'));

    const msgs = [
      { id: 1, sender_id: 2, created_at: '2026-01-01T10:00:00.000Z' },
      { id: 2, sender_id: 1, created_at: '2026-01-01T10:01:00.000Z' },
      { id: 3, sender_id: 2, created_at: '2026-01-01T10:02:00.000Z' },
      { id: 4, sender_id: 3, created_at: '2026-01-01T10:03:00.000Z' },
    ];
    assert.equal(getFirstUnreadMessageId(msgs, '2026-01-01T10:00:30.000Z', 1), 3);
    assert.equal(getFirstUnreadMessageId(msgs, '2026-01-01T10:05:00.000Z', 1), null);
  });

  it('delivers real-time messages, polls, and typing over SSE /events, enforces no-store & O(1) file indexes, and persists polls in backups', async () => {
    await api(baseUrl, '/auth/register', { method: 'POST', body: { username: 'b10_alice', password: 'Password123!' } });
    await api(baseUrl, '/auth/register', { method: 'POST', body: { username: 'b10_bob', password: 'Password123!' } });

    const loginA = await api(baseUrl, '/auth/login', { method: 'POST', body: { username: 'b10_alice', password: 'Password123!' } });
    const loginB = await api(baseUrl, '/auth/login', { method: 'POST', body: { username: 'b10_bob', password: 'Password123!' } });
    const tokenA = String(loginA.json.token);
    const tokenB = String(loginB.json.token);
    const bobId = Number(loginB.json.user.id);

    // Check CDN Cache-Control: no-store & wildcard CORS header
    assert.equal(loginA.headers.get('cache-control'), 'no-store');
    const corsProbe = await api(baseUrl, '/health', {
      headers: { Origin: 'https://edge.krug-cdn.example' },
    });
    assert.equal(corsProbe.status, 200);
    assert.equal(corsProbe.headers.get('access-control-allow-origin'), 'https://edge.krug-cdn.example');

    const chatRes = await api(baseUrl, '/chats/', {
      method: 'POST',
      token: tokenA,
      body: { kind: 'group', title: 'Block10 Room', member_ids: [bobId] },
    });
    assert.equal(chatRes.status, 200);
    const chatId = Number(chatRes.json.id);

    // O(1) file index verification
    const fd = new FormData();
    fd.append('upload', new Blob(['hello-block10-file'], { type: 'text/plain' }), 'b10.txt');
    const up = await api(baseUrl, `/files/upload?chat_id=${chatId}`, { method: 'POST', token: tokenA, body: fd });
    assert.equal(up.status, 200);
    const fileId = Number(up.json.id);
    assert.ok(db.filesByUser.get(Number(loginA.json.user.id))?.has(fileId));
    assert.ok(db.filesByChat.get(chatId)?.has(fileId));

    const delFile = await api(baseUrl, `/files/${fileId}`, { method: 'DELETE', token: tokenA });
    assert.equal(delFile.status, 200);
    assert.equal(db.filesByUser.get(Number(loginA.json.user.id))?.has(fileId) || false, false);

    // Open SSE /events stream as Bob
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/events`, {
      headers: { Authorization: `Bearer ${tokenB}` },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok((sseRes.headers.get('content-type') || '').includes('text/event-stream'));
    assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');
    assert.ok(getSseConnectionCount() >= 1);

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const receivedEvents: any[] = [];
    let buffer = '';

    const readEventsUntil = async (predicate: () => boolean) => {
      const deadline = Date.now() + 4000;
      while (!predicate() && Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ value?: Uint8Array; done: boolean }>((resolve) =>
            setTimeout(() => resolve({ done: false }), 150)
          ),
        ]);
        if (chunk.value) {
          buffer += decoder.decode(chunk.value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';
          for (const frame of frames) {
            const dataLine = frame
              .split('\n')
              .find((l) => l.startsWith('data:'));
            if (dataLine) {
              try {
                receivedEvents.push(JSON.parse(dataLine.slice(5).trim()));
              } catch {}
            }
          }
        }
      }
    };

    await readEventsUntil(() => receivedEvents.some((e) => e.event === 'connected'));

    // Alice sends a @b10_bob mention message
    const mentionMsg = await api(baseUrl, `/chats/${chatId}/messages`, {
      method: 'POST',
      token: tokenA,
      body: { body: 'Привет @b10_bob, посмотри задачу!' },
    });
    assert.equal(mentionMsg.status, 200);

    // Alice sends HTTP typing signal (SSE fallback)
    const typRes = await api(baseUrl, `/chats/${chatId}/typing`, {
      method: 'POST',
      token: tokenA,
      body: {},
    });
    assert.equal(typRes.status, 200);

    // Unread count check for Bob before reading
    const bobChatsBefore = await api(baseUrl, '/chats/', { token: tokenB });
    const roomBefore = bobChatsBefore.json.items.find((it: any) => it.chat.id === chatId);
    assert.equal(roomBefore.unread_count, 1);
    assert.ok(String(roomBefore.last_message_preview?.body || '').includes('@b10_bob'));

    // Mention notification check for Bob
    const bobNotifs = await api(baseUrl, '/users/me/notifications?limit=20', { token: tokenB });
    assert.ok(bobNotifs.json.notifications.some((n: any) => n.type === 'mention' && n.text.includes('b10_alice')));

    // Create Poll as Alice
    const pollRes = await api(baseUrl, `/chats/${chatId}/polls`, {
      method: 'POST',
      token: tokenA,
      body: {
        question: 'Когда релиз?',
        options: ['Сегодня', 'Завтра', 'В пятницу'],
        allows_multiple: false,
      },
    });
    assert.equal(pollRes.status, 200);
    const pollId = Number(pollRes.json.poll.id);
    const optTodayId = Number(pollRes.json.poll.options[0].id);
    const optTomorrowId = Number(pollRes.json.poll.options[1].id);

    // Bob votes on Poll
    const voteB = await api(baseUrl, `/chats/${chatId}/polls/${pollId}/vote`, {
      method: 'POST',
      token: tokenB,
      body: { option_ids: [optTodayId] },
    });
    assert.equal(voteB.status, 200);
    assert.equal(voteB.json.poll.total_votes, 1);
    assert.equal(voteB.json.poll.total_voters, 1);
    assert.deepEqual(voteB.json.poll.my_option_ids, [optTodayId]);

    await readEventsUntil(
      () =>
        receivedEvents.some((e) => e.event === 'new_message') &&
        receivedEvents.some((e) => e.event === 'typing') &&
        receivedEvents.some((e) => e.event === 'poll_updated')
    );
    assert.ok(receivedEvents.some((e) => e.event === 'new_message' && e.chat_id === chatId));
    assert.ok(receivedEvents.some((e) => e.event === 'typing' && e.chat_id === chatId));
    assert.ok(receivedEvents.some((e) => e.event === 'poll_updated' && e.poll?.id === pollId));

    sseAbort.abort();

    // Mark messages as read by Bob -> unread_count drops to 0 and last_read_at updates
    const markRes = await api(baseUrl, `/chats/${chatId}/messages/read`, {
      method: 'POST',
      token: tokenB,
      body: { message_ids: [mentionMsg.json.id, pollRes.json.id] },
    });
    assert.equal(markRes.status, 200);
    const bobChatsAfter = await api(baseUrl, '/chats/', { token: tokenB });
    const roomAfter = bobChatsAfter.json.items.find((it: any) => it.chat.id === chatId);
    assert.equal(roomAfter.unread_count, 0);

    const chatDetailB = await api(baseUrl, `/chats/${chatId}`, { token: tokenB });
    assert.ok(chatDetailB.json.last_read_at);

    // Alice closes poll -> voting afterwards returns 400
    const closeRes = await api(baseUrl, `/chats/${chatId}/polls/${pollId}/close`, {
      method: 'POST',
      token: tokenA,
    });
    assert.equal(closeRes.status, 200);
    assert.equal(closeRes.json.poll.is_closed, true);

    const lateVote = await api(baseUrl, `/chats/${chatId}/polls/${pollId}/vote`, {
      method: 'POST',
      token: tokenA,
      body: { option_ids: [optTomorrowId] },
    });
    assert.equal(lateVote.status, 400);

    // Backup & restore roundtrip preserves polls and pollVotes
    const snap = exportStoreSnapshot();
    resetStore();
    assert.equal(db.polls.size, 0);
    const restored = restoreStoreSnapshot(snap);
    assert.ok(restored);
    assert.equal(db.polls.size, 1);
    assert.equal(db.pollVotes.length, 1);
  });
});
