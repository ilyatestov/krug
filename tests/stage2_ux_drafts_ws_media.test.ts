import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

let server: http.Server;
let baseUrl = '';
let clearAllDraftsForTests: () => void;
let resetStore: () => void;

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

describe('Stage 2 UX: Workspace Media Center, Cross-Device Draft Sync & Shortcuts', () => {
  before(async () => {
    process.env.KRUG_SKIP_AUTO_LISTEN = '1';
    delete process.env.SQL_HOST;
    delete process.env.SQL_USER;
    delete process.env.SQL_PASSWORD;
    delete process.env.SQL_DB_NAME;
    delete process.env.KRUG_REDIS_URL;

    const serverMod = await import('../server.ts');
    ({ clearAllDraftsForTests } = await import('../src/drafts.ts'));
    ({ resetStore } = await import('../src/store.ts'));

    resetStore();
    clearAllDraftsForTests();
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
    clearAllDraftsForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('aggregates workspace media/links across authorized chats only and blocks non-members', async () => {
    const alice = await registerUser('ws_media_alice');
    const bob = await registerUser('ws_media_bob');
    const outsider = await registerUser('ws_media_outsider');

    // Alice creates workspace and invites Bob
    const wsRes = await req('POST', '/workspaces', {
      token: alice.token,
      body: { name: 'Дизайн', color: '#2563eb' },
    });
    assert.equal(wsRes.status, 200);
    const wsId = wsRes.json.workspace.id;

    const addMem = await req('POST', `/workspaces/${wsId}/members`, {
      token: alice.token,
      body: { user_id: bob.userId },
    });
    assert.equal(addMem.status, 200);

    // Shared chat linked to workspace
    const sharedChat = await req('POST', '/chats', {
      token: alice.token,
      body: { kind: 'group', title: 'Общий дизайн', member_ids: [bob.userId] },
    });
    assert.equal(sharedChat.status, 200);
    await req('POST', `/workspaces/${wsId}/chats`, {
      token: alice.token,
      body: { chat_id: sharedChat.json.id },
    });
    await req('POST', `/chats/${sharedChat.json.id}/messages`, {
      token: alice.token,
      body: { body: 'Посмотрите макет https://example.com/figma-spec' },
    });

    // Private chat linked to workspace (Alice only, NOT Bob)
    const privateChat = await req('POST', '/chats', {
      token: alice.token,
      body: { kind: 'group', title: 'Секретный штаб', member_ids: [] },
    });
    assert.equal(privateChat.status, 200);
    await req('POST', `/workspaces/${wsId}/chats`, {
      token: alice.token,
      body: { chat_id: privateChat.json.id },
    });
    await req('POST', `/chats/${privateChat.json.id}/messages`, {
      token: alice.token,
      body: { body: 'Конфиденциальная ссылка https://secret.example.com/private' },
    });

    // Outsider cannot access workspace media
    const denied = await req('GET', `/workspaces/${wsId}/media`, { token: outsider.token });
    assert.equal(denied.status, 403);

    // Bob sees shared chat link, NEVER sees private chat link
    const bobMedia = await req('GET', `/workspaces/${wsId}/media?tab=links`, { token: bob.token });
    assert.equal(bobMedia.status, 200);
    assert.equal(bobMedia.json.chat_count, 1);
    assert.equal(bobMedia.json.counts.links, 1);
    assert.equal(bobMedia.json.items[0].url, 'https://example.com/figma-spec');
    assert.equal(bobMedia.json.items[0].chat_title, 'Общий дизайн');

    // Search query filters results accurately
    const bobSearchMiss = await req('GET', `/workspaces/${wsId}/media?q=nonexistent`, { token: bob.token });
    assert.equal(bobSearchMiss.status, 200);
    assert.equal(bobSearchMiss.json.items.length, 0);

    // Alice sees both chats' links
    const aliceMedia = await req('GET', `/workspaces/${wsId}/media?tab=links`, { token: alice.token });
    assert.equal(aliceMedia.status, 200);
    assert.equal(aliceMedia.json.chat_count, 2);
    assert.equal(aliceMedia.json.counts.links, 2);
  });

  it('syncs drafts per user/chat with membership ACL, last-write-wins, and blank deletion', async () => {
    const alice = await registerUser('draft_alice');
    const stranger = await registerUser('draft_stranger');

    const chat = await req('POST', '/chats', {
      token: alice.token,
      body: { kind: 'group', title: 'Черновики', member_ids: [] },
    });
    assert.equal(chat.status, 200);
    const chatId = chat.json.id;

    // Stranger denied
    const denied = await req('PUT', `/chats/${chatId}/draft`, {
      token: stranger.token,
      body: { text: 'leak attempt' },
    });
    assert.equal(denied.status, 403);

    // Save newer draft
    const tNew = '2026-12-21T12:00:05.000Z';
    const tOld = '2026-12-21T12:00:01.000Z';
    const put1 = await req('PUT', `/chats/${chatId}/draft`, {
      token: alice.token,
      body: { text: 'Актуальный черновик', updated_at: tNew, client_id: 'dev_a' },
    });
    assert.equal(put1.status, 200);
    assert.equal(put1.json.stale, false);
    assert.equal(put1.json.draft.text, 'Актуальный черновик');

    // Older write ignored (last-write-wins)
    const putOld = await req('PUT', `/chats/${chatId}/draft`, {
      token: alice.token,
      body: { text: 'Устаревший', updated_at: tOld, client_id: 'dev_b' },
    });
    assert.equal(putOld.status, 200);
    assert.equal(putOld.json.stale, true);
    assert.equal(putOld.json.draft.text, 'Актуальный черновик');

    // Fetch all drafts
    const listRes = await req('GET', '/chats/drafts', { token: alice.token });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.drafts.length, 1);
    assert.equal(listRes.json.drafts[0].text, 'Актуальный черновик');

    // Delete draft
    const delRes = await req('DELETE', `/chats/${chatId}/draft?client_id=dev_a`, { token: alice.token });
    assert.equal(delRes.status, 200);

    const listAfter = await req('GET', '/chats/drafts', { token: alice.token });
    assert.equal(listAfter.status, 200);
    assert.equal(listAfter.json.drafts.length, 0);
  });

  it('supports backward-compatible draft metadata storage and registers /draft-sync.js in SW v24+', async () => {
    const storageMod = await import('../frontend/format-storage.js');
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };

    // Legacy plain string compatibility
    fakeStorage.setItem(storageMod.getDraftStorageKey(1, 2), 'Старый черновик');
    assert.equal(storageMod.readChatDraft(fakeStorage, 1, 2), 'Старый черновик');
    assert.deepEqual(storageMod.readChatDraftMeta(fakeStorage, 1, 2), {
      text: 'Старый черновик',
      updatedAt: '',
    });

    // Timestamped write/read
    const ts = '2026-12-21T12:15:00.000Z';
    storageMod.writeChatDraftMeta(fakeStorage, 1, 2, 'Новый черновик', ts);
    assert.equal(storageMod.readChatDraft(fakeStorage, 1, 2), 'Новый черновик');
    assert.deepEqual(storageMod.readChatDraftMeta(fakeStorage, 1, 2), {
      text: 'Новый черновик',
      updatedAt: ts,
    });

    // SW cache check
    const sw = fs.readFileSync(path.join(process.cwd(), 'frontend', 'sw.js'), 'utf8');
    assert.match(sw, /const CACHE_NAME = 'krug-shell-v(2[4-9]|[3-9]\d)'/);
    assert.ok(sw.includes("'/draft-sync.js'"));
  });
});
