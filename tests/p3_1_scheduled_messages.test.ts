import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { exportStoreSnapshot, restoreStoreSnapshot } from '../src/backup.ts';
import {
  isTransientSchedulerDbStartupError,
  isUnixSocketPending,
  processDueScheduledMessages,
} from '../src/scheduledMessages.ts';
import { db, resetStore } from '../src/store.ts';

let server: http.Server;
let baseUrl = '';

async function req(
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {}
) {
  const headers: Record<string, string> = {};
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function registerAndLogin(username: string) {
  await req('/auth/register', {
    method: 'POST',
    body: { username, password: 'Password123!' },
  });
  const login = await req('/auth/login', {
    method: 'POST',
    body: { username, password: 'Password123!' },
  });
  assert.equal(login.status, 200);
  return {
    token: login.data.token as string,
    userId: (login.data.user?.id ?? login.data.user_id) as number,
  };
}

describe('P3-1: Scheduled Messages', () => {
  before(async () => {
    resetStore();
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('validates future send_at, creates, lists, edits, enforces author ACL, and cancels', async () => {
    const alice = await registerAndLogin('sched_alice');
    const bob = await registerAndLogin('sched_bob');
    const aliceToken = alice.token;
    const bobToken = bob.token;

    const chatRes = await req('/chats', {
      method: 'POST',
      token: aliceToken,
      body: { title: 'Schedule Room', kind: 'group' },
    });
    assert.equal(chatRes.status, 200);
    const chatId = chatRes.data.id as number;
    const addRes = await req(`/chats/${chatId}/members`, {
      method: 'POST',
      token: aliceToken,
      body: { user_id: bob.userId },
    });
    assert.equal(addRes.status, 200);

    const past = await req(`/chats/${chatId}/scheduled`, {
      method: 'POST',
      token: aliceToken,
      body: { body: 'Past msg', send_at: new Date(Date.now() - 60_000).toISOString() },
    });
    assert.equal(past.status, 400);

    const futureIso = new Date(Date.now() + 30 * 60_000).toISOString();
    const created = await req(`/chats/${chatId}/scheduled`, {
      method: 'POST',
      token: aliceToken,
      body: { body: 'Напоминание на потом', send_at: futureIso },
    });
    assert.equal(created.status, 201);
    const schedId = created.data.id as number;

    const aliceList = await req(`/chats/${chatId}/scheduled`, { token: aliceToken });
    assert.equal(aliceList.status, 200);
    assert.equal(aliceList.data.scheduled.length, 1);

    const bobList = await req(`/chats/${chatId}/scheduled`, { token: bobToken });
    assert.equal(bobList.status, 200);
    assert.equal(bobList.data.scheduled.length, 0);

    const bobDelete = await req(`/chats/${chatId}/scheduled/${schedId}`, {
      method: 'DELETE',
      token: bobToken,
    });
    assert.equal(bobDelete.status, 404);

    const edited = await req(`/chats/${chatId}/scheduled/${schedId}`, {
      method: 'PUT',
      token: aliceToken,
      body: { body: 'Обновлённое напоминание' },
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.data.body, 'Обновлённое напоминание');

    const cancelled = await req(`/chats/${chatId}/scheduled/${schedId}`, {
      method: 'DELETE',
      token: aliceToken,
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.data.deleted, true);
  });

  it('persists scheduled messages across snapshot backup/restore, dispatches due items, and supports send-now', async () => {
    const alice = await registerAndLogin('sched_disp');
    const aliceToken = alice.token;
    const chatRes = await req('/chats', {
      method: 'POST',
      token: aliceToken,
      body: { title: 'Dispatch Room', kind: 'group' },
    });
    const chatId = chatRes.data.id as number;

    const sendAt1 = new Date(Date.now() + 20_000).toISOString();
    const s1 = await req(`/chats/${chatId}/scheduled`, {
      method: 'POST',
      token: aliceToken,
      body: { body: 'По расписанию', send_at: sendAt1 },
    });
    assert.equal(s1.status, 201);

    const s2 = await req(`/chats/${chatId}/scheduled`, {
      method: 'POST',
      token: aliceToken,
      body: { body: 'Мгновенная отправка', send_at: new Date(Date.now() + 600_000).toISOString() },
    });
    assert.equal(s2.status, 201);

    const snap = exportStoreSnapshot();
    assert.ok(Array.isArray(snap.scheduledMessages) && snap.scheduledMessages.length === 2);
    restoreStoreSnapshot(snap);
    assert.equal(db.scheduledMessages.size, 2);

    const dispatched = await processDueScheduledMessages(Date.parse(sendAt1) + 1_000);
    assert.equal(dispatched, 1);

    const sentNow = await req(`/chats/${chatId}/scheduled/${s2.data.id}/send-now`, {
      method: 'POST',
      token: aliceToken,
    });
    assert.equal(sentNow.status, 200);
    assert.equal(sentNow.data.body, 'Мгновенная отправка');

    const msgs = await req(`/chats/${chatId}/messages`, { token: aliceToken });
    const bodies = (msgs.data as Array<{ body: string }>).map((m) => m.body);
    assert.ok(bodies.includes('По расписанию'));
    assert.ok(bodies.includes('Мгновенная отправка'));

    const remaining = await req(`/chats/${chatId}/scheduled`, { token: aliceToken });
    assert.equal(remaining.data.scheduled.length, 0);
  });

  it('skips missing Cloud SQL Unix socket and classifies nested ENOENT startup errors as transient', () => {
    assert.equal(isUnixSocketPending('/nonexistent-cloudsql-socket-dir-for-test'), true);
    assert.equal(isUnixSocketPending('127.0.0.1'), false);
    assert.equal(isUnixSocketPending(undefined), false);

    const socketErr = Object.assign(new Error('connect ENOENT /app/cloudsql/.../.s.PGSQL.5432'), { code: 'ENOENT' });
    const wrapped = new Error('Не удалось выполнить операцию с отложенными сообщениями в PostgreSQL', {
      cause: socketErr,
    });
    assert.equal(isTransientSchedulerDbStartupError(wrapped), true);
    assert.equal(isTransientSchedulerDbStartupError(new Error('syntax error')), false);
  });
});
