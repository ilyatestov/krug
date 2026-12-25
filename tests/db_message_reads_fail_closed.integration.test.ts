import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import http from 'node:http';
import type { PoolClient } from 'pg';
import { db } from '../src/store.ts';
import { fetchChatAndMembersFromDb } from '../src/db/repository.ts';

let server: http.Server;
let baseUrl = '';
let pool: (typeof import('../src/db/index.ts'))['pool'];
let userId = 0;
let recipientId = 0;
let chatId = 0;
let messageId = 0;
let russianMessageId = 0;
const postedMessageIds: number[] = [];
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

async function postMessage(path: string, token: string, body: string): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ body, msg_type: 'text' }),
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
    if (postedMessageIds.length > 0) await pool.query('DELETE FROM public.messages WHERE id = ANY($1::int[])', [postedMessageIds]);
    if (chatId > 0) await pool.query('DELETE FROM public.chats WHERE id = $1', [chatId]);
    if (recipientId > 0) await pool.query('DELETE FROM public.users WHERE id = $1', [recipientId]);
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

  it('rejects a post when the replica has stale membership after PostgreSQL revocation', async () => {
    const warm = await request(`/chats/${chatId}/messages?limit=20`, token);
    assert.equal(warm.status, 200, JSON.stringify(warm.json));
    assert.ok(db.chatMembers.some((member) => member.chat_id === chatId && member.user_id === userId),
      'the local replica must hold the original membership before revocation');

    await pool.query('DELETE FROM public.chat_members WHERE chat_id = $1 AND user_id = $2', [chatId, userId]);
    assert.ok(db.chatMembers.some((member) => member.chat_id === chatId && member.user_id === userId),
      'the local membership cache intentionally remains stale');

    const deniedBody = `stale-revoked-post-${randomUUID()}`;
    try {
      const denied = await postMessage(`/chats/${chatId}/messages`, token, deniedBody);
      assert.equal(denied.status, 403, JSON.stringify(denied.json));
      const persistedDenied = await pool.query(
        'SELECT id FROM public.messages WHERE chat_id = $1 AND body = $2',
        [chatId, deniedBody]
      );
      assert.equal(persistedDenied.rowCount, 0, 'a revoked member must not persist a message');
    } finally {
      await pool.query(
        "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT (chat_id, user_id) DO UPDATE SET role = EXCLUDED.role",
        [chatId, userId]
      );
    }

    const allowedBody = `active-member-post-${randomUUID()}`;
    const allowed = await postMessage(`/chats/${chatId}/messages`, token, allowedBody);
    assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
    const allowedId = Number(allowed.json.id);
    assert.ok(allowedId > 0);
    postedMessageIds.push(allowedId);
    const persistedAllowed = await pool.query(
      'SELECT id FROM public.messages WHERE id = $1 AND body = $2',
      [allowedId, allowedBody]
    );
    assert.equal(persistedAllowed.rowCount, 1, 'a currently authorized member can post');
  });

  it('does not notify a recipient whose membership was revoked on another replica', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const username = `notif_revoked_${suffix}`;
    const password = 'StrongPassword123!';
    const registered = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const registration = await registered.json() as any;
    assert.equal(registered.status, 200, JSON.stringify(registration));
    recipientId = Number(registration.user?.id || registration.id);
    assert.ok(recipientId > 0);

    await pool.query(
      "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'member')",
      [chatId, recipientId]
    );
    await fetchChatAndMembersFromDb(chatId);
    assert.ok(db.chatMembers.some((member) => member.chat_id === chatId && member.user_id === recipientId),
      'the local replica must cache the recipient before membership is revoked');

    await pool.query('DELETE FROM public.chat_members WHERE chat_id = $1 AND user_id = $2', [chatId, recipientId]);
    assert.ok(db.chatMembers.some((member) => member.chat_id === chatId && member.user_id === recipientId),
      'the local replica intentionally retains stale recipient membership');

    const staleBody = `@${username} this recipient has been revoked ${randomUUID()}`;
    const stalePost = await postMessage(`/chats/${chatId}/messages`, token, staleBody);
    assert.equal(stalePost.status, 200, JSON.stringify(stalePost.json));
    const staleMessageId = Number(stalePost.json.id);
    assert.ok(staleMessageId > 0);
    postedMessageIds.push(staleMessageId);

    const staleNotifications = await pool.query(
      'SELECT id FROM public.notifications WHERE user_id = $1 AND message_id = $2',
      [recipientId, staleMessageId]
    );
    assert.equal(staleNotifications.rowCount, 0,
      'a revoked member must not receive a persisted notification from a stale local cache');

    await pool.query(
      "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'member')",
      [chatId, recipientId]
    );
    await fetchChatAndMembersFromDb(chatId);

    const activeBody = `@${username} membership restored ${randomUUID()}`;
    const activePost = await postMessage(`/chats/${chatId}/messages`, token, activeBody);
    assert.equal(activePost.status, 200, JSON.stringify(activePost.json));
    const activeMessageId = Number(activePost.json.id);
    assert.ok(activeMessageId > 0);
    postedMessageIds.push(activeMessageId);

    const activeNotifications = await pool.query(
      'SELECT id FROM public.notifications WHERE user_id = $1 AND message_id = $2',
      [recipientId, activeMessageId]
    );
    assert.equal(activeNotifications.rowCount, 1,
      'a current member mentioned in the message must still receive a notification');
  });

  it('rejects adding a member when PostgreSQL has revoked the actor admin role but the local cache is stale', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const username = `add_member_acl_${suffix}`;
    const password = 'StrongPassword123!';
    const registered = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const registration = await registered.json() as any;
    assert.equal(registered.status, 200, JSON.stringify(registration));
    const addedTargetId = Number(registration.user?.id || registration.id);
    assert.ok(addedTargetId > 0);

    const cachedActor = db.chatMembers.find((member) => member.chat_id === chatId && member.user_id === userId);
    assert.equal(cachedActor?.role, 'owner');
    await pool.query(
      "UPDATE public.chat_members SET role = 'member' WHERE chat_id = $1 AND user_id = $2",
      [chatId, userId]
    );

    try {
      const unauthorizedProbe = await fetch(`${baseUrl}/chats/${chatId}/members`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: 2147483647, role: 'member' }),
      });
      assert.equal(unauthorizedProbe.status, 403, await unauthorizedProbe.text(),
        'an unauthorized actor must not learn whether an arbitrary target user exists');

      const denied = await fetch(`${baseUrl}/chats/${chatId}/members`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: addedTargetId, role: 'member' }),
      });
      const deniedBody = await denied.text();
      assert.equal(denied.status, 403, deniedBody);

      const membership = await pool.query(
        'SELECT 1 FROM public.chat_members WHERE chat_id = $1 AND user_id = $2',
        [chatId, addedTargetId]
      );
      assert.equal(membership.rowCount, 0, 'a stale local owner role must not add a member');

      await pool.query(
        "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'member')",
        [chatId, addedTargetId]
      );
      const duplicateDenied = await fetch(`${baseUrl}/chats/${chatId}/members`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: addedTargetId, role: 'member' }),
      });
      assert.equal(duplicateDenied.status, 403, await duplicateDenied.text(),
        'an already-present target must not bypass the live actor ACL');

      const notifications = await pool.query(
        "SELECT 1 FROM public.notifications WHERE user_id = $1 AND chat_id = $2 AND type = 'member_added'",
        [addedTargetId, chatId]
      );
      assert.equal(notifications.rowCount, 0, 'a denied member addition must not create a notification');
    } finally {
      await pool.query(
        "UPDATE public.chat_members SET role = 'owner' WHERE chat_id = $1 AND user_id = $2",
        [chatId, userId]
      );
      await pool.query('DELETE FROM public.users WHERE id = $1', [addedTargetId]);
    }
  });

  it('does not remove an owner when the replica has a stale non-owner role', async () => {
    assert.ok(recipientId > 0);
    await pool.query(
      "UPDATE public.chat_members SET role = 'owner' WHERE chat_id = $1 AND user_id = $2",
      [chatId, recipientId]
    );

    const denied = await fetch(`${baseUrl}/chats/${chatId}/members/${recipientId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    const deniedBody = await denied.text();
    assert.equal(denied.status, 400, deniedBody);
    const protectedOwner = await pool.query(
      'SELECT role FROM public.chat_members WHERE chat_id = $1 AND user_id = $2',
      [chatId, recipientId]
    );
    assert.equal(protectedOwner.rows[0]?.role, 'owner',
      'the authoritative owner membership must not be deleted based on a stale local role');

    await pool.query(
      "UPDATE public.chat_members SET role = 'member' WHERE chat_id = $1 AND user_id = $2",
      [chatId, recipientId]
    );
    const removed = await fetch(`${baseUrl}/chats/${chatId}/members/${recipientId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(removed.status, 200, await removed.text());
    const absent = await pool.query(
      'SELECT 1 FROM public.chat_members WHERE chat_id = $1 AND user_id = $2',
      [chatId, recipientId]
    );
    assert.equal(absent.rowCount, 0, 'a current non-owner member can still be removed');
  });

  it('returns 503 when the authoritative post-access check cannot read current membership', async () => {
    const body = `post-access-db-failure-${randomUUID()}`;
    lockClient = await pool.connect();
    await lockClient.query('BEGIN');
    await lockClient.query('LOCK TABLE public.chat_members IN ACCESS EXCLUSIVE MODE');

    try {
      const denied = await postMessage(`/chats/${chatId}/messages`, token, body);
      assert.equal(denied.status, 503, JSON.stringify(denied.json));
    } finally {
      await lockClient.query('ROLLBACK').catch(() => {});
      lockClient.release();
      lockClient = null;
    }

    const persisted = await pool.query(
      'SELECT id FROM public.messages WHERE chat_id = $1 AND body = $2',
      [chatId, body]
    );
    assert.equal(persisted.rowCount, 0, 'a failed access check must not persist a message');
  });

  it('returns 503 instead of falling back to local message cache when PostgreSQL reads fail', async () => {
    lockClient = await pool.connect();
    await lockClient.query('BEGIN');
    await lockClient.query('LOCK TABLE public.messages IN ACCESS EXCLUSIVE MODE');

    try {
      const [history, chatSearch, globalSearch] = await Promise.all([
        request(`/chats/${chatId}/messages?limit=20`, token),
        request(`/chats/${chatId}/messages/search?q=authoritative-needle`, token),
        request('/search?q=authoritative-needle', token),
      ]);

      assert.equal(history.status, 503, JSON.stringify(history.json));
      assert.equal(chatSearch.status, 503, JSON.stringify(chatSearch.json));
      assert.equal(globalSearch.status, 503, JSON.stringify(globalSearch.json));
    } finally {
      await lockClient.query('ROLLBACK').catch(() => {});
      lockClient.release();
      lockClient = null;
    }
  });
  it('rejects role changes when PostgreSQL has revoked the actor admin role but the local cache is stale', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
    const targetUsername = `role_target_${suffix}`;
    const password = 'StrongPassword123!';
    const registered = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: targetUsername, password }),
    });
    const registration = await registered.json() as any;
    assert.equal(registered.status, 200, JSON.stringify(registration));
    const targetId = Number(registration.user?.id || registration.id);
    assert.ok(targetId > 0);
    recipientId = targetId;
    await pool.query(
      "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'member')",
      [chatId, targetId]
    );
    try {
      await fetchChatAndMembersFromDb(chatId);
      assert.equal(db.chatMembers.find((member) => member.chat_id === chatId && member.user_id === userId)?.role, 'owner');
      await pool.query(
        "UPDATE public.chat_members SET role = 'member' WHERE chat_id = $1 AND user_id = $2",
        [chatId, userId]
      );
      const denied = await fetch(`${baseUrl}/chats/${chatId}/members/${targetId}/role?role=admin`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}` },
      });
      const deniedBody = await denied.json() as any;
      assert.equal(denied.status, 403, JSON.stringify(deniedBody));
      const persistedDenied = await pool.query(
        'SELECT role FROM public.chat_members WHERE chat_id = $1 AND user_id = $2',
        [chatId, targetId]
      );
      assert.equal(persistedDenied.rows[0]?.role, 'member');
    } finally {
      await pool.query(
        "DELETE FROM public.chat_members WHERE chat_id = $1 AND user_id = $2",
        [chatId, targetId]
      );
      await pool.query(
        "UPDATE public.chat_members SET role = 'owner' WHERE chat_id = $1 AND user_id = $2",
        [chatId, userId]
      );
    }
  });

});
