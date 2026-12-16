import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { BoundedBlobUrlCache } from '../frontend/format.js';
import { createApp } from '../server.ts';
import { isSafeSessionToken } from '../src/auth.ts';
import { cacheClear } from '../src/cache.ts';
import { buildSafeContentDisposition, resolveSafeMimeType } from '../src/files.ts';
import { validatePublicPreviewUrl } from '../src/linkPreview.ts';
import { resolveOAuthBaseOrigin } from '../src/oauth.ts';
import { createCompressionMiddleware, MAX_COMPRESS_BUFFER_BYTES } from '../src/proxy.ts';
import { clearMemoryObjects } from '../src/storage.ts';
import { db, resetStore } from '../src/store.ts';
import { validateWebhookUrl } from '../src/webhooks.ts';
import { attachWebSocket } from '../src/ws.ts';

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

describe('Security Hardening & Performance Optimizations', () => {
  let server: http.Server;
  let baseUrl = '';
  let tmpDir = '';

  const savedEnv: Record<string, string | undefined> = {
    KRUG_BACKUP_DIR: process.env.KRUG_BACKUP_DIR,
    KRUG_STORAGE_DIR: process.env.KRUG_STORAGE_DIR,
    KRUG_STORAGE_DRIVER: process.env.KRUG_STORAGE_DRIVER,
    KRUG_DISABLE_LINK_PREVIEW: process.env.KRUG_DISABLE_LINK_PREVIEW,
    APP_URL: process.env.APP_URL,
  };

  before(async () => {
    resetStore();
    cacheClear();
    clearMemoryObjects();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-secperf-'));
    process.env.KRUG_BACKUP_DIR = path.join(tmpDir, 'backups');
    process.env.KRUG_STORAGE_DIR = path.join(tmpDir, 'objects');
    process.env.KRUG_STORAGE_DRIVER = 'memory';
    process.env.KRUG_DISABLE_LINK_PREVIEW = '1';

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
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('omits X-Powered-By header and includes defensive browser security headers', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-permitted-cross-domain-policies'), 'none');
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.match(res.headers.get('permissions-policy') || '', /microphone=\(self\)/);
  });

  it('handles malformed cookies without throwing URIError 500 across auth and SSE routes', async () => {
    const sessionRes = await api(baseUrl, '/auth/session', {
      headers: { Cookie: 'krug_session=%E0%A4%A; broken=%ZZ' },
    });
    assert.equal(sessionRes.status, 200);
    assert.equal(sessionRes.json.authenticated, false);

    const meRes = await api(baseUrl, '/auth/me', {
      headers: { Cookie: 'krug_session=%ZZ%20bad' },
    });
    assert.equal(meRes.status, 401);

    const sseRes = await api(baseUrl, '/events', {
      headers: { Cookie: 'krug_session=%ZZ' },
    });
    assert.equal(sseRes.status, 401);

    const encodedControlRes = await api(baseUrl, '/auth/me', {
      headers: { Cookie: 'krug_session=valid%00token%0d%0a' },
    });
    assert.equal(encodedControlRes.status, 401);
    assert.equal(isSafeSessionToken('valid\x00token'), false);
    assert.equal(isSafeSessionToken('valid\r\ntoken'), false);
    assert.equal(isSafeSessionToken('a'.repeat(5000)), false);
  });

  it('rejects extensionless uploads, neutralizes spoofed HTML/SVG MIME types, and sanitizes Content-Disposition', async () => {
    await api(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'sec_uploader', password: 'Password123!' },
    });
    const login = await api(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'sec_uploader', password: 'Password123!' },
    });
    const token = login.json.token as string;

    // Extensionless upload blocked
    const noExtRes = await api(baseUrl, '/files/upload', {
      method: 'POST',
      token,
      body: {
        filename: 'payload',
        mime_type: 'text/html',
        content_base64: Buffer.from('<script>alert(1)</script>').toString('base64'),
      },
    });
    assert.equal(noExtRes.status, 400);

    // .txt claiming text/html is downgraded to safe text/plain; charset=utf-8
    const spoofedRes = await api(baseUrl, '/files/upload', {
      method: 'POST',
      token,
      body: {
        filename: 'notes"inject.txt',
        mime_type: 'text/html',
        content_base64: Buffer.from('<script>alert(1)</script>').toString('base64'),
      },
    });
    assert.equal(spoofedRes.status, 200);
    assert.equal(spoofedRes.json.mime_type, 'text/plain; charset=utf-8');

    const previewRes = await fetch(`${baseUrl}/files/${spoofedRes.json.id}?preview=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(previewRes.headers.get('x-content-type-options'), 'nosniff');
    const disp = previewRes.headers.get('content-disposition') || '';
    assert.ok(!disp.includes('"inject'), 'Quotes must be stripped in ASCII fallback');
    assert.match(disp, /filename\*=UTF-8''/);

    assert.equal(resolveSafeMimeType('.bin', 'image/svg+xml'), 'application/octet-stream');
    assert.equal(resolveSafeMimeType('.txt', 'application/xhtml+xml'), 'text/plain; charset=utf-8');
    assert.doesNotMatch(buildSafeContentDisposition('attachment', 'bad"\r\nname.txt'), /[\r\n]/);
  });

  it('sanitizes Host headers when resolving OAuth fallback origin', () => {
    delete process.env.APP_URL;
    const valid = resolveOAuthBaseOrigin({
      protocol: 'https',
      get: (h: string) => (h.toLowerCase() === 'host' ? 'krug.example.com:8443' : undefined),
    } as any);
    assert.equal(valid, 'https://krug.example.com:8443');

    const injected = resolveOAuthBaseOrigin({
      protocol: 'http',
      get: (h: string) => (h.toLowerCase() === 'host' ? 'evil.com/path\r\nX-Inject: 1' : undefined),
    } as any);
    assert.equal(injected, 'http://localhost:3000');
  });

  it('streams large responses without failing when exceeding compression buffer cap', async () => {
    const testApp = express();
    testApp.use(createCompressionMiddleware());
    testApp.get('/big-json', (_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      const oversized = 'x'.repeat(MAX_COMPRESS_BUFFER_BYTES + 4096);
      res.write('{"payload":"');
      res.write(oversized);
      res.end('"}');
    });

    const srv = http.createServer(testApp);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = srv.address() as net.AddressInfo;
      const res = await fetch(`http://127.0.0.1:${addr.port}/big-json`, {
        headers: { 'Accept-Encoding': 'gzip' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-encoding'), null);
      const parsed = await res.json();
      assert.equal(parsed.payload.length, MAX_COMPRESS_BUFFER_BYTES + 4096);
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('enforces O(1) indexed ACL for forwarded files and chat avatars, and expires TTL files deterministically', async () => {
    await api(baseUrl, '/auth/register', { method: 'POST', body: { username: 'idx_alice', password: 'Password123!' } });
    const loginA = await api(baseUrl, '/auth/login', { method: 'POST', body: { username: 'idx_alice', password: 'Password123!' } });
    const tokenA = loginA.json.token as string;

    await api(baseUrl, '/auth/register', { method: 'POST', body: { username: 'idx_bob', password: 'Password123!' } });
    const loginB = await api(baseUrl, '/auth/login', { method: 'POST', body: { username: 'idx_bob', password: 'Password123!' } });
    const tokenB = loginB.json.token as string;
    const bobId = loginB.json.user.id as number;

    const srcChat = await api(baseUrl, '/chats/', { method: 'POST', token: tokenA, body: { title: 'SrcOnly' } });
    const dstChat = await api(baseUrl, '/chats/', {
      method: 'POST',
      token: tokenA,
      body: { title: 'DstWithBob', member_ids: [bobId] },
    });

    const up = await api(baseUrl, `/files/upload?chat_id=${srcChat.json.id}`, {
      method: 'POST',
      token: tokenA,
      body: { filename: 'shared.txt', mime_type: 'text/plain', content_base64: Buffer.from('hello').toString('base64') },
    });
    const fileId = up.json.id as number;

    // Before forwarding, Bob cannot read file from SrcOnly
    const beforeFwd = await fetch(`${baseUrl}/files/${fileId}`, { headers: { Authorization: `Bearer ${tokenB}` } });
    assert.equal(beforeFwd.status, 403);

    // Send in SrcOnly and forward to DstWithBob
    const msg = await api(baseUrl, `/chats/${srcChat.json.id}/messages`, {
      method: 'POST',
      token: tokenA,
      body: { body: 'check', msg_type: 'file', file_id: fileId },
    });
    await api(baseUrl, `/chats/${srcChat.json.id}/messages/${msg.json.id}/forward`, {
      method: 'POST',
      token: tokenA,
      body: { target_chat_id: dstChat.json.id },
    });

    const afterFwd = await fetch(`${baseUrl}/files/${fileId}`, { headers: { Authorization: `Bearer ${tokenB}` } });
    assert.equal(afterFwd.status, 200);
    assert.ok(db.messageChatIdsByFileId.get(fileId)?.has(dstChat.json.id));

    // O(1) immediate expiration check even inside retention cooldown
    const ttlUp = await api(baseUrl, `/files/upload?chat_id=${dstChat.json.id}&ttl_seconds=0.05`, {
      method: 'POST',
      token: tokenA,
      body: { filename: 'ephemeral.txt', mime_type: 'text/plain', content_base64: Buffer.from('temp').toString('base64') },
    });
    assert.equal(ttlUp.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    const afterExp = await fetch(`${baseUrl}/files/${ttlUp.json.id}`, { headers: { Authorization: `Bearer ${tokenA}` } });
    assert.equal(afterExp.status, 404);
  });

  it('evicts oldest blob URLs and invokes revoke callback in BoundedBlobUrlCache', () => {
    const revoked: string[] = [];
    const cache = new BoundedBlobUrlCache(2, (url: string) => revoked.push(url));
    cache.set('a', 'blob:1');
    cache.set('b', 'blob:2');
    assert.equal(cache.get('a'), 'blob:1'); // 'a' becomes MRU, 'b' becomes oldest
    cache.set('c', 'blob:3');
    assert.equal(cache.size, 2);
    assert.equal(cache.has('b'), false);
    assert.equal(cache.has('a'), true);
    assert.equal(cache.has('c'), true);
    assert.deepEqual(revoked, ['blob:2']);

    cache.clear();
    assert.equal(cache.size, 0);
    assert.deepEqual(revoked, ['blob:2', 'blob:1', 'blob:3']);
  });

  it('blocks bracketed IPv6 and hex-mapped IPv4 SSRF URLs and hides last_login_at when presence is disabled', async () => {
    const blockedUrls = [
      'http://[::1]/hook',
      'http://[::ffff:127.0.0.1]/hook',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[fe80::1]/',
      'http://user:pass@example.com/hook',
    ];
    for (const url of blockedUrls) {
      assert.throws(() => validateWebhookUrl(url));
      assert.throws(() => validatePublicPreviewUrl(url));
    }

    await api(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'priv_target', password: 'Password123!' },
    });
    const loginT = await api(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'priv_target', password: 'Password123!' },
    });
    const targetId = (loginT.json.user as { id: number }).id;
    await api(baseUrl, '/users/me/privacy', {
      method: 'PUT',
      token: loginT.json.token as string,
      body: { online_visible: false },
    });

    await api(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'priv_viewer', password: 'Password123!' },
    });
    const loginV = await api(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'priv_viewer', password: 'Password123!' },
    });

    const profileRes = await api(baseUrl, `/users/${targetId}`, {
      token: loginV.json.token as string,
    });
    assert.equal(profileRes.status, 200);
    assert.equal(profileRes.json.presence_hidden, true);
    assert.equal(profileRes.json.is_online, null);
    assert.equal(profileRes.json.last_seen_at, null);
    assert.equal(profileRes.json.last_login_at, null);
  });
});
