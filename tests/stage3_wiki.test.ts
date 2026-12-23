import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { exportStoreSnapshot, restoreStoreSnapshot } from '../src/backup.ts';
import { exportWikiSnapshotFromMemory } from '../src/wiki.ts';

let server: http.Server;
let baseUrl = '';
let resetStore: () => void;
let resetWikiForTests: () => void;

async function req(
  method: string,
  urlPath: string,
  opts: { token?: string; body?: unknown } = {}
): Promise<{ status: number; json: any; text: string; headers: Headers }> {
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
  return { status: res.status, json, text, headers: res.headers };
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

describe('Stage 3 Wiki: Workspace Knowledge Base, Hierarchy, Cross-Links, Revisions & Export', () => {
  before(async () => {
    process.env.KRUG_SKIP_AUTO_LISTEN = '1';
    delete process.env.SQL_HOST;
    delete process.env.SQL_USER;
    delete process.env.SQL_PASSWORD;
    delete process.env.SQL_DB_NAME;
    delete process.env.KRUG_REDIS_URL;

    const serverMod = await import('../server.ts');
    ({ resetStore } = await import('../src/store.ts'));
    ({ resetWikiForTests } = await import('../src/wiki.ts'));

    resetStore();
    resetWikiForTests();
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
    resetWikiForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('enforces workspace ACL, prevents hierarchy cycles, hides unauthorized chat links, and exports MD/JSON', async () => {
    const owner = await registerUser('wiki_owner');
    const member = await registerUser('wiki_member');
    const outsider = await registerUser('wiki_outsider');

    const wsRes = await req('POST', '/workspaces', {
      token: owner.token,
      body: { name: 'Инженерия', color: '#2563eb' },
    });
    assert.equal(wsRes.status, 200);
    const wsId = wsRes.json.workspace.id;

    await req('POST', `/workspaces/${wsId}/members`, {
      token: owner.token,
      body: { user_id: member.userId },
    });

    const sharedChat = await req('POST', '/chats', {
      token: owner.token,
      body: { kind: 'group', title: 'Общий чат', member_ids: [member.userId] },
    });
    const secretChat = await req('POST', '/chats', {
      token: owner.token,
      body: { kind: 'group', title: 'Закрытый чат', member_ids: [] },
    });

    // Outsider denied
    const denied = await req('GET', `/workspaces/${wsId}/wiki`, { token: outsider.token });
    assert.equal(denied.status, 403);

    // Create root page linked to both shared and secret chat
    const rootRes = await req('POST', `/workspaces/${wsId}/wiki`, {
      token: owner.token,
      body: {
        title: 'Онбординг',
        content: 'Добро пожаловать в команду!',
        linked_chat_ids: [sharedChat.json.id, secretChat.json.id],
      },
    });
    assert.equal(rootRes.status, 200);
    const rootId = rootRes.json.page.id;
    assert.equal(rootRes.json.page.version, 1);

    // Create child page under root
    const childRes = await req('POST', `/workspaces/${wsId}/wiki`, {
      token: member.token,
      body: {
        title: 'Настройка среды',
        content: 'Запустите npm install && npm test.',
        parent_id: rootId,
      },
    });
    assert.equal(childRes.status, 200);
    const childId = childRes.json.page.id;
    assert.equal(childRes.json.page.parent_id, rootId);

    // Member sees ONLY shared chat link, NEVER secret chat title
    const memberView = await req('GET', `/workspaces/${wsId}/wiki/${rootId}`, { token: member.token });
    assert.equal(memberView.status, 200);
    assert.deepEqual(memberView.json.page.linked_chat_ids, [sharedChat.json.id]);
    assert.ok(!memberView.text.includes('Закрытый чат'));

    // Cycle protection: root cannot become child of its own child
    const cycleRes = await req('PUT', `/workspaces/${wsId}/wiki/${rootId}`, {
      token: owner.token,
      body: { parent_id: childId },
    });
    assert.equal(cycleRes.status, 400);

    // Update creates v2, revision history lists v2 & v1, restore creates v3 with v1 content
    const updRes = await req('PUT', `/workspaces/${wsId}/wiki/${rootId}`, {
      token: member.token,
      body: { title: 'Онбординг v2', content: 'Обновлённая версия' },
    });
    assert.equal(updRes.status, 200);
    assert.equal(updRes.json.page.version, 2);

    const histRes = await req('GET', `/workspaces/${wsId}/wiki/${rootId}/revisions`, { token: owner.token });
    assert.equal(histRes.status, 200);
    assert.equal(histRes.json.revisions.length, 2);
    const rev1 = histRes.json.revisions.find((r: any) => r.version === 1);
    assert.ok(rev1);

    const restoreRes = await req('POST', `/workspaces/${wsId}/wiki/${rootId}/revisions/${rev1.id}/restore`, {
      token: owner.token,
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.json.page.version, 3);
    assert.equal(restoreRes.json.page.title, 'Онбординг');
    assert.equal(restoreRes.json.page.content, 'Добро пожаловать в команду!');

    // Member cannot delete owner's page
    const badDel = await req('DELETE', `/workspaces/${wsId}/wiki/${rootId}`, { token: member.token });
    assert.equal(badDel.status, 403);

    // Workspace Markdown & JSON export
    const mdExp = await req('GET', `/workspaces/${wsId}/wiki/export?format=md`, { token: member.token });
    assert.equal(mdExp.status, 200);
    assert.equal(mdExp.headers.get('x-content-type-options'), 'nosniff');
    assert.match(mdExp.text, /# Wiki: Инженерия/);
    assert.match(mdExp.text, /## Онбординг/);
    assert.match(mdExp.text, /### Настройка среды/);

    const jsonExp = await req('GET', `/workspaces/${wsId}/wiki/${rootId}/export?format=json`, { token: member.token });
    assert.equal(jsonExp.status, 200);
    assert.equal(jsonExp.json.page.title, 'Онбординг');

    // Delete parent re-parents child to root (null) instead of losing subtree
    const delParent = await req('DELETE', `/workspaces/${wsId}/wiki/${rootId}`, { token: owner.token });
    assert.equal(delParent.status, 200);
    const childAfter = await req('GET', `/workspaces/${wsId}/wiki/${childId}`, { token: member.token });
    assert.equal(childAfter.status, 200);
    assert.equal(childAfter.json.page.parent_id, null);

    // Standalone snapshots must preserve Wiki pages and revision history across a memory reset.
    const snapshot = exportStoreSnapshot({ includeExternalFileData: false });
    assert.equal(snapshot.wikiPages?.length, 1);
    assert.equal(snapshot.wikiPages?.[0]?.[0], childId);
    assert.equal(snapshot.wikiRevisions?.find(([pageId]) => pageId === childId)?.[1].length, 1);
    resetWikiForTests();
    assert.equal(exportWikiSnapshotFromMemory().pages.length, 0);
    restoreStoreSnapshot(snapshot);
    const restoredWiki = exportWikiSnapshotFromMemory();
    assert.equal(restoredWiki.pages.length, 1);
    assert.equal(restoredWiki.pages[0]?.[1].id, childId);
    assert.equal(restoredWiki.pages[0]?.[1].parent_id, null);
    assert.equal(restoredWiki.revisions.find(([pageId]) => pageId === childId)?.[1].length, 1);

    // Verify SW v27 registers wiki-modals.js
    const sw = fs.readFileSync(path.join(process.cwd(), 'frontend', 'sw.js'), 'utf8');
    assert.match(sw, /const CACHE_NAME = 'krug-shell-v(2[7-9]|[3-9]\d)'/);
    assert.ok(sw.includes("'/modals/wiki-modals.js'"));
  });
});
