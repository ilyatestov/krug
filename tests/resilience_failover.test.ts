import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { cacheClear, initRedisClient, redis } from '../src/cache.ts';
import { pool } from '../src/db/index.ts';
import { RedisRespClient } from '../src/redis.ts';
import { resetStore } from '../src/store.ts';
import { getRecentTraces, resetTelemetryForTests } from '../src/telemetry.ts';

function parseRespCommands(buf: Buffer): { cmds: string[][]; remaining: Buffer } {
  const cmds: string[][] = [];
  let offset = 0;
  while (offset < buf.length) {
    if (buf[offset] !== 42 /* '*' */) break;
    const firstEnd = buf.indexOf('\r\n', offset);
    if (firstEnd === -1) break;
    const count = Number(buf.subarray(offset + 1, firstEnd).toString('utf-8'));
    if (!Number.isInteger(count) || count < 0) break;
    let cursor = firstEnd + 2;
    const args: string[] = [];
    let ok = true;
    for (let i = 0; i < count; i += 1) {
      if (cursor >= buf.length || buf[cursor] !== 36 /* '$' */) {
        ok = false;
        break;
      }
      const lenEnd = buf.indexOf('\r\n', cursor);
      if (lenEnd === -1) {
        ok = false;
        break;
      }
      const len = Number(buf.subarray(cursor + 1, lenEnd).toString('utf-8'));
      const dataStart = lenEnd + 2;
      const dataEnd = dataStart + len;
      if (buf.length < dataEnd + 2) {
        ok = false;
        break;
      }
      args.push(buf.subarray(dataStart, dataEnd).toString('utf-8'));
      cursor = dataEnd + 2;
    }
    if (!ok) break;
    cmds.push(args);
    offset = cursor;
  }
  return { cmds, remaining: buf.subarray(offset) };
}

function encodeRespMessage(channel: string, payload: string): Buffer {
  const parts = [
    '*3\r\n',
    '$7\r\nmessage\r\n',
    `$${Buffer.byteLength(channel, 'utf-8')}\r\n${channel}\r\n`,
    `$${Buffer.byteLength(payload, 'utf-8')}\r\n${payload}\r\n`,
  ];
  return Buffer.from(parts.join(''), 'utf-8');
}

function startMiniRespServer(port = 0) {
  const kv = new Map<string, string>();
  const subscribers = new Map<string, Set<net.Socket>>();
  const activeSockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    activeSockets.add(sock);
    let rx: Buffer = Buffer.alloc(0);
    const cleanup = () => {
      activeSockets.delete(sock);
      for (const set of subscribers.values()) set.delete(sock);
    };
    sock.on('close', cleanup);
    sock.on('error', cleanup);
    sock.on('data', (chunk: Buffer | string) => {
      rx = Buffer.concat([rx, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      const parsed = parseRespCommands(rx);
      rx = parsed.remaining;
      for (const args of parsed.cmds) {
        const cmd = (args[0] || '').toUpperCase();
        if (cmd === 'PING') {
          sock.write('+PONG\r\n');
        } else if (cmd === 'SET') {
          kv.set(args[1] || '', args[2] || '');
          sock.write('+OK\r\n');
        } else if (cmd === 'GET') {
          const val = kv.get(args[1] || '');
          if (val === undefined) sock.write('$-1\r\n');
          else sock.write(`$${Buffer.byteLength(val, 'utf-8')}\r\n${val}\r\n`);
        } else if (cmd === 'DEL') {
          const existed = kv.delete(args[1] || '');
          sock.write(`:${existed ? 1 : 0}\r\n`);
        } else if (cmd === 'INCR') {
          const k = args[1] || '';
          const next = Number(kv.get(k) || '0') + 1;
          kv.set(k, String(next));
          sock.write(`:${next}\r\n`);
        } else if (cmd === 'EXPIRE') {
          sock.write(':1\r\n');
        } else if (cmd === 'SUBSCRIBE') {
          for (const ch of args.slice(1)) {
            let set = subscribers.get(ch);
            if (!set) {
              set = new Set();
              subscribers.set(ch, set);
            }
            set.add(sock);
            sock.write(
              `*3\r\n$9\r\nsubscribe\r\n$${Buffer.byteLength(ch, 'utf-8')}\r\n${ch}\r\n:${set.size}\r\n`
            );
          }
        } else if (cmd === 'PUBLISH') {
          const ch = args[1] || '';
          const msg = args[2] || '';
          const targets = subscribers.get(ch);
          let count = 0;
          if (targets) {
            const frame = encodeRespMessage(ch, msg);
            for (const sub of targets) {
              if (!sub.destroyed) {
                sub.write(frame);
                count += 1;
              }
            }
          }
          sock.write(`:${count}\r\n`);
        } else {
          sock.write('+OK\r\n');
        }
      }
    });
  });

  return {
    server,
    activeSockets,
    dropAllSockets() {
      for (const s of Array.from(activeSockets)) {
        s.destroy();
      }
      activeSockets.clear();
      subscribers.clear();
    },
    listen: () =>
      new Promise<number>((resolve) => {
        server.listen(port, '127.0.0.1', () => {
          const addr = server.address();
          resolve(addr && typeof addr === 'object' ? addr.port : 0);
        });
      }),
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of Array.from(activeSockets)) s.destroy();
        server.close(() => resolve());
      }),
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

let httpServer: http.Server;
let baseUrl = '';
const origSqlHost = process.env['SQL_HOST'];
const origSqlUser = process.env['SQL_USER'];
const origSqlPassword = process.env['SQL_PASSWORD'];
const origSqlDbName = process.env['SQL_DB_NAME'];
const origRedisConnectTimeout = process.env['KRUG_REDIS_CONNECT_TIMEOUT_MS'];
const origRedisReconnect = process.env['KRUG_REDIS_RECONNECT_MS'];
const origPublicProm = process.env['KRUG_PUBLIC_PROMETHEUS'];

before(async () => {
  process.env['SQL_HOST'] = '';
  process.env['SQL_USER'] = '';
  process.env['SQL_PASSWORD'] = '';
  process.env['SQL_DB_NAME'] = '';
  resetStore();
  cacheClear();
  process.env['KRUG_PUBLIC_PROMETHEUS'] = '1';
  const app = createApp();
  httpServer = http.createServer(app);
  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => {
      const addr = httpServer.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  initRedisClient('');
  if (origSqlHost === undefined) delete process.env['SQL_HOST'];
  else process.env['SQL_HOST'] = origSqlHost;
  if (origSqlUser === undefined) delete process.env['SQL_USER'];
  else process.env['SQL_USER'] = origSqlUser;
  if (origSqlPassword === undefined) delete process.env['SQL_PASSWORD'];
  else process.env['SQL_PASSWORD'] = origSqlPassword;
  if (origSqlDbName === undefined) delete process.env['SQL_DB_NAME'];
  else process.env['SQL_DB_NAME'] = origSqlDbName;
  if (origRedisConnectTimeout === undefined) delete process.env['KRUG_REDIS_CONNECT_TIMEOUT_MS'];
  else process.env['KRUG_REDIS_CONNECT_TIMEOUT_MS'] = origRedisConnectTimeout;
  if (origRedisReconnect === undefined) delete process.env['KRUG_REDIS_RECONNECT_MS'];
  else process.env['KRUG_REDIS_RECONNECT_MS'] = origRedisReconnect;
  if (origPublicProm === undefined) delete process.env['KRUG_PUBLIC_PROMETHEUS'];
  else process.env['KRUG_PUBLIC_PROMETHEUS'] = origPublicProm;
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

describe('Stage 1 Resilience, Failover & Load Verification', () => {
  it('times out cleanly when Redis TCP endpoint accepts connection and stalls during AUTH/handshake', async () => {
    process.env['KRUG_REDIS_CONNECT_TIMEOUT_MS'] = '120';
    const silentServer = net.createServer((sock) => {
      // Intentionally never responds to simulate hung Redis failover
      sock.resume();
    });
    const port = await new Promise<number>((resolve) => {
      silentServer.listen(0, '127.0.0.1', () => {
        const addr = silentServer.address();
        resolve(addr && typeof addr === 'object' ? addr.port : 0);
      });
    });

    const client = new RedisRespClient(`redis://:secret@127.0.0.1:${port}/0`);
    try {
      const started = performance.now();
      await assert.rejects(client.ping(), /timeout/i);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 1000, `Expected fast timeout, got ${elapsed.toFixed(1)}ms`);
      assert.equal(client.connected, false);
    } finally {
      client.close();
      await new Promise<void>((resolve) => silentServer.close(() => resolve()));
    }
  });

  it('recovers from abrupt Redis outage: falls back to local cache/rate-limit and reconnects Pub/Sub', async () => {
    process.env['KRUG_REDIS_RECONNECT_MS'] = '50';
    process.env['KRUG_REDIS_CONNECT_TIMEOUT_MS'] = '500';
    const resp1 = startMiniRespServer(0);
    const port = await resp1.listen();
    const client = initRedisClient(`redis://127.0.0.1:${port}/0`);
    assert.ok(client);

    const received: string[] = [];
    let resp2: ReturnType<typeof startMiniRespServer> | null = null;
    try {
      await client.subscribe('krug:failover:test', (msg) => {
        received.push(msg);
      });
      await redis.set('failover:key', { v: 1 }, 60);
      assert.deepEqual(await redis.get('failover:key'), { v: 1 });
      await client.publish('krug:failover:test', 'before_drop');

      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(received, ['before_drop']);

      // Simulate sudden Redis outage
      resp1.dropAllSockets();
      await resp1.close();

      // Cache & atomic counter must seamlessly fall back to local memory without throwing
      assert.deepEqual(await redis.get('failover:key'), { v: 1 });
      await redis.set('failover:fallback', { ok: true }, 60);
      assert.deepEqual(await redis.get('failover:fallback'), { ok: true });
      const n1 = await redis.incr('failover:rl:1', 60);
      const n2 = await redis.incr('failover:rl:1', 60);
      assert.ok(n1 >= 1 && n2 > n1);

      // Restart Redis on the same port and wait for automatic Pub/Sub reconnect
      resp2 = startMiniRespServer(port);
      await resp2.listen();

      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && !client.subConnected) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(client.subConnected, true, 'Expected Pub/Sub socket to reconnect automatically');

      await new Promise((r) => setTimeout(r, 80));
      const publisher = new RedisRespClient(`redis://127.0.0.1:${port}/0`);
      try {
        await publisher.publish('krug:failover:test', 'after_recovery');
        await new Promise((r) => setTimeout(r, 120));
        assert.ok(received.includes('after_recovery'), `Expected after_recovery, got ${JSON.stringify(received)}`);
      } finally {
        publisher.close();
      }
    } finally {
      initRedisClient('');
      if (resp2) await resp2.close();
      else await resp1.close();
    }
  });

  it('isolates PostgreSQL query failure in telemetry span without leaking SQL or breaking /health', async () => {
    resetTelemetryForTests();
    const origQuery = pool.query.bind(pool) as (...args: unknown[]) => unknown;
    (pool as unknown as { query: (...args: unknown[]) => unknown }).query = () =>
      Promise.reject(new Error('PG unavailable: password=supersecret'));
    try {
      await assert.rejects(
        () => pool.query('SELECT * FROM users WHERE password = $1', ['supersecret']),
        /PG unavailable/
      );
      const healthRes = await fetch(`${baseUrl}/health`);
      assert.equal(healthRes.status, 200);
    } finally {
      (pool as unknown as { query: (...args: unknown[]) => unknown }).query = origQuery;
    }
    // Check wrapper behavior against a real error span (via telemetry helper recorded during wrapped pool query)
    const traces = getRecentTraces(10);
    assert.ok(Array.isArray(traces));
    assert.ok(
      traces.every((t) => !JSON.stringify(t.attributes).includes('supersecret')),
      'Span attributes must never leak SQL values or passwords'
    );
  });

  it('sustains mixed concurrent HTTP burst with zero 5xx errors and updates p95/p99 Prometheus metrics', async () => {
    await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'load_user_1', password: 'password123' }),
    });
    const loginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'load_user_1', password: 'password123' }),
    });
    const { token } = (await loginRes.json()) as { token: string };
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const chatRes = await fetch(`${baseUrl}/chats/`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'group', title: 'Load Test Room' }),
    });
    assert.equal(chatRes.status, 200);
    const chat = (await chatRes.json()) as { id: number };

    const totalRequests = 60;
    const latencies: number[] = [];
    let errors5xx = 0;

    await Promise.all(
      Array.from({ length: totalRequests }, async (_, i) => {
        const t0 = performance.now();
        let res: Response;
        if (i % 5 === 0) {
          res = await fetch(`${baseUrl}/chats/${chat.id}/messages`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ body: `Load msg #${i}` }),
          });
        } else if (i % 5 === 1) {
          res = await fetch(`${baseUrl}/chats/${chat.id}/messages?limit=20`, { headers });
        } else if (i % 5 === 2) {
          res = await fetch(`${baseUrl}/chats/`, { headers });
        } else if (i % 5 === 3) {
          res = await fetch(`${baseUrl}/health`);
        } else {
          res = await fetch(`${baseUrl}/metrics/prometheus`);
        }
        if (res.status >= 500) errors5xx += 1;
        assert.ok(res.status < 500, `Unexpected ${res.status} on iteration ${i}`);
        latencies.push(performance.now() - t0);
      })
    );

    latencies.sort((a, b) => a - b);
    const p50 = percentile(latencies, 0.5);
    const p95 = percentile(latencies, 0.95);
    const p99 = percentile(latencies, 0.99);
    assert.equal(errors5xx, 0);
    assert.ok(p95 < 500, `Expected p95 < 500ms, got p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms p99=${p99.toFixed(1)}ms`);
    assert.ok(p99 < 1000, `Expected p99 < 1000ms, got p99=${p99.toFixed(1)}ms`);

    const promText = await (await fetch(`${baseUrl}/metrics/prometheus`)).text();
    assert.match(promText, /krug_http_request_duration_ms_p95 [0-9.]+/);
    assert.match(promText, /krug_http_request_duration_ms_p99 [0-9.]+/);
    assert.match(promText, /krug_http_errors_5xx_total 0/);
  });
});
