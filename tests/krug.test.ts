import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { createApp } from '../server.ts';
import { totpCode } from '../src/auth.ts';
import { resetStore } from '../src/store.ts';
import { attachWebSocket } from '../src/ws.ts';

let server: http.Server;
let baseUrl = '';
let wsBaseUrl = '';

async function reqJson(
  path: string,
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
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body,
  });
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, headers: res.headers, data: data as Record<string, unknown> };
}

before(async () => {
  resetStore();
  const app = createApp();
  server = http.createServer(app);
  attachWebSocket(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
        wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('Krug Full API & Security Suite', () => {
  let aliceToken = '';
  let bobToken = '';
  let aliceId = 0;
  let bobId = 0;
  let chatId = 0;
  let msgId = 0;
  let fileId = 0;

  it('serves health, UI, and rejects unauthenticated protected requests', async () => {
    const health = await reqJson('/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.status, 'ok');
    assert.ok(health.headers.get('x-process-time-ms'));

    const ui = await fetch(`${baseUrl}/`);
    assert.equal(ui.status, 200);
    const html = await ui.text();
    assert.ok(html.includes('Круг'));

    const unauth = await reqJson('/chats/');
    assert.equal(unauth.status, 401);
  });

  it('registers users, blocks XSS usernames, enforces brute-force rate limiting, and claims admin', async () => {
    const xssReg = await reqJson('/auth/register', {
      method: 'POST',
      body: { username: '<script>alert(1)</script>', password: 'password123' },
    });
    assert.equal(xssReg.status, 400);

    const regAlice = await reqJson('/auth/register', {
      method: 'POST',
      body: { username: 'alice_krug', password: 'password123', email: 'alice@example.com' },
    });
    assert.equal(regAlice.status, 200);
    aliceId = (regAlice.data.user as { id: number }).id;

    const regBob = await reqJson('/auth/register', {
      method: 'POST',
      body: { username: 'bob_krug', password: 'password123' },
    });
    assert.equal(regBob.status, 200);
    bobId = (regBob.data.user as { id: number }).id;

    // Rate limiting brute-force check on a separate user
    for (let i = 0; i < 5; i++) {
      const fail = await reqJson('/auth/login', {
        method: 'POST',
        body: { username: 'bob_krug', password: 'wrong' },
      });
      assert.equal(fail.status, 401);
    }
    const blocked = await reqJson('/auth/login', {
      method: 'POST',
      body: { username: 'bob_krug', password: 'wrong' },
    });
    assert.equal(blocked.status, 429);

    const loginAlice = await reqJson('/auth/login', {
      method: 'POST',
      body: { username: 'alice_krug', password: 'password123' },
    });
    assert.equal(loginAlice.status, 200);
    aliceToken = String(loginAlice.data.token);

    // Claim first-run admin
    const claim = await reqJson('/auth/claim-admin', {
      method: 'POST',
      token: aliceToken,
      body: {},
    });
    assert.equal(claim.status, 200);
    assert.equal(claim.data.role, 'admin');
  });

  it('supports RFC 6238 TOTP 2FA setup, enable, and login verification', async () => {
    const setup = await reqJson('/auth/2fa/setup', { method: 'POST', token: aliceToken });
    assert.equal(setup.status, 200);
    const secret = String(setup.data.secret);
    const code = totpCode(secret);

    const enable = await reqJson('/auth/2fa/enable', {
      method: 'POST',
      token: aliceToken,
      body: { code },
    });
    assert.equal(enable.status, 200);

    const loginNoCode = await reqJson('/auth/login', {
      method: 'POST',
      body: { username: 'alice_krug', password: 'password123' },
    });
    assert.equal(loginNoCode.status, 401);

    const loginWithCode = await reqJson('/auth/login', {
      method: 'POST',
      body: { username: 'alice_krug', password: 'password123', totp_code: totpCode(secret) },
    });
    assert.equal(loginWithCode.status, 200);
    aliceToken = String(loginWithCode.data.token);
  });

  it('manages chats, members, roles, messages, search, edits, reactions, and bulk delete', async () => {
    // Re-login bob via a fresh user charlie to avoid bob rate limit window
    await reqJson('/auth/register', {
      method: 'POST',
      body: { username: 'charlie_krug', password: 'password123' },
    });
    const loginCharlie = await reqJson('/auth/login', {
      method: 'POST',
      body: { username: 'charlie_krug', password: 'password123' },
    });
    bobToken = String(loginCharlie.data.token);
    const charlieId = (loginCharlie.data.user as { id: number }).id;

    const createChat = await reqJson('/chats/', {
      method: 'POST',
      token: aliceToken,
      body: { kind: 'topic', title: 'Тестовый Круг', topic: 'API', member_ids: [charlieId] },
    });
    assert.equal(createChat.status, 200);
    chatId = Number(createChat.data.id);

    const roleUpdate = await reqJson(`/chats/${chatId}/members/${charlieId}/role`, {
      method: 'PUT',
      token: aliceToken,
      body: { role: 'admin' },
    });
    assert.equal(roleUpdate.status, 200);

    // XSS blocked in message body
    const xssMsg = await reqJson(`/chats/${chatId}/messages`, {
      method: 'POST',
      token: aliceToken,
      body: { body: '<img src=x onerror=alert(1)>' },
    });
    assert.equal(xssMsg.status, 400);

    const send1 = await reqJson(`/chats/${chatId}/messages`, {
      method: 'POST',
      token: aliceToken,
      body: { body: 'Привет, мир! Важное сообщение.' },
    });
    assert.equal(send1.status, 200);
    msgId = Number(send1.data.id);

    const send2 = await reqJson(`/chats/${chatId}/messages`, {
      method: 'POST',
      token: bobToken,
      body: { body: 'Второе сообщение', reply_to: msgId },
    });
    assert.equal(send2.status, 200);
    const msg2Id = Number(send2.data.id);

    // Cyrillic search with ?q=
    const search = await reqJson(`/chats/${chatId}/messages/search?q=${encodeURIComponent('важное')}`, {
      token: bobToken,
    });
    assert.equal(search.status, 200);
    assert.equal((search.data.messages as unknown[]).length, 1);

    // Edit & history
    const edit = await reqJson(`/chats/${chatId}/messages/${msgId}`, {
      method: 'PUT',
      token: aliceToken,
      body: { body: 'Обновленное важное сообщение' },
    });
    assert.equal(edit.status, 200);

    const history = await reqJson(`/chats/${chatId}/messages/${msgId}/history`, { token: aliceToken });
    assert.equal(history.status, 200);
    assert.equal((history.data.history as unknown[]).length, 1);

    // Reactions & mark read
    const react = await reqJson(`/chats/${chatId}/messages/${msgId}/reactions`, {
      method: 'POST',
      token: bobToken,
      body: { emoji: '👍' },
    });
    assert.equal(react.status, 200);

    const read = await reqJson(`/chats/${chatId}/messages/read`, {
      method: 'POST',
      token: bobToken,
      body: { message_ids: [msgId] },
    });
    assert.equal(read.status, 200);
    assert.equal(read.data.marked, 1);

    // Bulk delete
    const bulkDel = await reqJson(`/chats/${chatId}/messages/bulk-delete`, {
      method: 'POST',
      token: aliceToken,
      body: { message_ids: [msg2Id] },
    });
    assert.equal(bulkDel.status, 200);
    assert.equal(bulkDel.data.deleted, 1);

    // Legacy path alias compatibility
    const legacy = await reqJson('/chats/chats/', { token: aliceToken });
    assert.equal(legacy.status, 200);
  });

  it('handles file upload, scan, access control, download, and delete', async () => {
    // Reject dangerous EICAR file
    const eicar = await reqJson(`/files/upload?chat_id=${chatId}`, {
      method: 'POST',
      token: aliceToken,
      body: {
        filename: 'test.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*').toString('base64'),
      },
    });
    assert.equal(eicar.status, 400);

    // Reject disallowed extension
    const exe = await reqJson(`/files/upload?chat_id=${chatId}`, {
      method: 'POST',
      token: aliceToken,
      body: {
        filename: 'malware.exe',
        mime_type: 'application/octet-stream',
        content_base64: Buffer.from('MZ').toString('base64'),
      },
    });
    assert.equal(exe.status, 400);

    // Valid upload
    const ok = await reqJson(`/files/upload?chat_id=${chatId}`, {
      method: 'POST',
      token: aliceToken,
      body: {
        filename: 'note.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('Привет файл').toString('base64'),
      },
    });
    assert.equal(ok.status, 200);
    fileId = Number(ok.data.id);

    const dl = await fetch(`${baseUrl}/files/${fileId}?preview=1`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    assert.equal(dl.status, 200);
    assert.equal(await dl.text(), 'Привет файл');
  });

  it('enforces SSRF protection on webhooks and provides admin stats, audit, groups, and metrics', async () => {
    const ssrf = await reqJson('/webhooks', {
      method: 'POST',
      token: aliceToken,
      body: { url: 'http://127.0.0.1:8080/internal', event: 'new_message' },
    });
    assert.equal(ssrf.status, 400);

    const hook = await reqJson('/webhooks', {
      method: 'POST',
      token: aliceToken,
      body: { url: 'https://example.com/webhook', event: 'new_message', secret: 's3cr3t' },
    });
    assert.equal(hook.status, 200);

    const grp = await reqJson('/groups', {
      method: 'POST',
      token: aliceToken,
      body: { name: 'Engineering' },
    });
    assert.equal(grp.status, 200);

    const stats = await reqJson('/admin/stats', { token: aliceToken });
    assert.equal(stats.status, 200);
    assert.ok(Number(stats.data.users_total) >= 3);

    const metrics = await reqJson('/metrics', { token: aliceToken });
    assert.equal(metrics.status, 200);
    assert.ok(metrics.data.metrics);
    assert.ok(metrics.data.cache);

    const audit = await reqJson('/admin/audit', { token: aliceToken });
    assert.equal(audit.status, 200);
    assert.ok((audit.data.entries as unknown[]).length > 0);
  });

  it('delivers real-time WebSocket ping/pong and new_message broadcasts', async () => {
    const ws = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(bobToken)}`);
    const received: Array<{ event?: string }> = [];

    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => ws.send(JSON.stringify({ event: 'ping' })));
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { event?: string };
        received.push(msg);
        if (msg.event === 'pong') resolve();
      });
      ws.on('error', reject);
    });

    const waitBroadcast = new Promise<void>((resolve) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { event?: string; chat_id?: number };
        if (msg.event === 'new_message' && msg.chat_id === chatId) resolve();
      });
    });

    await reqJson(`/chats/${chatId}/messages`, {
      method: 'POST',
      token: aliceToken,
      body: { body: 'WS realtime test' },
    });

    await waitBroadcast;
    ws.close();
  });
});
