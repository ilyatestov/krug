import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { hashPassword, hashPasswordAsync, verifyPasswordAsync } from '../src/auth.ts';
import { exportStoreSnapshot, restoreStoreSnapshot } from '../src/backup.ts';
import { cacheClear } from '../src/cache.ts';
import { db, resetStore } from '../src/store.ts';

function validTinyPngBuffer(): Buffer {
  // Valid PNG header + minimal IHDR chunk
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.from([0x00, 0x00, 0x00, 0x0d]);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.from([
    0x00, 0x00, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00,
  ]);
  const crc = Buffer.from([0x1f, 0x15, 0xc4, 0x89]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc]);
}

describe('Block 5: Async Auth, Cursor Pagination, Media Security, OAuth UX & Prometheus', () => {
  let server: http.Server;
  let baseUrl = '';
  let tmpDir = '';

  const savedEnv = {
    KRUG_STORAGE_DRIVER: process.env.KRUG_STORAGE_DRIVER,
    KRUG_STORAGE_DIR: process.env.KRUG_STORAGE_DIR,
    KRUG_BACKUP_DIR: process.env.KRUG_BACKUP_DIR,
    KRUG_PUBLIC_PROMETHEUS: process.env.KRUG_PUBLIC_PROMETHEUS,
    KRUG_ADMIN_PASSWORD: process.env.KRUG_ADMIN_PASSWORD,
    KRUG_OIDC_CLIENT_ID: process.env.KRUG_OIDC_CLIENT_ID,
    KRUG_OIDC_CLIENT_SECRET: process.env.KRUG_OIDC_CLIENT_SECRET,
    KRUG_OIDC_AUTH_URL: process.env.KRUG_OIDC_AUTH_URL,
    KRUG_OIDC_TOKEN_URL: process.env.KRUG_OIDC_TOKEN_URL,
    KRUG_OIDC_USERINFO_URL: process.env.KRUG_OIDC_USERINFO_URL,
  };

  function restoreEnvKey(key: keyof typeof savedEnv): void {
    const val = savedEnv[key];
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }

  before(async () => {
    resetStore();
    cacheClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-block5-'));
    process.env.KRUG_BACKUP_DIR = path.join(tmpDir, 'backups');
    process.env.KRUG_STORAGE_DRIVER = 'fs';
    process.env.KRUG_STORAGE_DIR = path.join(tmpDir, 'objects');
    process.env.KRUG_ADMIN_PASSWORD = 'block5-admin-pass';

    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (addr && typeof addr === 'object') {
      baseUrl = `http://127.0.0.1:${addr.port}`;
    }
  });

  after(async () => {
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
    return { status: res.status, headers: res.headers, json, text };
  }

  it('performs non-blocking PBKDF2 hashing/verification and handles parallel auth requests', async () => {
    const syncHash = hashPassword('ParallelSecret1!', 'salt1234');
    const asyncHash = await hashPasswordAsync('ParallelSecret1!', 'salt1234');
    assert.equal(asyncHash, syncHash);
    assert.equal(await verifyPasswordAsync('ParallelSecret1!', asyncHash, 'salt1234'), true);
    assert.equal(await verifyPasswordAsync('WrongSecret1!', asyncHash, 'salt1234'), false);

    const usernames = ['b5_user1', 'b5_user2', 'b5_user3', 'b5_user4', 'b5_user5'];
    const regResults = await Promise.all(
      usernames.map((u) =>
        api('/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: u, password: 'Password123!' }),
        })
      )
    );
    for (const r of regResults) {
      assert.equal(r.status, 200);
    }

    const loginResults = await Promise.all(
      usernames.map((u) =>
        api('/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: u, password: 'Password123!' }),
        })
      )
    );
    for (const r of loginResults) {
      assert.equal(r.status, 200);
      assert.ok(r.json.token);
    }
  });

  it('supports before_id and after_id cursor pagination on chat messages', async () => {
    const login = await api('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'b5_user1', password: 'Password123!' }),
    });
    const token = login.json.token as string;
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const createdChat = await api('/chats', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ kind: 'group', title: 'Cursor Pagination Chat' }),
    });
    assert.equal(createdChat.status, 200);
    const chatId = createdChat.json.id as number;

    const ids: number[] = [];
    for (let i = 1; i <= 6; i++) {
      const m = await api(`/chats/${chatId}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ body: `Cursor message #${i}` }),
      });
      assert.equal(m.status, 200);
      ids.push(m.json.id);
    }

    const olderPage = await api(`/chats/${chatId}/messages?before_id=${ids[4]}&limit=2&order=desc`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(olderPage.status, 200);
    assert.deepEqual(
      olderPage.json.map((m: { id: number }) => m.id),
      [ids[3], ids[2]]
    );

    const newerPage = await api(`/chats/${chatId}/messages?after_id=${ids[1]}&limit=2&order=asc`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(newerPage.status, 200);
    assert.deepEqual(
      newerPage.json.map((m: { id: number }) => m.id),
      [ids[2], ids[3]]
    );
  });

  it('validates magic bytes, avoids RAM duplication on fs driver, preserves files in snapshots, and serves ETag 304', async () => {
    const login = await api('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'b5_user2', password: 'Password123!' }),
    });
    const token = login.json.token as string;
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // Fake PNG text must be rejected
    const fakePng = await api('/files/upload', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filename: 'spoofed.png',
        mime_type: 'image/png',
        content_base64: Buffer.from('not really a png', 'utf-8').toString('base64'),
      }),
    });
    assert.equal(fakePng.status, 400);

    // Executable MZ disguised as txt must be rejected
    const fakeExe = await api('/files/upload', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filename: 'payload.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('MZ\x90\x00executable', 'latin1').toString('base64'),
      }),
    });
    assert.equal(fakeExe.status, 400);

    // Fake PDF must be rejected
    const fakePdf = await api('/files/upload', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filename: 'fake.pdf',
        mime_type: 'application/pdf',
        content_base64: Buffer.from('<html>not a pdf</html>', 'utf-8').toString('base64'),
      }),
    });
    assert.equal(fakePdf.status, 400);

    // Valid PNG upload on fs storage driver
    const pngBytes = validTinyPngBuffer();
    const okPng = await api('/files/upload', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filename: 'avatar.png',
        mime_type: 'image/png',
        content_base64: pngBytes.toString('base64'),
      }),
    });
    assert.equal(okPng.status, 200);
    assert.equal(okPng.json.storage_driver, 'fs');
    const fileId = okPng.json.id as number;

    const memRec = db.files.get(fileId);
    assert.ok(memRec);
    assert.equal(memRec.data.length, 0);

    const encName = `file_${fileId}_${memRec.checksum.slice(0, 12)}.enc`;
    assert.ok(fs.existsSync(path.join(tmpDir, 'objects', encName)));

    // Snapshot export must still pull encrypted bytes from fs storage
    const snapshot = exportStoreSnapshot();
    const exportedEntry = snapshot.files.find(([id]) => id === fileId)?.[1];
    assert.ok(exportedEntry && exportedEntry.data_b64.length > 0);

    // Download returns ETag + Cache-Control and supports 304 Not Modified
    const download1 = await fetch(`${baseUrl}/files/${fileId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(download1.status, 200);
    const etag = download1.headers.get('etag');
    assert.equal(etag, `"${okPng.json.checksum}"`);
    assert.equal(download1.headers.get('cache-control'), 'private, no-store, max-age=0');
    assert.equal(download1.headers.get('x-content-type-options'), 'nosniff');
    const downloadedBuf = Buffer.from(await download1.arrayBuffer());
    assert.ok(downloadedBuf.equals(pngBytes));

    const download304 = await fetch(`${baseUrl}/files/${fileId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'If-None-Match': etag!,
      },
    });
    assert.equal(download304.status, 304);

    // Snapshot restore keeps file decryptable
    restoreStoreSnapshot(snapshot);
    const afterRestore = await fetch(`${baseUrl}/files/${fileId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(afterRestore.status, 200);
    assert.ok(Buffer.from(await afterRestore.arrayBuffer()).equals(pngBytes));
  });

  it('redirects browser OAuth callbacks to / with HttpOnly cookie while preserving JSON for API clients', async () => {
    const mockOidcServer = http.createServer((req, res) => {
      if (req.url === '/token' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'mock-oidc-token' }));
        return;
      }
      if (req.url === '/userinfo') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sub: 'oidc-555', email: 'oidc5@example.com', name: 'OIDC Browser User' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockOidcServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockOidcServer.address() as { port: number };
    const oidcBase = `http://127.0.0.1:${addr.port}`;

    process.env.KRUG_OIDC_CLIENT_ID = 'krug-oidc-client';
    process.env.KRUG_OIDC_CLIENT_SECRET = 'krug-oidc-secret';
    process.env.KRUG_OIDC_AUTH_URL = `${oidcBase}/authorize`;
    process.env.KRUG_OIDC_TOKEN_URL = `${oidcBase}/token`;
    process.env.KRUG_OIDC_USERINFO_URL = `${oidcBase}/userinfo`;

    try {
      const start1 = await api('/auth/oauth/oidc/start');
      assert.equal(start1.status, 200);
      assert.equal(start1.json.configured, true);

      const browserCb = await fetch(
        `${baseUrl}/auth/oauth/oidc/callback?code=auth-code-1&state=${encodeURIComponent(start1.json.state)}`,
        {
          headers: { Accept: 'text/html,application/xhtml+xml' },
          redirect: 'manual',
        }
      );
      assert.equal(browserCb.status, 302);
      assert.equal(browserCb.headers.get('location'), '/');
      const setCookie = browserCb.headers.get('set-cookie') || '';
      assert.ok(setCookie.includes('krug_session='));
      assert.ok(setCookie.includes('HttpOnly'));

      const start2 = await api('/auth/oauth/oidc/start');
      const apiCb = await api(
        `/auth/oauth/oidc/callback?code=auth-code-2&state=${encodeURIComponent(start2.json.state)}`,
        { headers: { Accept: 'application/json' } }
      );
      assert.equal(apiCb.status, 200);
      assert.ok(apiCb.json.token);
      assert.equal(apiCb.json.user.email !== undefined || apiCb.json.user.username !== undefined, true);
    } finally {
      await new Promise<void>((resolve) => mockOidcServer.close(() => resolve()));
      restoreEnvKey('KRUG_OIDC_CLIENT_ID');
      restoreEnvKey('KRUG_OIDC_CLIENT_SECRET');
      restoreEnvKey('KRUG_OIDC_AUTH_URL');
      restoreEnvKey('KRUG_OIDC_TOKEN_URL');
      restoreEnvKey('KRUG_OIDC_USERINFO_URL');
    }
  });

  it('propagates X-Request-Id and serves Prometheus exposition format on /metrics/prometheus', async () => {
    const autoReq = await api('/health');
    assert.equal(autoReq.status, 200);
    const generatedId = autoReq.headers.get('x-request-id') || '';
    assert.ok(/^[A-Za-z0-9_.-]{8,64}$/.test(generatedId));

    const tracedReq = await api('/health', {
      headers: { 'X-Request-Id': 'trace-block5-req-01' },
    });
    assert.equal(tracedReq.status, 200);
    assert.equal(tracedReq.headers.get('x-request-id'), 'trace-block5-req-01');

    delete process.env.KRUG_PUBLIC_PROMETHEUS;
    const unauthProm = await api('/metrics/prometheus');
    assert.equal(unauthProm.status, 401);

    const loginMember = await api('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'b5_user1', password: 'Password123!' }),
    });
    const memberToken = loginMember.json.token as string;
    const memberProm = await api('/metrics/prometheus', {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    assert.equal(memberProm.status, 403);

    const claim = await api('/auth/claim-admin', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${memberToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ passcode: 'block5-admin-pass' }),
    });
    assert.equal(claim.status, 200);

    const adminProm = await api('/metrics/prometheus', {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    assert.equal(adminProm.status, 200);
    assert.ok((adminProm.headers.get('content-type') || '').includes('text/plain; version=0.0.4'));
    assert.ok(adminProm.text.includes('# TYPE krug_http_requests_total counter'));
    assert.ok(adminProm.text.includes('krug_uptime_seconds '));
    assert.ok(adminProm.text.includes('krug_ws_connections '));
    assert.ok(adminProm.text.includes('krug_process_resident_memory_bytes '));
    assert.ok(adminProm.text.includes('krug_cache_hits_total '));

    process.env.KRUG_PUBLIC_PROMETHEUS = '1';
    const publicProm = await api('/metrics/prometheus');
    assert.equal(publicProm.status, 200);
    assert.ok(publicProm.text.includes('krug_http_requests_total '));
    restoreEnvKey('KRUG_PUBLIC_PROMETHEUS');
  });
});
