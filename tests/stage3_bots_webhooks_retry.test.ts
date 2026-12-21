import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

let server: http.Server;
let baseUrl = '';
let db: any;
let resetStore: () => void;
let resetBotsForTests: () => void;
let nowIso: () => string;

async function req(
  method: string,
  urlPath: string,
  opts: { token?: string; body?: unknown } = {}
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function registerUser(username: string): Promise<{ token: string; userId: number }> {
  const password = 'StrongPassword123!';
  const r = await req('POST', '/auth/register', { body: { username, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  if (r.json?.token) return { token: r.json.token, userId: r.json.user?.id || r.json.id };
  const login = await req('POST', '/auth/login', { body: { username, password } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  return { token: login.json.token || login.json.access_token, userId: login.json.user?.id || r.json.id };
}

describe('Stage 3: Bots Catalog, Slash Commands, Sandboxing & Webhook Delivery Retry', () => {
  const origFetch = globalThis.fetch;

  before(async () => {
    process.env.KRUG_SKIP_AUTO_LISTEN = '1';
    delete process.env.SQL_HOST;
    delete process.env.SQL_USER;
    delete process.env.SQL_PASSWORD;
    delete process.env.SQL_DB_NAME;
    delete process.env.KRUG_REDIS_URL;

    const serverMod = await import('../server.ts');
    ({ db, resetStore, nowIso } = await import('../src/store.ts'));
    ({ resetBotsForTests } = await import('../src/bots.ts'));

    resetStore();
    resetBotsForTests();
    const app = serverMod.createApp();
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
    globalThis.fetch = origFetch;
    resetBotsForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('runs built-in slash commands (/help, /ping, /roll, /task) with chat ACL', async () => {
    const admin = await registerUser('bot_admin_user');
    const member = await registerUser('bot_member_user');
    const outsider = await registerUser('bot_outsider_user');
    // Promote admin
    db.users.get(admin.userId).role = 'admin';

    const chatRes = await req('POST', '/chats', {
      token: admin.token,
      body: { kind: 'group', title: 'Команда ботов', member_ids: [member.userId] },
    });
    assert.equal(chatRes.status, 200);
    const chatId = chatRes.json.id;

    // Outsider cannot read commands or execute
    const outCmds = await req('GET', `/bots/commands?chat_id=${chatId}`, { token: outsider.token });
    assert.equal(outCmds.status, 403);
    const outExec = await req('POST', '/bots/execute', {
      token: outsider.token,
      body: { chat_id: chatId, command: 'ping', args: '' },
    });
    assert.equal(outExec.status, 403);

    // Member sees built-in commands and executes them
    const cmds = await req('GET', `/bots/commands?chat_id=${chatId}`, { token: member.token });
    assert.equal(cmds.status, 200);
    assert.ok(cmds.json.commands.some((c: any) => c.name === 'help'));
    assert.ok(cmds.json.commands.some((c: any) => c.name === 'task'));

    const helpRes = await req('POST', '/bots/execute', {
      token: member.token,
      body: { chat_id: chatId, command: 'help' },
    });
    assert.equal(helpRes.status, 200);
    assert.equal(helpRes.json.ephemeral, true);
    assert.match(helpRes.json.reply, /\/task/);

    const pingRes = await req('POST', '/bots/execute', {
      token: member.token,
      body: { chat_id: chatId, command: 'ping' },
    });
    assert.equal(pingRes.status, 200);
    assert.match(pingRes.json.reply, /^pong/);

    const rollRes = await req('POST', '/bots/execute', {
      token: member.token,
      body: { chat_id: chatId, command: 'roll', args: '20' },
    });
    assert.equal(rollRes.status, 200);
    assert.equal(rollRes.json.ephemeral, false);
    const rolled = Number(rollRes.json.reply);
    assert.ok(rolled >= 1 && rolled <= 20);

    const taskRes = await req('POST', '/bots/execute', {
      token: member.token,
      body: { chat_id: chatId, command: 'task', args: 'Проверить релиз 3.0' },
    });
    assert.equal(taskRes.status, 200);
    assert.equal(taskRes.json.task.title, 'Проверить релиз 3.0');
  });

  it('enforces bot sandbox permissions, SSRF blocking, token auth, per-chat install, and rate limit', async () => {
    const admin = await registerUser('bot_sec_admin');
    const regular = await registerUser('bot_sec_user');
    db.users.get(admin.userId).role = 'admin';

    const chatRes = await req('POST', '/chats', {
      token: admin.token,
      body: { kind: 'group', title: 'Песочница', member_ids: [regular.userId] },
    });
    const chatId = chatRes.json.id;

    // Non-admin cannot create bots
    const denied = await req('POST', '/bots', {
      token: regular.token,
      body: { slug: 'evilbot', name: 'Evil' },
    });
    assert.equal(denied.status, 403);

    // SSRF webhook URL rejected
    const ssrf = await req('POST', '/bots', {
      token: admin.token,
      body: {
        slug: 'ssrfbot',
        name: 'SSRF',
        webhook_url: 'http://127.0.0.1:9999/hook',
      },
    });
    assert.equal(ssrf.status, 400);

    // Create sandboxed custom bot (rate limit 2/min)
    const createRes = await req('POST', '/bots', {
      token: admin.token,
      body: {
        slug: 'ci_bot',
        name: 'CI Bot',
        permissions: ['send_message'],
        rate_limit_per_min: 2,
        commands: [{ name: 'status', description: 'Статус CI', usage: '/status' }],
      },
    });
    assert.equal(createRes.status, 200);
    const botId = createRes.json.bot.id;
    const apiToken = createRes.json.api_token;
    assert.ok(apiToken.startsWith('krug_bot_'));
    assert.equal(createRes.json.bot.token_hash, undefined);
    assert.equal(createRes.json.bot.webhook_secret, undefined);

    // Incoming webhook rejected before installation in chat
    const beforeInst = await req('POST', '/bots/incoming/ci_bot', {
      token: apiToken,
      body: { chat_id: chatId, text: 'hello' },
    });
    assert.equal(beforeInst.status, 403);

    // Bad token rejected
    const badTok = await req('POST', '/bots/incoming/ci_bot', {
      token: 'krug_bot_invalid_token_value',
      body: { chat_id: chatId, text: 'hello' },
    });
    assert.equal(badTok.status, 401);

    // Non-owner regular member cannot install bot
    const memInstall = await req('POST', `/bots/${botId}/install`, {
      token: regular.token,
      body: { chat_id: chatId },
    });
    assert.equal(memInstall.status, 403);

    // Admin installs bot into chat
    const installRes = await req('POST', `/bots/${botId}/install`, {
      token: admin.token,
      body: { chat_id: chatId },
    });
    assert.equal(installRes.status, 200);
    assert.equal(installRes.json.installed, true);

    // Allowed up to 2/min, 3rd hits 429
    const ok1 = await req('POST', '/bots/incoming/ci_bot', {
      token: apiToken,
      body: { chat_id: chatId, text: 'Сборка #1 зелёная' },
    });
    assert.equal(ok1.status, 200);
    const ok2 = await req('POST', '/bots/incoming/ci_bot', {
      token: apiToken,
      body: { chat_id: chatId, text: 'Сборка #2 зелёная' },
    });
    assert.equal(ok2.status, 200);
    const limited = await req('POST', '/bots/incoming/ci_bot', {
      token: apiToken,
      body: { chat_id: chatId, text: 'Сборка #3 лишняя' },
    });
    assert.equal(limited.status, 429);

    // Token rotation invalidates old token
    const rot = await req('POST', `/bots/${botId}/rotate-token`, { token: admin.token });
    assert.equal(rot.status, 200);
    assert.notEqual(rot.json.api_token, apiToken);
    const oldUse = await req('POST', '/bots/incoming/ci_bot', {
      token: apiToken,
      body: { chat_id: chatId, text: 'old token' },
    });
    assert.equal(oldUse.status, 401);
  });

  it('lists webhook deliveries and performs manual retry with HMAC signature', async () => {
    const admin = await registerUser('wh_retry_admin');
    db.users.get(admin.userId).role = 'admin';

    const hookId = ++db.seq.webhook;
    db.webhooks.set(hookId, {
      id: hookId,
      url: 'https://example.com/krug-hook-test',
      event: 'new_message',
      channel: 'generic',
      secret: 'top-secret-hmac',
      is_active: 1,
      created_by: admin.userId,
      created_at: nowIso(),
    });
    const failedId = ++db.seq.webhookDelivery;
    db.webhookDeliveries.push({
      id: failedId,
      webhook_id: hookId,
      event: 'new_message',
      status_code: 503,
      ok: false,
      error: 'HTTP 503',
      payload_json: JSON.stringify({ event: 'new_message', data: { id: 42 } }),
      retried_from: null,
      created_at: nowIso(),
    });

    const listFailed = await req('GET', '/webhooks/deliveries?status=failed', { token: admin.token });
    assert.equal(listFailed.status, 200);
    const found = listFailed.json.deliveries.find((d: any) => d.id === failedId);
    assert.ok(found);
    assert.equal(found.can_retry, true);

    let capturedSig = '';
    let capturedRetryHdr = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('https://example.com/krug-hook-test')) {
        const hdrs = (init?.headers || {}) as Record<string, string>;
        capturedSig = hdrs['X-Krug-Signature'] || '';
        capturedRetryHdr = hdrs['X-Krug-Retry'] || '';
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const retryRes = await req('POST', `/webhooks/${hookId}/deliveries/${failedId}/retry`, {
        token: admin.token,
      });
      assert.equal(retryRes.status, 200);
      assert.equal(retryRes.json.delivery.ok, true);
      assert.equal(retryRes.json.delivery.retried_from, failedId);
      assert.equal(capturedRetryHdr, '1');
      assert.ok(capturedSig.length === 64);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Verify SW v26 caches new frontend bot modules
    const sw = fs.readFileSync(path.join(process.cwd(), 'frontend', 'sw.js'), 'utf8');
    assert.match(sw, /const CACHE_NAME = 'krug-shell-v(2[6-9]|[3-9]\d)'/);
    assert.ok(sw.includes("'/bots.js'"));
    assert.ok(sw.includes("'/modals/bot-modals.js'"));
  });
});
