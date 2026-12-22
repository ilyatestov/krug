import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import http from 'node:http';

let server: http.Server;
let baseUrl = '';
let pool: (typeof import('../src/db/index.ts'))['pool'];
let resetOrganizationsForTests: () => void;

async function request(
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {}
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body });
  const raw = await response.text();
  let json: any = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    json = { raw };
  }
  return { status: response.status, json };
}

async function registerUser(username: string): Promise<{ token: string; userId: number }> {
  const password = 'StrongPassword123!';
  const registered = await request('POST', '/auth/register', { body: { username, password } });
  assert.equal(registered.status, 200, JSON.stringify(registered.json));
  if (registered.json?.token) {
    return { token: registered.json.token, userId: registered.json.user?.id || registered.json.id };
  }
  const login = await request('POST', '/auth/login', { body: { username, password } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  return {
    token: login.json.token || login.json.access_token,
    userId: login.json.user?.id || registered.json.id,
  };
}

describe('PostgreSQL-backed organization HTTP routes', () => {
  before(async () => {
    process.env.KRUG_ENABLE_DB_TESTS = '1';
    process.env.KRUG_SKIP_AUTO_LISTEN = '1';

    const serverModule = await import('../server.ts');
    ({ pool } = await import('../src/db/index.ts'));
    ({ resetOrganizationsForTests } = await import('../src/organizations.ts'));

    const app = serverModule.createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (address && typeof address === 'object') baseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    resetOrganizationsForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
    delete process.env.KRUG_ENABLE_DB_TESTS;
    delete process.env.KRUG_SKIP_AUTO_LISTEN;
  });

  it('uses durable tenant-scoped routes for organization CRUD, members, workspaces, quota, retention, and audit', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 16);
    const owner = await registerUser(`org_route_owner_${suffix}`);
    const member = await registerUser(`org_route_member_${suffix}`);
    const outsider = await registerUser(`org_route_outsider_${suffix}`);

    const created = await request('POST', '/orgs', {
      token: owner.token,
      body: {
        name: 'Persistent Route Organization',
        slug: `route-${suffix}`,
        storage_quota_mb: 50,
        retention_days: 30,
      },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const organizationId = created.json.organization.id;
    assert.equal(created.json.organization.my_role, 'owner');

    assert.equal((await request('GET', '/orgs', { token: owner.token })).status, 200);
    assert.equal((await request('GET', `/orgs/${organizationId}`, { token: outsider.token })).status, 403);
    assert.equal((await request('GET', `/orgs/${organizationId}/quota`, { token: outsider.token })).status, 403);
    assert.equal((await request('GET', `/orgs/${organizationId}/audit`, { token: outsider.token })).status, 403);

    const added = await request('POST', `/orgs/${organizationId}/members`, {
      token: owner.token,
      body: { user_id: member.userId },
    });
    assert.equal(added.status, 200, JSON.stringify(added.json));
    assert.equal(added.json.organization.members.some((item: any) => item.user_id === member.userId), true);
    assert.equal((await request('GET', `/orgs/${organizationId}`, { token: member.token })).status, 200);
    assert.equal((await request('GET', `/orgs/${organizationId}/audit`, { token: member.token })).status, 403);
    assert.equal((await request('PUT', `/orgs/${organizationId}`, {
      token: member.token, body: { storage_quota_mb: 100 },
    })).status, 403);

    const updated = await request('PUT', `/orgs/${organizationId}`, {
      token: owner.token,
      body: { name: 'Persistent Route Organization Updated', retention_days: 0 },
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal(updated.json.organization.name, 'Persistent Route Organization Updated');
    assert.equal(updated.json.organization.retention_days, 0);

    const workspace = await request('POST', '/workspaces', {
      token: owner.token,
      body: { name: 'Organization Route Workspace', color: '#2563eb' },
    });
    assert.equal(workspace.status, 200, JSON.stringify(workspace.json));
    const workspaceId = workspace.json.workspace.id;
    const linked = await request('POST', `/orgs/${organizationId}/workspaces`, {
      token: owner.token,
      body: { workspace_id: workspaceId },
    });
    assert.equal(linked.status, 200, JSON.stringify(linked.json));
    assert.equal(linked.json.organization.workspaces.some((item: any) => item.id === workspaceId), true);

    const quota = await request('GET', `/orgs/${organizationId}/quota`, { token: member.token });
    assert.equal(quota.status, 200, JSON.stringify(quota.json));
    assert.equal(quota.json.quota.storage_quota_mb, 50);
    const retention = await request('POST', `/orgs/${organizationId}/retention/apply`, { token: owner.token });
    assert.equal(retention.status, 200, JSON.stringify(retention.json));
    assert.equal(retention.json.retention_days, 0);
    assert.equal(retention.json.removed_messages, 0);

    const audit = await request('GET', `/orgs/${organizationId}/audit`, { token: owner.token });
    assert.equal(audit.status, 200, JSON.stringify(audit.json));
    assert.ok(audit.json.entries.some((entry: any) => entry.action === 'org_created'));
    assert.ok(audit.json.entries.some((entry: any) => entry.action === 'org_member_added'));
    assert.ok(audit.json.entries.some((entry: any) => entry.action === 'org_workspace_linked'));

    // The durable router must not depend on the legacy process-local organization maps.
    resetOrganizationsForTests();
    assert.equal((await request('GET', `/orgs/${organizationId}`, { token: owner.token })).status, 200);

    assert.equal((await request('DELETE', `/orgs/${organizationId}/members/${member.userId}`, {
      token: owner.token,
    })).status, 200);
    assert.equal((await request('GET', `/orgs/${organizationId}`, { token: member.token })).status, 403);

    assert.equal((await request('DELETE', `/orgs/${organizationId}`, { token: owner.token })).status, 200);
    assert.equal((await request('GET', `/orgs/${organizationId}`, { token: owner.token })).status, 404);
  });
});
