import assert from 'node:assert/strict';
import http from 'node:http';
import { after, beforeEach, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { hashPassword } from '../src/auth.ts';
import {
  encryptBackupEnvelope,
  exportStoreSnapshot,
  isPostgresBackupRestoreUnsupported,
  restoreStoreSnapshotAsync,
} from '../src/backup.ts';
import { cacheClear, cacheSet } from '../src/cache.ts';
import {
  setBackupRestoreClientFactoryForTests,
  type PgClientLike,
} from '../src/db/backupRestore.ts';
import { DatabasePersistenceError } from '../src/db/repository.ts';
import { db, nowIso, rebuildIndexes, resetStore } from '../src/store.ts';
import { exportOrganizationsSnapshotFromMemory, resetOrganizationsForTests, restoreOrganizationsSnapshotToMemory } from '../src/organizations.ts';

interface RecordedQuery {
  text: string;
  values: unknown[];
}

function createFakePgClientFactory(failOnSubstring?: string) {
  const queries: RecordedQuery[] = [];
  let connectCount = 0;
  let released = 0;

  const factory = async (): Promise<PgClientLike> => {
    connectCount += 1;
    return {
      async query(text: string, values: unknown[] = []) {
        queries.push({ text, values });
        if (failOnSubstring && text.includes(failOnSubstring)) {
          throw new Error(`Simulated PostgreSQL failure on: ${failOnSubstring}`);
        }
        return { rowCount: 1, rows: [] };
      },
      release() {
        released += 1;
      },
    };
  };

  return {
    factory,
    queries,
    stats: () => ({ connectCount, released }),
  };
}

function seedSampleWorkspaceAndTaskState() {
  const now = nowIso();
  const salt = 'salt_p38_test_0123456789abcdef';
  const pwHash = hashPassword('StrongP38Pass!', salt);

  db.seq.user = 10;
  db.seq.chat = 20;
  db.seq.message = 30;
  db.seq.scheduledMessage = 35;
  db.seq.task = 40;
  db.seq.workspace = 50;

  db.users.set(10, {
    id: 10,
    username: 'admin_p38',
    password_hash: pwHash,
    salt,
    role: 'admin',
    display_name: 'Admin P38',
    avatar_path: null,
    bio: null,
    email: 'admin@example.test',
    phone: null,
    privacy_show_email: 0,
    privacy_show_phone: 0,
    privacy_online_visible: 1,
    theme: 'light',
    notify_enabled: 1,
    notify_push: 1,
    notify_email: 0,
    two_factor_secret: null,
    two_factor_enabled: 0,
    created_at: now,
    last_login_at: null,
    is_active: 1,
  });

  db.chats.set(20, {
    id: 20,
    kind: 'group',
    title: 'Restore Check Chat',
    description: null,
    topic: null,
    is_private: 0,
    is_archived: 0,
    created_by: 10,
    created_at: now,
    updated_at: now,
  });
  db.chatMembers.push({
    chat_id: 20,
    user_id: 10,
    role: 'owner',
    joined_at: now,
    last_read_at: null,
  });
  db.messages.set(30, {
    id: 30,
    chat_id: 20,
    sender_id: 10,
    body: "Restored payload with SQL quote '; DROP TABLE users;--",
    msg_type: 'text',
    file_id: null,
    reply_to: null,
    created_at: now,
    edited_at: null,
    read_at: null,
    delivered_at: now,
    is_deleted: 0,
    deleted_by: null,
  });
  db.scheduledMessages.set(35, {
    id: 35,
    chat_id: 20,
    sender_id: 10,
    body: 'Scheduled reminder after PG restore',
    reply_to: 30,
    send_at: new Date(Date.now() + 3600_000).toISOString(),
    status: 'pending',
    error: null,
    sent_message_id: null,
    created_at: now,
    updated_at: now,
  });
  db.chatTasks.set(40, {
    id: 40,
    chat_id: 20,
    title: 'Verify PG restore',
    is_done: 1,
    created_by: 10,
    assignee_id: 10,
    due_date: '2028-02-29',
    created_at: now,
    updated_at: now,
    completed_by: 10,
    completed_at: now,
  });
  db.workspaces.set(50, {
    id: 50,
    name: 'Core Ops',
    description: 'Workspace persisted in PG',
    color: '#2563eb',
    owner_id: 10,
    invite_code: 'core_ops_invite_123',
    created_at: now,
    updated_at: now,
  });
  db.workspaceMembers.set(
    50,
    new Map([[10, { workspace_id: 50, user_id: 10, role: 'owner', joined_at: now }]])
  );
  db.workspaceChats.set(
    50,
    new Map([[20, { workspace_id: 50, chat_id: 20, added_by: 10, added_at: now }]])
  );
  restoreOrganizationsSnapshotToMemory({
    organizations: [{
      id: 60, slug: 'backup-org-p38', name: 'Backup Org', description: null, owner_id: 10,
      storage_quota_mb: 128, retention_days: 45, created_at: now, updated_at: now,
    }],
    members: [{ organization_id: 60, user_id: 10, role: 'owner', joined_at: now }],
    workspaces: [{ organization_id: 60, workspace_id: 50, linked_by: 10, linked_at: now }],
    audit: [{
      id: 70, organization_id: 60, user_id: 10, username: 'admin_p38',
      action: 'org_created', details: 'snapshot audit', created_at: now,
    }],
  });
  rebuildIndexes();
}

describe('P3-8: transactional PostgreSQL backup restore engine', () => {
  const prevKey = process.env['KRUG_FILE_ENCRYPTION_KEY'];
  let server: http.Server | null = null;
  let baseUrl = '';

  beforeEach(() => {
    process.env['KRUG_FILE_ENCRYPTION_KEY'] = 'p38-test-encryption-key-material-32bytes';
    resetStore();
    resetOrganizationsForTests();
    cacheClear();
    setBackupRestoreClientFactoryForTests(null);
  });

  after(async () => {
    setBackupRestoreClientFactoryForTests(null);
    if (prevKey === undefined) delete process.env['KRUG_FILE_ENCRYPTION_KEY'];
    else process.env['KRUG_FILE_ENCRYPTION_KEY'] = prevKey;
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  });

  it('commits all tables in FK order with parameterized inserts and resets all serial sequences', async () => {
    assert.equal(isPostgresBackupRestoreUnsupported(), false);
    seedSampleWorkspaceAndTaskState();
    const encrypted = encryptBackupEnvelope(exportStoreSnapshot());

    // Mutate memory to simulate already populated instance before restore
    resetStore();
    const fake = createFakePgClientFactory();
    setBackupRestoreClientFactoryForTests(fake.factory);

    const res = await restoreStoreSnapshotAsync(encrypted);
    assert.equal(res.restored_backend, 'postgres');
    assert.equal(res.restored_users, 1);
    assert.equal(res.restored_chats, 1);
    assert.equal(res.restored_messages, 1);
    assert.equal(db.chatTasks.size, 1);
    assert.equal(db.workspaces.size, 1);
    assert.equal(exportOrganizationsSnapshotFromMemory().organizations[0]?.slug, 'backup-org-p38');
    assert.equal(fake.stats().connectCount, 1);
    assert.equal(fake.stats().released, 1);

    const sqlTexts = fake.queries.map((q) => q.text.trim());
    assert.equal(sqlTexts[0], 'BEGIN');
    assert.ok(sqlTexts[1].startsWith('TRUNCATE TABLE'));
    assert.ok(sqlTexts[1].includes('public.scheduled_messages'));
    assert.ok(sqlTexts[1].includes('public.chat_tasks'));
    assert.ok(sqlTexts[1].includes('public.workspace_chats'));
    assert.ok(sqlTexts[1].includes('public.organization_audit'));
    assert.ok(sqlTexts[1].includes('public.organization_workspaces'));
    assert.ok(sqlTexts[1].includes('public.organization_members'));
    assert.ok(sqlTexts[1].includes('public.organizations'));
    assert.equal(sqlTexts[sqlTexts.length - 1], 'COMMIT');

    // Verify FK order: users -> chats -> chat_members -> messages -> scheduled_messages -> chat_tasks -> workspaces -> workspace_members -> workspace_chats
    const idxOf = (marker: string) => sqlTexts.findIndex((t) => t.includes(marker));
    assert.ok(idxOf('INSERT INTO public.users') < idxOf('INSERT INTO public.chats'));
    assert.ok(idxOf('INSERT INTO public.chats') < idxOf('INSERT INTO public.chat_members'));
    assert.ok(idxOf('INSERT INTO public.chats') < idxOf('INSERT INTO public.messages'));
    assert.ok(idxOf('INSERT INTO public.messages') < idxOf('INSERT INTO public.scheduled_messages'));
    assert.ok(idxOf('INSERT INTO public.scheduled_messages') < idxOf('INSERT INTO public.chat_tasks'));
    assert.ok(idxOf('INSERT INTO public.users') < idxOf('INSERT INTO public.workspaces'));
    assert.ok(idxOf('INSERT INTO public.workspaces') < idxOf('INSERT INTO public.workspace_members'));
    assert.ok(idxOf('INSERT INTO public.workspaces') < idxOf('INSERT INTO public.workspace_chats'));
    assert.ok(idxOf('INSERT INTO public.users') < idxOf('INSERT INTO public.organizations'));
    assert.ok(idxOf('INSERT INTO public.workspaces') < idxOf('INSERT INTO public.organization_workspaces'));
    assert.ok(idxOf('INSERT INTO public.organizations') < idxOf('INSERT INTO public.organization_members'));
    assert.ok(idxOf('INSERT INTO public.organizations') < idxOf('INSERT INTO public.organization_workspaces'));
    assert.ok(idxOf('INSERT INTO public.organization_members') < idxOf('INSERT INTO public.organization_audit'));

    // Parameterized values preserve untrusted SQL-like text without interpolation
    const msgQuery = fake.queries.find((q) => q.text.includes('INSERT INTO public.messages'));
    assert.ok(msgQuery);
    assert.ok(!msgQuery.text.includes('DROP TABLE'));
    assert.equal(msgQuery.values[3], "Restored payload with SQL quote '; DROP TABLE users;--");

    // Verify serial sequence alignment runs for scheduled_messages, chat_tasks and workspaces
    const schedSeq = fake.queries.find((q) => q.text.includes("pg_get_serial_sequence('public.scheduled_messages', 'id')"));
    const taskSeq = fake.queries.find((q) => q.text.includes("pg_get_serial_sequence('public.chat_tasks', 'id')"));
    const wsSeq = fake.queries.find((q) => q.text.includes("pg_get_serial_sequence('public.workspaces', 'id')"));
    const orgSeq = fake.queries.find((q) => q.text.includes("pg_get_serial_sequence('public.organizations', 'id')"));
    const orgAuditSeq = fake.queries.find((q) => q.text.includes("pg_get_serial_sequence('public.organization_audit', 'id')"));
    assert.deepEqual(schedSeq?.values, [35]);
    assert.deepEqual(taskSeq?.values, [40]);
    assert.deepEqual(wsSeq?.values, [50]);
    assert.deepEqual(orgSeq?.values, [60]);
    assert.deepEqual(orgAuditSeq?.values, [70]);
  });

  it('rolls back PostgreSQL and leaves in-memory state untouched on mid-transaction failure', async () => {
    seedSampleWorkspaceAndTaskState();
    const targetSnapshot = encryptBackupEnvelope(exportStoreSnapshot());

    // Live state before failed restore
    resetStore();
    const now = nowIso();
    db.users.set(99, {
      id: 99,
      username: 'keep_me',
      password_hash: 'h',
      salt: 's',
      role: 'admin',
      display_name: 'Keep Me',
      avatar_path: null,
      bio: null,
      email: null,
      phone: null,
      privacy_show_email: 0,
      privacy_show_phone: 0,
      privacy_online_visible: 1,
      theme: 'light',
      notify_enabled: 1,
      notify_push: 1,
      notify_email: 0,
      two_factor_secret: null,
      two_factor_enabled: 0,
      created_at: now,
      last_login_at: null,
      is_active: 1,
    });
    rebuildIndexes();

    const fake = createFakePgClientFactory('INSERT INTO public.workspace_chats');
    setBackupRestoreClientFactoryForTests(fake.factory);

    await assert.rejects(
      () => restoreStoreSnapshotAsync(targetSnapshot),
      (err) => err instanceof DatabasePersistenceError && err.statusCode === 503
    );

    const sqlTexts = fake.queries.map((q) => q.text.trim());
    assert.equal(sqlTexts[0], 'BEGIN');
    assert.equal(sqlTexts[sqlTexts.length - 1], 'ROLLBACK');
    assert.ok(!sqlTexts.includes('COMMIT'));
    assert.equal(fake.stats().released, 1);

    // Existing live memory state was NOT wiped
    assert.ok(db.users.has(99));
    assert.equal(db.users.size, 1);
    assert.equal(db.workspaces.size, 0);
  });

  it('fails closed before connecting to PostgreSQL on tampered snapshots and serves 503/200 over HTTP', async () => {
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // Register admin user
    const reg = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'p38_http_admin', password: 'AdminPassword#1' }),
    });
    assert.equal(reg.status, 200);
    const regJson = (await reg.json()) as { user: { id: number } };
    db.users.get(regJson.user.id)!.role = 'admin';

    const login = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'p38_http_admin', password: 'AdminPassword#1' }),
    });
    assert.equal(login.status, 200);
    const { token } = (await login.json()) as { token: string };
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

    const validEnvelope = encryptBackupEnvelope(exportStoreSnapshot());
    const tampered = {
      ...validEnvelope,
      ciphertext_b64: Buffer.from('tampered').toString('base64'),
    };

    const fakeNoConnect = createFakePgClientFactory();
    setBackupRestoreClientFactoryForTests(fakeNoConnect.factory);
    const badRes = await fetch(`${baseUrl}/admin/backup/restore`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ snapshot: tampered }),
    });
    assert.equal(badRes.status, 400);
    assert.equal(fakeNoConnect.stats().connectCount, 0);

    // Valid restore succeeds and returns restored_backend: 'postgres' and clears cache
    cacheSet('chats:probe', { stale: true }, 60_000);
    const fakeOk = createFakePgClientFactory();
    setBackupRestoreClientFactoryForTests(fakeOk.factory);
    const okRes = await fetch(`${baseUrl}/admin/backup/restore`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ snapshot: validEnvelope }),
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as { restored_backend: string; restored_users: number };
    assert.equal(okJson.restored_backend, 'postgres');
    assert.ok(okJson.restored_users >= 1);
    assert.equal(fakeOk.stats().connectCount, 1);

    // Simulated DB outage returns HTTP 503
    const fakeFail = createFakePgClientFactory('TRUNCATE TABLE');
    setBackupRestoreClientFactoryForTests(fakeFail.factory);
    const failRes = await fetch(`${baseUrl}/admin/backup/restore`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ snapshot: validEnvelope }),
    });
    assert.equal(failRes.status, 503);
  });
});
