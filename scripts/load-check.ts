import assert from 'node:assert/strict';
import http from 'node:http';
import { cacheClear } from '../src/cache.ts';
import { resetStore } from '../src/store.ts';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

async function main() {
  process.env['KRUG_SKIP_AUTO_LISTEN'] = '1';
  if (process.env['KRUG_LOAD_ALLOW_REMOTE_DB'] !== '1') {
    process.env['SQL_HOST'] = '';
    process.env['SQL_USER'] = '';
    process.env['SQL_PASSWORD'] = '';
    process.env['SQL_DB_NAME'] = '';
    process.env['KRUG_REDIS_URL'] = '';
  }
  const { createApp } = await import('../server.ts');

  const totalRequests = Math.max(20, Number(process.env['KRUG_LOAD_REQUESTS'] || 120));
  const concurrency = Math.max(1, Math.min(50, Number(process.env['KRUG_LOAD_CONCURRENCY'] || 20)));
  const maxP95Ms = Number(process.env['KRUG_LOAD_MAX_P95_MS'] || 500);
  const maxP99Ms = Number(process.env['KRUG_LOAD_MAX_P99_MS'] || 1000);

  resetStore();
  cacheClear();
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'load_check_bot', password: 'password123' }),
    });
    const loginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'load_check_bot', password: 'password123' }),
    });
    const { token } = (await loginRes.json()) as { token: string };
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const chat = (await (
      await fetch(`${baseUrl}/chats/`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'group', title: 'Load Check' }),
      })
    ).json()) as { id: number };

    const latencies: number[] = [];
    let errors5xx = 0;
    let nextIdx = 0;

    const worker = async () => {
      while (true) {
        const idx = nextIdx;
        nextIdx += 1;
        if (idx >= totalRequests) break;
        const start = performance.now();
        let res: Response;
        if (idx % 4 === 0) {
          res = await fetch(`${baseUrl}/chats/${chat.id}/messages`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ body: `msg-${idx}` }),
          });
        } else if (idx % 4 === 1) {
          res = await fetch(`${baseUrl}/chats/${chat.id}/messages?limit=30`, { headers });
        } else if (idx % 4 === 2) {
          res = await fetch(`${baseUrl}/chats/`, { headers });
        } else {
          res = await fetch(`${baseUrl}/health`);
        }
        if (res.status >= 500) errors5xx += 1;
        latencies.push(performance.now() - start);
      }
    };

    const startedAt = performance.now();
    await Promise.all(Array.from({ length: concurrency }, worker));
    const totalMs = performance.now() - startedAt;

    latencies.sort((a, b) => a - b);
    const p50 = percentile(latencies, 0.5);
    const p95 = percentile(latencies, 0.95);
    const p99 = percentile(latencies, 0.99);
    const rps = Math.round((totalRequests / (totalMs / 1000)) * 10) / 10;

    console.log(
      JSON.stringify({
        total_requests: totalRequests,
        concurrency,
        rps,
        p50_ms: Number(p50.toFixed(2)),
        p95_ms: Number(p95.toFixed(2)),
        p99_ms: Number(p99.toFixed(2)),
        errors_5xx: errors5xx,
      })
    );

    if (errors5xx > 0 || p95 > maxP95Ms || p99 > maxP99Ms) {
      throw new Error(
        `Load check SLA failed: errors5xx=${errors5xx} p95=${p95.toFixed(1)}ms (max ${maxP95Ms}) p99=${p99.toFixed(1)}ms (max ${maxP99Ms})`
      );
    }
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
