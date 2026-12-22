import assert from 'node:assert/strict';
import test from 'node:test';
import { restoreStoreSnapshot } from '../src/backupRestoreState.ts';
import { exportStoreSnapshot } from '../src/backup.ts';
import { resetOrganizationsForTests, restoreOrganizationsSnapshotToMemory } from '../src/organizations.ts';
import { db } from '../src/store.ts';

test('normalizes leased scheduled messages before either memory or PostgreSQL restore', () => {
  const snapshot = {
    users: [],
    chats: [],
    messages: [],
    seq: {},
    scheduledMessages: [
      [41, {
        id: 41,
        chat_id: 7,
        sender_id: 3,
        body: 'Recover after restore',
        reply_to: null,
        send_at: '2027-01-01T10:00:00.000Z',
        status: 'processing',
        error: null,
        sent_message_id: null,
        claim_token: 'stale-claim',
        lease_until: '2027-01-01T10:02:00.000Z',
        attempts: 4,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:00:00.000Z',
      }],
      [42, {
        id: 42,
        chat_id: 7,
        sender_id: 3,
        body: 'Pending message',
        reply_to: null,
        send_at: '2027-01-01T11:00:00.000Z',
        status: 'pending',
        error: null,
        sent_message_id: null,
        claim_token: null,
        lease_until: null,
        attempts: -1,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:00:00.000Z',
      }],
    ],
  };

  restoreStoreSnapshot(snapshot);
  const processing = db.scheduledMessages.get(41);
  const pending = db.scheduledMessages.get(42);

  assert.equal(processing?.status, 'pending');
  assert.equal(processing?.claim_token, null);
  assert.equal(processing?.lease_until, null);
  assert.equal(processing?.attempts, 4);

  assert.equal(pending?.status, 'pending');
  assert.equal(pending?.claim_token, null);
  assert.equal(pending?.lease_until, null);
  assert.equal(pending?.attempts, 0);
});


test('synchronous memory snapshots include organization records', () => {
  restoreOrganizationsSnapshotToMemory({
    organizations: [{
      id: 901, slug: 'sync-backup-org', name: 'Sync Backup Org', description: null, owner_id: 1,
      storage_quota_mb: 128, retention_days: 30,
      created_at: '2026-12-22T00:00:00.000Z', updated_at: '2026-12-22T00:00:00.000Z',
    }],
    members: [{ organization_id: 901, user_id: 1, role: 'owner', joined_at: '2026-12-22T00:00:00.000Z' }],
    workspaces: [],
    audit: [],
  });

  const snapshot = exportStoreSnapshot({ includeExternalFileData: false });
  assert.equal(snapshot.organizations?.organizations[0]?.slug, 'sync-backup-org');
  assert.equal(snapshot.organizations?.members[0]?.role, 'owner');
  resetOrganizationsForTests();
});
