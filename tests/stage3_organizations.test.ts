import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

let server: http.Server;
let baseUrl = '';
let db: any;
let resetStore: () => void;
let resetOrganizationsForTests: () => void;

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

describe('Stage 3 Multi-Tenancy: Isolated Organizations, Quotas, Retention & Tenant Audit', () => {
  before(async () => {
    process.env.KRUG_SKIP_AUTO_LISTEN = '1';
    delete process.env.SQL_HOST;
    delete process.env.SQL_USER;
    delete process.env.SQL_PASSWORD;
    delete process.env.SQL_DB_NAME;
    delete process.env.KRUG_REDIS_URL;

    const serverMod = await import('../server.ts');
    ({ db, resetStore } = await import('../src/store.ts'));
    ({ resetOrganizationsForTests } = await import('../src/organizations.ts'));

    resetStore();
    resetOrganizationsForTests();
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
    resetOrganizationsForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('isolates organizations, enforces single-org workspace boundary, applies tenant retention, and scopes audit logs', async () => {
    const alice = await registerUser('org_alice');
    const bob = await registerUser('org_bob');
    const member = await registerUser('org_member');

    // Create two separate organizations
    const orgA = await req('POST', '/orgs', {
      token: alice.token,
      body: { name: 'Alpha Corp', slug: 'alpha-corp', storage_quota_mb: 50, retention_days: 30 },
    });
    assert.equal(orgA.status, 200);
    const orgAId = orgA.json.organization.id;

    const orgB = await req('POST', '/orgs', {
      token: bob.token,
      body: { name: 'Beta LLC', slug: 'beta-llc', storage_quota_mb: 100, retention_days: 365 },
    });
    assert.equal(orgB.status, 200);
    const orgBId = orgB.json.organization.id;

    // Cross-tenant isolation: Bob cannot read Alpha Corp detail, quota, or audit
    assert.equal((await req('GET', `/orgs/${orgAId}`, { token: bob.token })).status, 403);
    assert.equal((await req('GET', `/orgs/${orgAId}/quota`, { token: bob.token })).status, 403);
    assert.equal((await req('GET', `/orgs/${orgAId}/audit`, { token: bob.token })).status, 403);

    // Add regular member to Alpha Corp: can read org & quota, CANNOT read audit or modify policy
    assert.equal((await req('POST', `/orgs/${orgAId}/members`, { token: alice.token, body: { user_id: member.userId } })).status, 200);
    assert.equal((await req('GET', `/orgs/${orgAId}`, { token: member.token })).status, 200);
    assert.equal((await req('GET', `/orgs/${orgAId}/audit`, { token: member.token })).status, 403);
    assert.equal((await req('PUT', `/orgs/${orgAId}`, { token: member.token, body: { storage_quota_mb: 999 } })).status, 403);

    // Workspaces & strict single-tenant binding
    const wsA = await req('POST', '/workspaces', { token: alice.token, body: { name: 'WS Alpha', color: '#2563eb' } });
    const wsAId = wsA.json.workspace.id;
    const chatA = await req('POST', '/chats', { token: alice.token, body: { kind: 'group', title: 'Chat A', member_ids: [] } });
    await req('POST', `/workspaces/${wsAId}/chats`, { token: alice.token, body: { chat_id: chatA.json.id } });

    const wsB = await req('POST', '/workspaces', { token: bob.token, body: { name: 'WS Beta', color: '#16a34a' } });
    const wsBId = wsB.json.workspace.id;
    const chatB = await req('POST', '/chats', { token: bob.token, body: { kind: 'group', title: 'Chat B', member_ids: [] } });
    await req('POST', `/workspaces/${wsBId}/chats`, { token: bob.token, body: { chat_id: chatB.json.id } });

    assert.equal((await req('POST', `/orgs/${orgAId}/workspaces`, { token: alice.token, body: { workspace_id: wsAId } })).status, 200);
    assert.equal((await req('POST', `/orgs/${orgBId}/workspaces`, { token: bob.token, body: { workspace_id: wsBId } })).status, 200);

    // Even if Bob joins wsA, binding wsA to Beta LLC MUST fail with 409
    await req('POST', `/workspaces/${wsAId}/members`, { token: alice.token, body: { user_id: bob.userId } });
    assert.equal((await req('POST', `/orgs/${orgBId}/workspaces`, { token: bob.token, body: { workspace_id: wsAId } })).status, 409);

    // Retention policy test: create old msg + old pinned msg in Alpha, and old msg in Beta
    const oldIso = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const mOld = await req('POST', `/chats/${chatA.json.id}/messages`, { token: alice.token, body: { body: 'Старое сообщение Alpha' } });
    const mPin = await req('POST', `/chats/${chatA.json.id}/messages`, { token: alice.token, body: { body: 'Закреплённое старое Alpha' } });
    const mBeta = await req('POST', `/chats/${chatB.json.id}/messages`, { token: bob.token, body: { body: 'Старое сообщение Beta' } });

    db.messages.get(mOld.json.id).created_at = oldIso;
    db.messages.get(mPin.json.id).created_at = oldIso;
    db.chats.get(chatA.json.id).pinned_message_id = mPin.json.id;
    db.messages.get(mBeta.json.id).created_at = oldIso;

    const retRes = await req('POST', `/orgs/${orgAId}/retention/apply`, { token: alice.token });
    assert.equal(retRes.status, 200);
    assert.equal(retRes.json.removed_messages, 1);
    assert.equal(db.messages.get(mOld.json.id).is_deleted, 1);
    assert.equal(db.messages.get(mPin.json.id).is_deleted, 0);
    assert.equal(db.messages.get(mBeta.json.id).is_deleted, 0);

    // Audit log is tenant-scoped
    const audA = await req('GET', `/orgs/${orgAId}/audit`, { token: alice.token });
    assert.equal(audA.status, 200);
    assert.ok(audA.json.entries.some((e: any) => e.action === 'org_retention_applied'));
    assert.ok(!audA.json.entries.some((e: any) => e.org_id === orgBId));

    // Verify SW v29 caches org-modals.js
    const sw = fs.readFileSync(path.join(process.cwd(), 'frontend', 'sw.js'), 'utf8');
    assert.match(sw, /const CACHE_NAME = 'krug-shell-v(29|[3-9]\d)'/);
    assert.ok(sw.includes("'/modals/org-modals.js'"));
  });
});
