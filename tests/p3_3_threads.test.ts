import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { exportStoreSnapshot, restoreStoreSnapshot } from '../src/backup.ts';
import { getThreadReplies, resetStore, resolveThreadRootId, db } from '../src/store.ts';

let server: http.Server;
let baseUrl = '';

async function req(
  urlPath: string,
  options: { method?: string; token?: string; body?: unknown } = {}
) {
  const headers: Record<string, string> = {};
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function registerAndLogin(username: string) {
  await req('/auth/register', { method: 'POST', body: { username, password: 'Password123!' } });
  const login = await req('/auth/login', { method: 'POST', body: { username, password: 'Password123!' } });
  assert.equal(login.status, 200);
  return { token: login.data.token as string, userId: (login.data.user?.id ?? login.data.user_id) as number };
}

describe('P3-3: Message Threads (Discussions)', () => {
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

  it('creates thread replies, tracks root reply counts, resolves nested replies, enforces ACL, and survives backup round-trip', async () => {
    const alice = await registerAndLogin('thread_alice');
    const bob = await registerAndLogin('thread_bob');
    const eve = await registerAndLogin('thread_eve');

    const chatRes = await req('/chats', {
      method: 'POST',
      token: alice.token,
      body: { title: 'Threads Room', kind: 'group' },
    });
    assert.equal(chatRes.status, 200);
    const chatId = chatRes.data.id as number;
    const addBob = await req(`/chats/${chatId}/members`, {
      method: 'POST',
      token: alice.token,
      body: { user_id: bob.userId },
    });
    assert.equal(addBob.status, 200);

    const rootRes = await req(`/chats/${chatId}/messages`, {
      method: 'POST',
      token: alice.token,
      body: { body: 'Обсудим архитектуру релиза' },
    });
    assert.equal(rootRes.status, 200);
    const rootId = rootRes.data.id as number;
    assert.equal(rootRes.data.thread_reply_count, 0);

    // Non-member cannot read or reply to thread
    const eveGet = await req(`/chats/${chatId}/messages/${rootId}/thread`, { token: eve.token });
    assert.equal(eveGet.status, 403);
    const evePost = await req(`/chats/${chatId}/messages/${rootId}/thread`, {
      method: 'POST',
      token: eve.token,
      body: { body: 'Чужое сообщение' },
    });
    assert.equal(evePost.status, 403);

    // Bob posts reply in thread
    const r1 = await req(`/chats/${chatId}/messages/${rootId}/thread`, {
      method: 'POST',
      token: bob.token,
      body: { body: 'Первый ответ в треде' },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.data.root_message_id, rootId);
    assert.equal(r1.data.reply_count, 1);

    // Alice replies directly to Bob's reply -> should still resolve to rootId!
    const r2 = await req(`/chats/${chatId}/messages`, {
      method: 'POST',
      token: alice.token,
      body: { body: 'Вложенный ответ', reply_to: r1.data.reply.id },
    });
    assert.equal(r2.status, 200);
    assert.equal(resolveThreadRootId(db.messages.get(r2.data.id as number)), rootId);

    // Fetching thread from either root or nested reply returns both replies chronologically
    const tFromNested = await req(`/chats/${chatId}/messages/${r2.data.id}/thread`, { token: bob.token });
    assert.equal(tFromNested.status, 200);
    assert.equal(tFromNested.data.root_message_id, rootId);
    assert.equal(tFromNested.data.reply_count, 2);
    assert.equal(tFromNested.data.root.thread_reply_count, 2);
    assert.equal(tFromNested.data.replies[0].body, 'Первый ответ в треде');
    assert.equal(tFromNested.data.replies[1].body, 'Вложенный ответ');

    // Deleting one reply updates reply_count accurately
    const delR1 = await req(`/chats/${chatId}/messages/${r1.data.reply.id}`, {
      method: 'DELETE',
      token: bob.token,
    });
    assert.equal(delR1.status, 200);
    assert.equal(getThreadReplies(rootId).length, 1);

    // Backup export -> reset -> restore rebuilds threadRepliesByRoot index accurately
    const snap = exportStoreSnapshot();
    resetStore();
    assert.equal(getThreadReplies(rootId).length, 0);
    restoreStoreSnapshot(snap);
    assert.equal(getThreadReplies(rootId).length, 1);
    assert.equal(getThreadReplies(rootId)[0].body, 'Вложенный ответ');
  });

  it('formats Russian reply counts and ships thread UI + sw.js v18 registration', async () => {
    const mod = (await import('../frontend/modals/thread-modals.js')) as {
      formatThreadReplyCount: (n: number) => string;
    };
    assert.equal(mod.formatThreadReplyCount(1), '1 ответ');
    assert.equal(mod.formatThreadReplyCount(2), '2 ответа');
    assert.equal(mod.formatThreadReplyCount(5), '5 ответов');
    assert.equal(mod.formatThreadReplyCount(11), '11 ответов');
    assert.equal(mod.formatThreadReplyCount(21), '21 ответ');
    assert.equal(mod.formatThreadReplyCount(24), '24 ответа');

    const sw = fs.readFileSync(path.join(process.cwd(), 'frontend', 'sw.js'), 'utf8');
    assert.ok(sw.includes("'/modals/thread-modals.js'"));
    assert.match(sw, /const CACHE_NAME = 'krug-shell-v(1[8-9]|[2-9]\d)'/);

    const css = fs.readFileSync(path.join(process.cwd(), 'frontend', 'styles.css'), 'utf8');
    assert.ok(css.includes('.msg-thread-btn'));
    assert.ok(css.includes('.thread-root-card'));
    assert.ok(css.includes('.thread-composer'));
  });
});
