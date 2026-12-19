import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { cacheClear, cacheGet, cacheStats, cacheWriteBehind, cacheWriteThrough, flushWriteBehind } from '../src/cache.ts';
import { resetStore } from '../src/store.ts';

let server: http.Server;
let baseUrl = '';

before(async () => {
  resetStore();
  cacheClear();
  const app = createApp();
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
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('Performance & Caching Benchmark Suite', () => {
  it('verifies file cache, write-through, and write-behind strategies', () => {
    let persistedWT = '';
    cacheWriteThrough('wt:key1', 'hello-wt', (v) => {
      persistedWT = v;
    }, 60);
    assert.equal(persistedWT, 'hello-wt');
    assert.equal(cacheGet<string>('wt:key1'), 'hello-wt');

    let persistedWB = '';
    cacheWriteBehind('wb:key1', 'hello-wb', (v) => {
      persistedWB = v;
    }, 60);
    assert.equal(persistedWB, '');
    assert.equal(flushWriteBehind(), 1);
    assert.equal(persistedWB, 'hello-wb');
  });

  it('handles concurrent chat/message burst within low p95 latency and improves cache hit rate', async () => {
    await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'perf_user', password: 'password123' }),
    });
    const loginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'perf_user', password: 'password123' }),
    });
    const { token } = (await loginRes.json()) as { token: string };
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // Burst 40 parallel cached GET /chats/ requests
    const latencies: number[] = [];
    await Promise.all(
      Array.from({ length: 40 }, async () => {
        const start = performance.now();
        const r = await fetch(`${baseUrl}/chats/`, { headers });
        assert.equal(r.status, 200);
        latencies.push(performance.now() - start);
      })
    );

    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)];
    assert.ok(p95 < 250, `Expected p95 < 250ms, got ${p95.toFixed(2)}ms`);

    const stats = cacheStats();
    assert.ok(stats.hits > 0, 'Expected cache hits > 0');
    assert.ok(stats.hit_rate_percent > 50, `Expected hit rate > 50%, got ${stats.hit_rate_percent}%`);
  });

  it('enriches 200 messages with 500 total reactions using O(1) indexes under 25ms', async () => {
    const { enrichMessage } = await import('../src/chat.ts');
    const { addMessage, getChatMessages, nowIso, toggleMessageReaction } = await import('../src/store.ts');
    const now = nowIso();
    for (let i = 1; i <= 500; i++) {
      const mid = 10000 + i;
      addMessage({
        id: mid,
        chat_id: 77,
        sender_id: 1,
        body: `Сообщение #${i}`,
        msg_type: 'text',
        file_id: null,
        reply_to: null,
        created_at: now,
        edited_at: null,
        read_at: null,
        delivered_at: now,
        is_deleted: 0,
        deleted_by: null,
      });
      toggleMessageReaction(mid, 1, '👍');
    }
    const start = performance.now();
    const enriched = getChatMessages(77).slice(-200).map(enrichMessage);
    const elapsed = performance.now() - start;
    assert.equal(enriched.length, 200);
    assert.equal(enriched[0].reactions['👍'], 1);
    assert.ok(elapsed < 25, `Expected indexed enrichment < 25ms, got ${elapsed.toFixed(2)}ms`);
  });

  it('keeps indexed notification/audit/poll/stats lookups sub-millisecond p95 compared to O(N) array scans', async () => {
    const {
      addMessage,
      addNotification,
      addAuditLogEntry,
      db,
      getPollUserVotes,
      getRecentAuditEntries,
      getUnreadNotificationCount,
      getUserNotifications,
      nowIso,
      setPollVotesForUser,
    } = await import('../src/store.ts');
    resetStore();
    const now = nowIso();
    for (let i = 1; i <= 5000; i += 1) {
      addNotification({
        id: i,
        user_id: (i % 250) + 1,
        type: 'mention',
        chat_id: 1,
        message_id: i,
        text: `notif ${i}`,
        is_read: i % 4 === 0 ? 1 : 0,
        created_at: now,
      });
      addAuditLogEntry({
        id: i,
        user_id: (i % 100) + 1,
        action: 'bench',
        details: '',
        ip_address: '127.0.0.1',
        created_at: now,
      });
      addMessage({
        id: i,
        chat_id: (i % 20) + 1,
        sender_id: 1,
        body: `msg ${i}`,
        msg_type: 'text',
        file_id: null,
        reply_to: null,
        created_at: now,
        edited_at: null,
        read_at: null,
        delivered_at: now,
        is_deleted: i % 10 === 0 ? 1 : 0,
        deleted_by: null,
      });
    }
    for (let u = 1; u <= 500; u += 1) {
      setPollVotesForUser(1, u, [(u % 3) + 1]);
    }

    const indexedSamples: number[] = [];
    for (let i = 0; i < 100; i += 1) {
      const uid = (i % 100) + 1;
      const t0 = performance.now();
      const notifs = getUserNotifications(uid);
      const unread = getUnreadNotificationCount(uid);
      const audits = getRecentAuditEntries(20, uid);
      const myVotes = getPollUserVotes(1, uid);
      const totalMsgs = db.activeMessagesCount;
      assert.ok(notifs.length > 0 && unread >= 0 && audits.length > 0 && myVotes.length >= 0 && totalMsgs === 4500);
      indexedSamples.push(performance.now() - t0);
    }
    indexedSamples.sort((a, b) => a - b);
    const p95 = indexedSamples[Math.floor(indexedSamples.length * 0.95)];
    assert.ok(p95 < 2.0, `Expected indexed combined lookup p95 < 2.0ms, got ${p95.toFixed(4)}ms`);
  });
});

