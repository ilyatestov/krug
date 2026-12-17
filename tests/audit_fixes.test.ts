import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { createApp } from '../server.ts';
import { exportStoreSnapshot, restoreStoreSnapshot } from '../src/backup.ts';
import { cacheClear, cacheGet } from '../src/cache.ts';
import { isSmtpConfigured } from '../src/mailer.ts';
import { getVapidPublicKey } from '../src/push.ts';
import { clearMemoryObjects } from '../src/storage.ts';
import { db, resetStore } from '../src/store.ts';
import { attachWebSocket } from '../src/ws.ts';

describe('Audit Regression Fixes', () => {
  let server: http.Server;
  let baseUrl = '';
  let wsBaseUrl = '';
  let tmpDir = '';

  const savedEnv: Record<string, string | undefined> = {
    KRUG_DATA_DIR: process.env.KRUG_DATA_DIR,
    KRUG_BACKUP_DIR: process.env.KRUG_BACKUP_DIR,
    KRUG_STORAGE_DIR: process.env.KRUG_STORAGE_DIR,
    KRUG_ADMIN_PASSWORD: process.env.KRUG_ADMIN_PASSWORD,
    KRUG_GITHUB_CLIENT_ID: process.env.KRUG_GITHUB_CLIENT_ID,
    KRUG_GITHUB_CLIENT_SECRET: process.env.KRUG_GITHUB_CLIENT_SECRET,
    KRUG_OIDC_CLIENT_ID: process.env.KRUG_OIDC_CLIENT_ID,
    KRUG_OIDC_CLIENT_SECRET: process.env.KRUG_OIDC_CLIENT_SECRET,
    KRUG_VAPID_PUBLIC_KEY: process.env.KRUG_VAPID_PUBLIC_KEY,
    KRUG_VAPID_PRIVATE_KEY: process.env.KRUG_VAPID_PRIVATE_KEY,
    KRUG_SMTP_HOST: process.env.KRUG_SMTP_HOST,
  };

  before(async () => {
    resetStore();
    cacheClear();
    clearMemoryObjects();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-audit-'));
    process.env.KRUG_DATA_DIR = tmpDir;
    process.env.KRUG_BACKUP_DIR = path.join(tmpDir, 'backups');
    process.env.KRUG_STORAGE_DIR = path.join(tmpDir, 'objects');
    process.env.KRUG_ADMIN_PASSWORD = 'audit-admin-password';

    const app = createApp();
    server = http.createServer(app);
    attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as net.AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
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

  async function req(
    route: string,
    options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ) {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body instanceof FormData) {
      body = options.body;
    } else if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${route}`, {
      method: options.method || 'GET',
      headers,
      body,
    });
    const text = await res.text();
    let data: Record<string, unknown> = {};
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      data = { raw: text };
    }
    return { status: res.status, data, text };
  }

  it('provides non-401 /auth/session check while preserving 401 on /auth/me', async () => {
    const unauthSession = await req('/auth/session');
    assert.equal(unauthSession.status, 200);
    assert.equal(unauthSession.data.authenticated, false);
    assert.equal(unauthSession.data.user, null);

    const unauthMe = await req('/auth/me');
    assert.equal(unauthMe.status, 401);

    await req('/auth/register', { method: 'POST', body: { username: 'audit_user_a', password: 'password123' } });
    const loginRes = await req('/auth/login', {
      method: 'POST',
      body: { username: 'audit_user_a', password: 'password123' },
    });
    assert.equal(loginRes.status, 200);
    const token = String(loginRes.data.token);

    const authSession = await req('/auth/session', { token });
    assert.equal(authSession.status, 200);
    assert.equal(authSession.data.authenticated, true);
    assert.equal((authSession.data.user as { username: string }).username, 'audit_user_a');
  });

  it('ignores short placeholder values in OAuth, VAPID, and SMTP configuration checks', async () => {
    process.env.KRUG_GITHUB_CLIENT_ID = '--';
    process.env.KRUG_GITHUB_CLIENT_SECRET = '--';
    process.env.KRUG_OIDC_CLIENT_ID = '--';
    process.env.KRUG_OIDC_CLIENT_SECRET = '--';
    process.env.KRUG_VAPID_PUBLIC_KEY = '--';
    process.env.KRUG_VAPID_PRIVATE_KEY = '--';
    process.env.KRUG_SMTP_HOST = '--';

    const providersRes = await req('/auth/oauth/providers');
    assert.equal(providersRes.status, 200);
    const providers = providersRes.data.providers as Array<{ id: string; enabled: boolean }>;
    const github = providers.find((p) => p.id === 'github');
    const oidc = providers.find((p) => p.id === 'oidc');
    assert.equal(github?.enabled, false);
    assert.equal(oidc?.enabled, false);

    const vapidKey = getVapidPublicKey();
    assert.notEqual(vapidKey, '--');
    assert.ok(vapidKey.length >= 40);

    assert.equal(isSmtpConfigured(), false);
  });

  it('unpins message and broadcasts chat_pinned(null) when pinned message is deleted or bulk-deleted', async () => {
    const loginRes = await req('/auth/login', {
      method: 'POST',
      body: { username: 'audit_user_a', password: 'password123' },
    });
    const token = String(loginRes.data.token);

    const chatRes = await req('/chats/', {
      method: 'POST',
      token,
      body: { kind: 'group', title: 'Pin Cleanup Audit' },
    });
    assert.equal(chatRes.status, 200);
    const chatId = Number(chatRes.data.id);

    const msg1 = await req(`/chats/${chatId}/messages`, {
      method: 'POST',
      token,
      body: { body: 'Pinned message one' },
    });
    const msg2 = await req(`/chats/${chatId}/messages`, {
      method: 'POST',
      token,
      body: { body: 'Pinned message two' },
    });
    const msg1Id = Number(msg1.data.id);
    const msg2Id = Number(msg2.data.id);

    const ws = new WebSocket(`${wsBaseUrl}/ws`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const wsEvents: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (raw) => {
      try {
        wsEvents.push(JSON.parse(raw.toString('utf-8')) as Record<string, unknown>);
      } catch {}
    });

    try {
      // Single delete unpins
      await req(`/chats/${chatId}/pin`, { method: 'POST', token, body: { message_id: msg1Id } });
      await req(`/chats/${chatId}/messages/${msg1Id}`, { method: 'DELETE', token });

      const afterSingle = await req(`/chats/${chatId}`, { token });
      assert.equal(afterSingle.data.pinned_message_id, null);
      assert.equal(afterSingle.data.pinned_message, null);

      // Bulk delete unpins
      await req(`/chats/${chatId}/pin`, { method: 'POST', token, body: { message_id: msg2Id } });
      await req(`/chats/${chatId}/messages/bulk-delete`, {
        method: 'POST',
        token,
        body: { message_ids: [msg2Id] },
      });

      const afterBulk = await req(`/chats/${chatId}`, { token });
      assert.equal(afterBulk.data.pinned_message_id, null);
      assert.equal(afterBulk.data.pinned_message, null);

      await new Promise((r) => setTimeout(r, 80));
      const unpinBroadcasts = wsEvents.filter(
        (ev) => ev.event === 'chat_pinned' && ev.chat_id === chatId && ev.pinned_message_id === null
      );
      assert.ok(unpinBroadcasts.length >= 2);
    } finally {
      ws.close();
    }
  });

  it('invalidates chat cache on reactions, validates file query params, and restores webhook channel & groups', async () => {
    const loginRes = await req('/auth/login', {
      method: 'POST',
      body: { username: 'audit_user_a', password: 'password123' },
    });
    const token = String(loginRes.data.token);
    await req('/auth/claim-admin', {
      method: 'POST',
      token,
      body: { passcode: 'audit-admin-password' },
    });

    const chatRes = await req('/chats/', {
      method: 'POST',
      token,
      body: { kind: 'group', title: 'Cache & File Audit' },
    });
    const chatId = Number(chatRes.data.id);
    const msgRes = await req(`/chats/${chatId}/messages`, {
      method: 'POST',
      token,
      body: { body: 'Reaction target' },
    });
    const msgId = Number(msgRes.data.id);

    // Populate search cache, then toggle reaction and verify cache was invalidated
    await req(`/chats/${chatId}/messages/search?q=target`, { token });
    await req(`/chats/${chatId}/messages/${msgId}/reactions`, {
      method: 'POST',
      token,
      body: { emoji: '👍' },
    });
    assert.equal(cacheGet(`chat:${chatId}:info`), null);

    // Invalid file query params return 400; empty chat_id resolves cleanly to null
    const badChatForm = new FormData();
    badChatForm.append('upload', new Blob(['hello'], { type: 'text/plain' }), 'sample.txt');
    const badChatUpload = await req('/files/upload?chat_id=not-a-number', {
      method: 'POST',
      token,
      body: badChatForm,
    });
    assert.equal(badChatUpload.status, 400);

    const badTtlForm = new FormData();
    badTtlForm.append('upload', new Blob(['hello'], { type: 'text/plain' }), 'sample2.txt');
    const badTtlUpload = await req('/files/upload?ttl_seconds=NaN', {
      method: 'POST',
      token,
      body: badTtlForm,
    });
    assert.equal(badTtlUpload.status, 400);

    const emptyChatForm = new FormData();
    emptyChatForm.append('upload', new Blob(['hello world'], { type: 'text/plain' }), 'empty_chat.txt');
    const emptyChatUpload = await req('/files/upload?chat_id=', {
      method: 'POST',
      token,
      body: emptyChatForm,
    });
    assert.equal(emptyChatUpload.status, 200);
    assert.equal(emptyChatUpload.data.chat_id, null);

    // Webhook channel & user groups round-trip cleanly through snapshots
    const hookRes = await req('/webhooks', {
      method: 'POST',
      token,
      body: { url: 'https://example.com/hook', event: 'new_message', channel: 'slack' },
    });
    assert.equal(hookRes.status, 200);

    const grpRes = await req('/groups', {
      method: 'POST',
      token,
      body: { name: 'AuditGroup', description: 'Regression check' },
    });
    assert.equal(grpRes.status, 200);
    const groupId = Number(grpRes.data.id);
    const meRes = await req('/auth/me', { token });
    const addMemberRes = await req(`/groups/${groupId}/members`, {
      method: 'POST',
      token,
      body: { target_user_id: meRes.data.id },
    });
    assert.equal(addMemberRes.status, 200);

    const snap = exportStoreSnapshot();
    resetStore();
    restoreStoreSnapshot(snap);

    const hooksAfter = await req('/webhooks', { token });
    const hookList = hooksAfter.data.webhooks as Array<{ id: number; channel: string }>;
    assert.equal(hookList.find((h) => h.id === Number(hookRes.data.id))?.channel, 'slack');
    assert.equal(db.userGroups.get(groupId)?.name, 'AuditGroup');
    assert.ok(db.groupMembers.some((m) => m.group_id === groupId && m.user_id === Number(meRes.data.id)));
  });

  it('ships OpenAPI docs in Dockerfile and serves /openapi.yaml and /api/docs', async () => {
    const dockerfile = fs.readFileSync(path.join(process.cwd(), 'Dockerfile'), 'utf-8');
    assert.ok(dockerfile.includes('COPY docs ./docs'));

    const yamlRes = await req('/openapi.yaml');
    assert.equal(yamlRes.status, 200);
    assert.ok(yamlRes.text.includes('/auth/session:'));

    const docsRes = await req('/api/docs');
    assert.equal(docsRes.status, 200);
    assert.ok(docsRes.text.toLowerCase().includes('openapi'));
  });
});
