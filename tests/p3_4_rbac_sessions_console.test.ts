import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { hasPermission } from '../src/rbac.ts';
import { db, resetStore } from '../src/store.ts';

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

describe('P3-4: Granular RBAC & Active Sessions Console', () => {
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

  it('enforces RBAC matrix, protects last admin, grants moderator read/moderation only, and revokes single sessions safely', async () => {
    assert.equal(hasPermission('member', 'message:moderate_delete'), false);
    assert.equal(hasPermission('moderator', 'message:moderate_delete'), true);
    assert.equal(hasPermission('moderator', 'sessions:read'), true);
    assert.equal(hasPermission('moderator', 'sessions:revoke'), false);
    assert.equal(hasPermission('admin', 'sessions:revoke'), true);
    assert.equal(hasPermission({ role: 'admin', is_active: 0 }, 'sessions:revoke'), false);

    const admin = await registerAndLogin('rbac_admin');
    const mod = await registerAndLogin('rbac_mod');
    const member = await registerAndLogin('rbac_member');

    db.users.get(admin.userId)!.role = 'admin';

    // Last active admin cannot demote themselves
    const demoteSelf = await req(`/admin/users/${admin.userId}/role`, {
      method: 'PUT',
      token: admin.token,
      body: { role: 'member' },
    });
    assert.equal(demoteSelf.status, 400);

    // Admin promotes mod user to moderator
    const promoteMod = await req(`/admin/users/${mod.userId}/role`, {
      method: 'PUT',
      token: admin.token,
      body: { role: 'moderator' },
    });
    assert.equal(promoteMod.status, 200);
    assert.equal(promoteMod.data.role, 'moderator');

    // Member gets 403 on audit, rbac, and sessions console
    assert.equal((await req('/admin/audit', { token: member.token })).status, 403);
    assert.equal((await req('/admin/sessions', { token: member.token })).status, 403);
    assert.equal((await req('/admin/rbac', { token: member.token })).status, 403);

    // Moderator can read /admin/audit, /admin/rbac, and /admin/sessions (no token_hash leaked!)
    const modAudit = await req('/admin/audit', { token: mod.token });
    assert.equal(modAudit.status, 200);
    const modRbac = await req('/admin/rbac', { token: mod.token });
    assert.equal(modRbac.status, 200);
    assert.equal(modRbac.data.roles.length, 3);
    const modSessions = await req('/admin/sessions', { token: mod.token });
    assert.equal(modSessions.status, 200);
    assert.ok(modSessions.data.sessions.length >= 3);
    for (const s of modSessions.data.sessions) {
      assert.equal(s.token_hash, undefined);
    }

    // Moderator cannot block users, change roles, or revoke sessions
    assert.equal(
      (await req(`/admin/users/${member.userId}/block?block=1`, { method: 'POST', token: mod.token })).status,
      403
    );
    assert.equal(
      (await req(`/admin/users/${member.userId}/role`, { method: 'PUT', token: mod.token, body: { role: 'admin' } })).status,
      403
    );
    const targetSession = modSessions.data.sessions.find((s: { user_id: number }) => s.user_id === member.userId);
    assert.ok(targetSession);
    assert.equal(
      (await req(`/admin/sessions/${targetSession.id}`, { method: 'DELETE', token: mod.token })).status,
      403
    );

    // Moderator can delete member's message in a shared chat
    const chatRes = await req('/chats', {
      method: 'POST',
      token: member.token,
      body: { title: 'Moderation Room', kind: 'group' },
    });
    assert.equal(chatRes.status, 200);
    const chatId = chatRes.data.id as number;
    await req(`/chats/${chatId}/members`, { method: 'POST', token: member.token, body: { user_id: mod.userId } });
    const badMsg = await req(`/chats/${chatId}/messages`, {
      method: 'POST',
      token: member.token,
      body: { body: 'Нарушение правил' },
    });
    assert.equal(badMsg.status, 200);
    const modDel = await req(`/chats/${chatId}/messages/${badMsg.data.id}`, { method: 'DELETE', token: mod.token });
    assert.equal(modDel.status, 200);

    // Admin revokes member's specific session without revoking admin's own session
    const revRes = await req(`/admin/sessions/${targetSession.id}`, { method: 'DELETE', token: admin.token });
    assert.equal(revRes.status, 200);
    assert.equal((await req('/auth/me', { token: member.token })).status, 401);
    assert.equal((await req('/auth/me', { token: admin.token })).status, 200);
  });

  it('ships RBAC role select, sessions console UI, and sw.js v19', () => {
    const adminJs = fs.readFileSync(path.join(process.cwd(), 'frontend', 'modals', 'admin-modals.js'), 'utf8');
    assert.ok(adminJs.includes('admin-role-select'));
    assert.ok(adminJs.includes('/admin/sessions'));
    assert.ok(adminJs.includes('/admin/rbac'));
    assert.ok(adminJs.includes('Сбросить сессии'));

    const sw = fs.readFileSync(path.join(process.cwd(), 'frontend', 'sw.js'), 'utf8');
    assert.match(sw, /const CACHE_NAME = 'krug-shell-v(19|[2-9]\d)'/);
  });
});
