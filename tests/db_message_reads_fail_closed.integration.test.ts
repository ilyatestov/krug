import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import http from 'node:http';
import type { PoolClient } from 'pg';
import { db } from '../src/store.ts';

let server: http.Server;
let baseUrl = '';
let pool: (typeof import('../src/db/index.ts'))['pool'];
let userId = 0;
let chatId = 0;
let messageId = 0;
let russianMessageId = 0;
let lockClient: PoolClient | null = null;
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

describe('PostgreSQL message history and search fail closed', { skip: !enabled }, () => {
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
    const username = `message_reads_${suffix}`;
    const password = 'StrongPassword123!';
    const registered = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const registration = await registered.json() as any;
    assert.equal(registered.status, 200, JSON.stringify(registration));
    userId = Number(registration.user?.id || registration.id);
    assert.ok(userId > 0);

    const login = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const loginResult = await login.json() as any;
    assert.equal(login.status, 200, JSON.stringify(loginResult));
    token = loginResult.token || loginResult.access_token;
    assert.ok(token);

    const chat = await pool.query(
      "INSERT INTO public.chats (kind, title, created_by) VALUES ('group', $1, $2) RETURNING id",
      [`message_reads_chat_${suffix}`, userId]
    );
    chatId = Number(chat.rows[0].id);
    await pool.query(
      "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'owner')",
      [chatId, userId]
    );
  });

  after(async () => {
    if (lockClient) {
      await lockClient.query('ROLLBACK').catch(() => {});
      lockClient.release();
      lockClient = null;
    }
    if (messageId > 0) await pool.query('DELETE FROM public.messages WHERE id = $1', [messageId]);
    if (russianMessageId > 0) await pool.query('DELETE FROM public.messages WHERE id = $1', [russianMessageId]);
    if (chatId > 0) await pool.query('DELETE FROM public.chats WHERE id = $1', [chatId]);
    if (userId > 0) await pool.query('DELETE FROM public.users WHERE id = $1', [userId]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
    delete process.env.KRUG_ENABLE_DB_TESTS;
    delete process.env.KRUG_SKIP_AUTO_LISTEN;
    if (previousStatementTimeout === undefined) delete process.env.KRUG_PG_STATEMENT_TIMEOUT_MS;
    else process.env.KRUG_PG_STATEMENT_TIMEOUT_MS = previousStatementTimeout;
  });

  it('serves history and both search endpoints from PostgreSQL on a cold message cache', async () => {
    const inserted = await pool.query(
      'INSERT INTO public.messages (chat_id, sender_id, body, msg_type) VALUES ($1, $2, $3, \'text\') RETURNING id',
      [chatId, userId, 'authoritative-needle cold-replica']
    );
    messageId = Number(inserted.rows[0].id);
    db.messages.delete(messageId);

    const [history, chatSearch, globalSearch] = await Promise.all([
      request(`/chats/${chatId}/messages?limit=20`, token),
      request(`/chats/${chatId}/messages/search?q=authoritative-needle`, token),
      request('/search?q=authoritative-needle', token),
    ]);

    assert.equal(history.status, 200, JSON.stringify(history.json));
    assert.ok(history.json.some((message: any) => message.id === messageId));
    assert.equal(chatSearch.status, 200, JSON.stringify(chatSearch.json));
    assert.ok(chatSearch.json.messages.some((message: any) => message.id === messageId));
    assert.equal(globalSearch.status, 200, JSON.stringify(globalSearch.json));
    assert.ok(globalSearch.json.messages.some((message: any) => message.id === messageId));

    const russianInserted = await pool.query(
      'INSERT INTO public.messages (chat_id, sender_id, body, msg_type) VALUES ($1, $2, $3, \'text\') RETURNING id',
      [chatId, userId, 'Во дворе стоят новые машины']
    );
    russianMessageId = Number(russianInserted.rows[0].id);
    const inflectionSearch = await request(`/chats/${chatId}/messages/search?q=${encodeURIComponent('машина')}`, token);
    assert.equal(inflectionSearch.status, 200, JSON.stringify(inflectionSearch.json));
    assert.ok(inflectionSearch.json.messages.some((message: any) => message.id === russianMessageId));
  });

  it('does not reintroduce a stale cached message after PostgreSQL marks it deleted', async () => {
    assert.ok(messageId > 0);
    const warm = await request(`/chats/${chatId}/messages?limit=20`, token);
    assert.equal(warm.status, 200);
    assert.ok(db.messages.has(messageId));

    await pool.query('UPDATE public.messages SET is_deleted = 1 WHERE id = $1', [messageId]);
    const [history, chatSearch, globalSearch] = await Promise.all([
      request(`/chats/${chatId}/messages?limit=20`, token),
      request(`/chats/${chatId}/messages/search?q=authoritative-needle`, token),
      request('/search?q=authoritative-needle', token),
    ]);

    assert.equal(history.status, 200, JSON.stringify(history.json));
    assert.equal(history.json.some((message: any) => message.id === messageId), false);
    assert.equal(chatSearch.status, 200, JSON.stringify(chatSearch.json));
    assert.equal(chatSearch.json.messages.some((message: any) => message.id === messageId), false);
    assert.equal(globalSearch.status, 200, JSON.stringify(globalSearch.json));
    assert.equal(globalSearch.json.messages.some((message: any) => message.id === messageId), false);
  });

  it('returns 503 instead of falling back to local message cache when PostgreSQL reads fail', async () => {
    lockClient = await pool.connect();
    await lockClient.query('BEGIN');
    await lockClient.query('LOCK TABLE public.messages IN ACCESS EXCLUSIVE MODE');

    const [history, chatSearch, globalSearch] = await Promise.all([
      request(`/chats/${chatId}/messages?limit=20`, token),
      request(`/chats/${chatId}/messages/search?q=authoritative-needle`, token),
      request('/search?q=authoritative-needle', token),
    ]);

    assert.equal(history.status, 503, JSON.stringify(history.json));
    assert.equal(chatSearch.status, 503, JSON.stringify(chatSearch.json));
    assert.equal(globalSearch.status, 503, JSON.stringify(globalSearch.json));
  });
});
