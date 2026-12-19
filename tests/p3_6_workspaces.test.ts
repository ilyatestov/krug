import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { exportStoreSnapshot, restoreStoreSnapshot } from '../src/backup.ts';
import { resetStore } from '../src/store.ts';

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

describe('P3-6: Workspaces', () => {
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

  it('supports workspace CRUD, invite joining, member & chat ACL, invite hiding, and backup persistence', async () => {
    const owner = await registerAndLogin('ws_owner');
    const member = await registerAndLogin('ws_member');
    const outsider = await registerAndLogin('ws_outsider');

    // Create chats
    const devChat = await req('/chats', {
      method: 'POST',
      token: owner.token,
      body: { title: 'Backend Team', kind: 'group' },
    });
    assert.equal(devChat.status, 200);
    const devChatId = devChat.data.id as number;
    await req(`/chats/${devChatId}/members`, { method: 'POST', token: owner.token, body: { user_id: member.userId } });

    const outsiderChat = await req('/chats', {
      method: 'POST',
      token: outsider.token,
      body: { title: 'Secret Outsider', kind: 'group' },
    });
    const outsiderChatId = outsiderChat.data.id as number;

    // Validation
    assert.equal((await req('/workspaces', { method: 'POST', token: owner.token, body: { name: '   ' } })).status, 400);

    // Create workspace
    const created = await req('/workspaces', {
      method: 'POST',
      token: owner.token,
      body: { name: 'Инженерия', description: 'Командное пространство', color: '#7c3aed' },
    });
    assert.equal(created.status, 200);
    const wsId = created.data.workspace.id as number;
    const inviteCode = created.data.workspace.invite_code as string;
    assert.ok(inviteCode && inviteCode.length >= 12);
    assert.equal(created.data.workspace.color, '#7c3aed');
    assert.equal(created.data.workspace.my_role, 'owner');

    // Outsider cannot read, update, or delete
    assert.equal((await req(`/workspaces/${wsId}`, { token: outsider.token })).status, 403);
    assert.equal((await req(`/workspaces/${wsId}`, { method: 'PUT', token: outsider.token, body: { name: 'Hack' } })).status, 403);
    assert.equal((await req(`/workspaces/${wsId}`, { method: 'DELETE', token: outsider.token })).status, 403);

    // Invalid invite code returns 404
    assert.equal((await req('/workspaces/join', { method: 'POST', token: member.token, body: { invite_code: 'invalid_code_123' } })).status, 404);

    // Member joins by invite code
    const joined = await req('/workspaces/join', {
      method: 'POST',
      token: member.token,
      body: { invite_code: inviteCode },
    });
    assert.equal(joined.status, 200);
    assert.equal(joined.data.workspace.my_role, 'member');
    // Regular member must NOT receive invite_code
    assert.equal(joined.data.workspace.invite_code, undefined);

    // Member cannot link a chat they don't belong to
    assert.equal(
      (await req(`/workspaces/${wsId}/chats`, { method: 'POST', token: member.token, body: { chat_id: outsiderChatId } })).status,
      403
    );

    // Owner links dev chat
    const linked = await req(`/workspaces/${wsId}/chats`, {
      method: 'POST',
      token: owner.token,
      body: { chat_id: devChatId },
    });
    assert.equal(linked.status, 200);
    assert.deepEqual(linked.data.workspace.chat_ids, [devChatId]);

    // Member list hides invite_code, owner list shows it
    const ownerList = await req('/workspaces', { token: owner.token });
    const memberList = await req('/workspaces', { token: member.token });
    assert.equal(ownerList.data.workspaces[0].invite_code, inviteCode);
    assert.equal(memberList.data.workspaces[0].invite_code, undefined);

    // Owner cannot be removed by non-system admin
    assert.equal(
      (await req(`/workspaces/${wsId}/members/${owner.userId}`, { method: 'DELETE', token: member.token })).status,
      403
    );
    assert.equal(
      (await req(`/workspaces/${wsId}/members/${owner.userId}`, { method: 'DELETE', token: owner.token })).status,
      400
    );

    // Backup & restore persistence
    const snap = exportStoreSnapshot({ includeExternalFileData: false });
    resetStore();
    restoreStoreSnapshot(snap);

    const afterRestore = await req(`/workspaces/${wsId}`, { token: owner.token });
    assert.equal(afterRestore.status, 200);
    assert.equal(afterRestore.data.workspace.name, 'Инженерия');
    assert.equal(afterRestore.data.workspace.member_count, 2);
    assert.deepEqual(afterRestore.data.workspace.chat_ids, [devChatId]);

    // Unlink chat & delete workspace
    assert.equal((await req(`/workspaces/${wsId}/chats/${devChatId}`, { method: 'DELETE', token: member.token })).status, 403);
    assert.equal((await req(`/workspaces/${wsId}/chats/${devChatId}`, { method: 'DELETE', token: owner.token })).status, 200);
    assert.equal((await req(`/workspaces/${wsId}`, { method: 'DELETE', token: member.token })).status, 403);
    assert.equal((await req(`/workspaces/${wsId}`, { method: 'DELETE', token: owner.token })).status, 200);
    assert.equal((await req(`/workspaces/${wsId}`, { token: owner.token })).status, 404);
  });

  it('exports workspace pure helpers and registers workspace-modals.js in SW v21+', async () => {
    const formatMod = await import('../frontend/format-chats.js');
    const items = [{ chat: { id: 1 } }, { chat: { id: 2 } }, { chat: { id: 3 } }];
    const workspaces = [{ id: 10, chat_ids: [1, 3] }];
    assert.equal(formatMod.filterChatsByWorkspace(items, null, workspaces).length, 3);
    assert.deepEqual(
      formatMod.filterChatsByWorkspace(items, 10, workspaces).map((i: { chat: { id: number } }) => i.chat.id),
      [1, 3]
    );

    const wsMod = await import('../frontend/modals/workspace-modals.js');
    assert.equal(wsMod.formatWorkspaceCount(1, 'chats'), '1 чат');
    assert.equal(wsMod.formatWorkspaceCount(2, 'chats'), '2 чата');
    assert.equal(wsMod.formatWorkspaceCount(5, 'chats'), '5 чатов');
    assert.equal(wsMod.formatWorkspaceCount(1, 'members'), '1 участник');
    assert.equal(wsMod.formatWorkspaceCount(4, 'members'), '4 участника');
    assert.equal(wsMod.formatWorkspaceCount(11, 'members'), '11 участников');

    const sw = fs.readFileSync(path.join(process.cwd(), 'frontend', 'sw.js'), 'utf8');
    assert.match(sw, /const CACHE_NAME = 'krug-shell-v(2[1-9]|[3-9]\d)'/);
    assert.ok(sw.includes("'/modals/workspace-modals.js'"));
  });
});
