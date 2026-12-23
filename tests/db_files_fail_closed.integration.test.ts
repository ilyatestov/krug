import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import http from 'node:http';
import type { PoolClient } from 'pg';
import { db } from '../src/store.ts';
import { indexFileRecord, unindexFileRecord } from '../src/storeIndexes.ts';

let server: http.Server;
let baseUrl = '';
let pool: (typeof import('../src/db/index.ts'))['pool'];
let userId = 0;
let lockClient: PoolClient | null = null;
let staleFileId: number | null = null;
const previousStatementTimeout = process.env.KRUG_PG_STATEMENT_TIMEOUT_MS;
const enabled = process.env.KRUG_RUN_POSTGRES_INTEGRATION_TESTS === '1' && Boolean(
  process.env.SQL_HOST && process.env.SQL_USER && process.env.SQL_PASSWORD && process.env.SQL_DB_NAME
);

async function request(path: string, token: string): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const raw = await response.text();
  let json: any = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    json = { raw };
  }
  return { status: response.status, json };
}

describe('PostgreSQL file routes fail closed on database read failures', { skip: !enabled }, () => {
  let token = '';

  before(async () => {
    process.env.KRUG_ENABLE_DB_TESTS = '1';
    process.env.KRUG_SKIP_AUTO_LISTEN = '1';
    process.env.KRUG_PG_STATEMENT_TIMEOUT_MS = '500';

    const serverModule = await import('../server.ts');
    ({ pool } = await import('../src/db/index.ts'));
    const app = serverModule.createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (address && typeof address === 'object') baseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });

    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const password = 'StrongPassword123!';
    const registered = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: `file_fail_closed_${suffix}`, password }),
    });
    const registration = await registered.json() as any;
    assert.equal(registered.status, 200, JSON.stringify(registration));
    userId = Number(registration.user?.id || registration.id);
    assert.ok(userId > 0);

    const login = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: `file_fail_closed_${suffix}`, password }),
    });
    const loginResult = await login.json() as any;
    assert.equal(login.status, 200, JSON.stringify(loginResult));
    token = loginResult.token || loginResult.access_token;
    assert.ok(token);
  });

  after(async () => {
    if (lockClient) {
      await lockClient.query('ROLLBACK').catch(() => {});
      lockClient.release();
      lockClient = null;
    }
    if (staleFileId !== null) {
      const stale = db.files.get(staleFileId);
      if (stale) unindexFileRecord(stale);
      db.files.delete(staleFileId);
    }
    if (userId > 0) await pool.query('DELETE FROM public.users WHERE id = $1', [userId]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
    delete process.env.KRUG_ENABLE_DB_TESTS;
    delete process.env.KRUG_SKIP_AUTO_LISTEN;
    if (previousStatementTimeout === undefined) delete process.env.KRUG_PG_STATEMENT_TIMEOUT_MS;
    else process.env.KRUG_PG_STATEMENT_TIMEOUT_MS = previousStatementTimeout;
  });

  it('keeps deleted file metadata invisible when a replica still has a stale local copy', async () => {
    const upload = await fetch(`${baseUrl}/files/upload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        filename: 'cross-replica-delete.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('deleted on another replica').toString('base64'),
      }),
    });
    const uploaded = await upload.json() as any;
    assert.equal(upload.status, 200, JSON.stringify(uploaded));
    const fileId = Number(uploaded.id);
    assert.ok(fileId > 0);
    const staleRecord = db.files.get(fileId);
    assert.ok(staleRecord);

    const deleted = await fetch(`${baseUrl}/files/${fileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(deleted.status, 200, await deleted.text());

    // Restore only the process-local record/indexes to simulate another replica
    // that has not yet observed the durable PostgreSQL deletion.
    db.files.set(fileId, staleRecord);
    indexFileRecord(staleRecord);
    staleFileId = fileId;

    const [download, listing, quota] = await Promise.all([
      request(`/files/${fileId}`, token),
      request('/files?limit=10', token),
      request('/files/quota', token),
    ]);
    assert.equal(download.status, 404, JSON.stringify(download.json));
    assert.equal(listing.status, 200, JSON.stringify(listing.json));
    assert.equal(listing.json.some((item: any) => item.id === fileId), false);
    assert.equal(quota.status, 200, JSON.stringify(quota.json));
    assert.equal(quota.json.user_used_bytes, 0);

    unindexFileRecord(staleRecord);
    db.files.delete(fileId);
    staleFileId = null;
  });

  it('returns 503 instead of consulting stale local file state after PostgreSQL becomes unavailable', async () => {
    // Hold an ACCESS EXCLUSIVE lock from a separate connection. Repository reads
    // hit PostgreSQL, time out, and must return 503 instead of falling back to cache.
    lockClient = await pool.connect();
    await lockClient.query('BEGIN');
    await lockClient.query('LOCK TABLE public.files IN ACCESS EXCLUSIVE MODE');

    const [download, listing, quota] = await Promise.all([
      request('/files/2147483000', token),
      request('/files?limit=10', token),
      request('/files/quota', token),
    ]);
    assert.equal(download.status, 503, JSON.stringify(download.json));
    assert.equal(listing.status, 503, JSON.stringify(listing.json));
    assert.equal(quota.status, 503, JSON.stringify(quota.json));
  });
});
