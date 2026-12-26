import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import {
  encryptBackupEnvelope,
  exportStoreSnapshotAsync,
  restoreStoreSnapshotAsync,
  prepareSnapshotForRestore,
} from '../src/backup.ts';
import { setBackupRestoreClientFactoryForTests, type PgClientLike } from '../src/db/backupRestore.ts';
import { isDatabaseConfigured, pool } from '../src/db/index.ts';
import { runPendingMigrations } from '../src/db/migrate.ts';
import {
  createChatTaskInPostgres,
  listChatTasksFromPostgres,
} from '../src/db/taskRepository.ts';
import {
  createWikiPageInPostgres,
  listWikiPagesFromPostgres,
  updateWikiPageInPostgres,
} from '../src/db/wikiRepository.ts';
import {
  createWorkspaceInPostgres,
  getWorkspaceDetailFromPostgres,
  getWorkspaceRoleFromPostgres,
  linkChatToWorkspaceInPostgres,
} from '../src/db/workspaceRepository.ts';
import {
  createOrganizationInPostgres,
  getOrganizationFromPostgres,
  getOrganizationRoleFromPostgres,
  getOrganizationWorkspacesFromPostgres,
  linkWorkspaceToOrganizationInPostgres,
  listOrganizationAuditFromPostgres,
} from '../src/db/organizationRepository.ts';
import { encryptBuffer } from '../src/fileService.ts';
import { clearMemoryObjects, putEncryptedObject } from '../src/storage.ts';
import { db, nowIso, rebuildIndexes, resetStore } from '../src/store.ts';

const enabled = process.env['KRUG_RUN_POSTGRES_INTEGRATION_TESTS'] === '1' && isDatabaseConfigured();

describe('PostgreSQL transactional backup restore & restart visibility', { skip: !enabled }, () => {
  const prevKey = process.env['KRUG_FILE_ENCRYPTION_KEY'];
  const prevDbTests = process.env['KRUG_ENABLE_DB_TESTS'];
  const prevStorageDriver = process.env['KRUG_STORAGE_DRIVER'];

  after(async () => {
    setBackupRestoreClientFactoryForTests(null);
    if (prevKey === undefined) delete process.env['KRUG_FILE_ENCRYPTION_KEY'];
    else process.env['KRUG_FILE_ENCRYPTION_KEY'] = prevKey;
    if (prevDbTests === undefined) delete process.env['KRUG_ENABLE_DB_TESTS'];
    else process.env['KRUG_ENABLE_DB_TESTS'] = prevDbTests;
    if (prevStorageDriver === undefined) delete process.env['KRUG_STORAGE_DRIVER'];
    else process.env['KRUG_STORAGE_DRIVER'] = prevStorageDriver;
    clearMemoryObjects();
    await pool.end();
  });

  it('replaces an already populated DB atomically, keeps sequences ahead, and rolls back on failure', async () => {
    process.env['KRUG_FILE_ENCRYPTION_KEY'] = 'pg-it-backup-restore-key-32-bytes-long!!';
    process.env['KRUG_ENABLE_DB_TESTS'] = '1';
    await runPendingMigrations();

    const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
    const now = nowIso();

    // Seed live PostgreSQL dataset
    const userRes = await pool.query(
      'INSERT INTO public.users (username, password_hash, salt, role) VALUES ($1, $2, $3, $4) RETURNING id',
      [`br_owner_${suffix}`, 'hash', 'salt', 'admin']
    );
    const userId = Number(userRes.rows[0].id);

    const chatRes = await pool.query(
      'INSERT INTO public.chats (created_by, title, kind) VALUES ($1, $2, $3) RETURNING id',
      [userId, 'Backup Restore Chat', 'group']
    );
    const chatId = Number(chatRes.rows[0].id);
    await pool.query(
      'INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, $3)',
      [chatId, userId, 'owner']
    );

    const scheduledRes = await pool.query(
      `INSERT INTO public.scheduled_messages
        (chat_id, sender_id, body, send_at, status, claim_token, lease_until, attempts, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'processing', $5, $6, 3, $7, $7)
       RETURNING id`,
      [
        chatId,
        userId,
        'Recover this leased message after restore',
        new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        randomUUID(),
        new Date(Date.now() + 2 * 60 * 1000).toISOString(),
        now,
      ]
    );
    const scheduledId = Number(scheduledRes.rows[0].id);

    const task = await createChatTaskInPostgres({
      chatId,
      title: 'Saved task in snapshot',
      createdBy: userId,
      assigneeId: userId,
      dueDate: '2028-02-29',
      now,
    });
    const wsId = await createWorkspaceInPostgres({
      name: 'Snapshot Workspace',
      description: 'Restored atomically',
      color: '#2563eb',
      ownerId: userId,
      inviteCode: `br_${suffix}`,
      now,
    });
    await linkChatToWorkspaceInPostgres({ workspaceId: wsId, chatId, userId, now });
    const wikiRoot = await createWikiPageInPostgres({
      workspaceId: wsId, parentId: null, title: 'Backup Wiki Root', content: 'Original Wiki content',
      linkedChatIds: [chatId], linkedTaskIds: [task.id], actorUserId: userId, now,
    });
    const wikiChild = await createWikiPageInPostgres({
      workspaceId: wsId, parentId: wikiRoot.id, title: 'Backup Wiki Child', content: 'Nested Wiki content',
      linkedChatIds: [], linkedTaskIds: [], actorUserId: userId, now,
    });
    await updateWikiPageInPostgres({
      workspaceId: wsId, pageId: wikiRoot.id, actorUserId: userId,
      title: 'Backup Wiki Root v2', content: 'Updated Wiki content', parentId: null,
      linkedChatIds: [chatId], linkedTaskIds: [task.id], now,
    });
    const organization = await createOrganizationInPostgres({
      slug: `backup-org-${suffix}`,
      name: 'Backup Organization',
      description: 'Organization snapshot',
      ownerId: userId,
      storageQuotaMb: 128,
      retentionDays: 45,
      now,
    });
    await linkWorkspaceToOrganizationInPostgres({
      organizationId: organization.id, workspaceId: wsId, actorUserId: userId, now,
    });

    // Build snapshot mirroring the live PG user/chat plus DB-backed tasks/workspaces
    resetStore();
    db.users.set(userId, {
      id: userId,
      username: `br_owner_${suffix}`,
      password_hash: 'hash',
      salt: 'salt',
      role: 'admin',
      display_name: null,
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
    db.chats.set(chatId, {
      id: chatId,
      kind: 'group',
      title: 'Backup Restore Chat',
      description: null,
      topic: null,
      is_private: 0,
      is_archived: 0,
      created_by: userId,
      created_at: now,
      updated_at: now,
    });
    db.chatMembers.push({
      chat_id: chatId,
      user_id: userId,
      role: 'owner',
      joined_at: now,
      last_read_at: null,
    });
    db.seq.user = userId;
    db.seq.chat = chatId;
    rebuildIndexes();

    const snapshot = await exportStoreSnapshotAsync({ includeExternalFileData: false });
    assert.ok(snapshot.wikiPages?.some(([id, page]) =>
      id === wikiRoot.id && page.title === 'Backup Wiki Root v2' && page.parent_id === null
    ));
    assert.ok(snapshot.wikiPages?.some(([id, page]) =>
      id === wikiChild.id && page.parent_id === wikiRoot.id
    ));
    assert.equal(snapshot.wikiRevisions?.find(([pageId]) => pageId === wikiRoot.id)?.[1].length, 2);
    snapshot.wikiPages?.reverse();
    const legacySnapshot = { ...snapshot, wikiPages: undefined, wikiRevisions: undefined };
    const legacyPrepared = prepareSnapshotForRestore(legacySnapshot);
    assert.deepEqual(legacyPrepared.wikiPages, []);
    assert.deepEqual(legacyPrepared.wikiRevisions, []);
    const cyclicWikiSnapshot = {
      ...snapshot,
      wikiPages: snapshot.wikiPages?.map(([id, page]) => [id, {
        ...page,
        parent_id: id === wikiRoot.id ? wikiChild.id : id === wikiChild.id ? wikiRoot.id : null,
      }] as [number, typeof page]),
    };
    assert.throws(() => prepareSnapshotForRestore(cyclicWikiSnapshot), /цикл/i);
    await assert.rejects(restoreStoreSnapshotAsync(cyclicWikiSnapshot), /цикл/i);
    assert.deepEqual(
      (await listWikiPagesFromPostgres(wsId, userId)).map((page) => page.id).sort((a, b) => a - b),
      [wikiRoot.id, wikiChild.id].sort((a, b) => a - b)
    );
    assert.ok(snapshot.scheduledMessages?.some(([id, record]) => id === scheduledId && record.status === 'processing'));
    assert.equal(snapshot.organizations?.organizations.some((item) => item.id === organization.id), true);
    assert.equal(snapshot.organizations?.members.some((item) =>
      item.organization_id === organization.id && item.user_id === userId && item.role === 'owner'), true);
    assert.equal(snapshot.organizations?.workspaces.some((item) =>
      item.organization_id === organization.id && item.workspace_id === wsId), true);
    const extraOrganization = await createOrganizationInPostgres({
      slug: `post-snapshot-${suffix}`,
      name: 'Post Snapshot Organization',
      description: null,
      ownerId: userId,
      storageQuotaMb: 64,
      retentionDays: 0,
      now,
    });
    const extraOrganizationAudit = await listOrganizationAuditFromPostgres(extraOrganization.id, 10);
    const extraOrganizationAuditId = Math.max(...extraOrganizationAudit.map((entry) => entry.id));

    // Include a valid encrypted external object and verify restore checks its contents, not just existence.
    process.env['KRUG_STORAGE_DRIVER'] = 'memory';
    const fileIdResult = await pool.query(
      "SELECT nextval(pg_get_serial_sequence('public.files', 'id')) AS id"
    );
    const fileId = Number(fileIdResult.rows[0]?.id);
    const filePlaintext = Buffer.from('external backup file integrity check');
    const fileChecksum = createHash('sha256').update(filePlaintext).digest('hex');
    const encryptedFile = encryptBuffer(filePlaintext, 'v1');
    const storageKey = `file_${fileId}_${fileChecksum.slice(0, 12)}.enc`;
    await putEncryptedObject(storageKey, encryptedFile.encrypted);
    snapshot.files.push([fileId, {
      id: fileId,
      uploader_id: userId,
      chat_id: chatId,
      filename: 'backup-integrity.txt',
      mime_type: 'text/plain',
      size: filePlaintext.length,
      stored_size: encryptedFile.encrypted.length,
      compressed: false,
      encrypted: true,
      key_id: encryptedFile.keyId,
      iv_b64: encryptedFile.iv.toString('base64'),
      auth_tag_b64: encryptedFile.authTag.toString('base64'),
      checksum: fileChecksum,
      scan_status: 'clean',
      data_b64: '',
      external_storage: true,
      created_at: now,
      expires_at: null,
    }]);
    snapshot.seq.file = fileId;

    // Simulate an older/partially damaged backup that omitted the workspace owner relation.
    const ownerMemberships = snapshot.workspaceMembers?.find(([id]) => id === wsId);
    assert.ok(ownerMemberships);
    ownerMemberships[1] = ownerMemberships[1].filter((member) => member.user_id !== userId);
    const envelope = encryptBackupEnvelope(snapshot);

    // Add extra post-snapshot records that must be overwritten by restore
    const extraTask = await createChatTaskInPostgres({
      chatId,
      title: 'Post-snapshot task to discard',
      createdBy: userId,
      assigneeId: null,
      dueDate: null,
      now,
    });
    assert.ok(extraTask.id > task.id);
    const wikiPageAfterSnapshot = await createWikiPageInPostgres({
      workspaceId: wsId, parentId: null, title: 'Must disappear after restore',
      content: 'Post-snapshot Wiki row', linkedChatIds: [], linkedTaskIds: [], actorUserId: userId, now,
    });

    // Execute transactional restore into the already populated database
    const restored = await restoreStoreSnapshotAsync(envelope);
    assert.equal(restored.restored_backend, 'postgres');
    // This backup intentionally omits the workspace owner membership. Verify restored
    // Wiki rows directly: guarded repository reads must correctly deny this actor.
    const restoredWikiPages = await pool.query(
      'SELECT id, parent_id, title FROM public.wiki_pages WHERE workspace_id = $1 ORDER BY id',
      [wsId]
    );
    assert.deepEqual(restoredWikiPages.rows.map((page) => Number(page.id)).sort((a, b) => a - b), [wikiRoot.id, wikiChild.id].sort((a, b) => a - b));
    assert.equal(restoredWikiPages.rows.find((page) => Number(page.id) === wikiRoot.id)?.title, 'Backup Wiki Root v2');
    assert.equal(Number(restoredWikiPages.rows.find((page) => Number(page.id) === wikiChild.id)?.parent_id), wikiRoot.id);
    assert.equal(restoredWikiPages.rows.some((page) => Number(page.id) === wikiPageAfterSnapshot.id), false);
    const restoredWikiRevisions = await pool.query(
      'SELECT version FROM public.wiki_revisions WHERE page_id = $1 ORDER BY version DESC, id DESC',
      [wikiRoot.id]
    );
    assert.equal(restoredWikiRevisions.rows.length, 2);
    assert.deepEqual(restoredWikiRevisions.rows.map((revision) => Number(revision.version)), [2, 1]);
    const restoredScheduled = await pool.query(
      'SELECT status, claim_token, lease_until, attempts FROM public.scheduled_messages WHERE id = $1',
      [scheduledId]
    );
    assert.equal(restoredScheduled.rows[0]?.status, 'pending');
    assert.equal(restoredScheduled.rows[0]?.claim_token, null);
    assert.equal(restoredScheduled.rows[0]?.lease_until, null);
    assert.equal(Number(restoredScheduled.rows[0]?.attempts), 3);

    const restoredOrganization = await getOrganizationFromPostgres(organization.id);
    assert.equal(restoredOrganization?.slug, organization.slug);
    assert.equal(await getOrganizationRoleFromPostgres(organization.id, userId), 'owner');
    assert.deepEqual(
      (await getOrganizationWorkspacesFromPostgres(organization.id)).map((workspace) => workspace.id),
      [wsId]
    );
    const restoredOrganizationAudit = await listOrganizationAuditFromPostgres(organization.id, 20);
    assert.ok(restoredOrganizationAudit.some((entry) => entry.action === 'org_created'));
    assert.ok(restoredOrganizationAudit.some((entry) => entry.action === 'org_workspace_linked'));
    assert.equal(await getOrganizationFromPostgres(extraOrganization.id), null);

    // Simulate process restart / second instance clearing local memory
    resetStore();
    const afterTasks = await listChatTasksFromPostgres(chatId);
    assert.deepEqual(afterTasks.tasks.map((t) => t.id), [task.id]);
    assert.equal(afterTasks.tasks[0]?.title, 'Saved task in snapshot');

    const afterWs = await getWorkspaceDetailFromPostgres(wsId, userId);
    assert.equal(afterWs?.name, 'Snapshot Workspace');
    assert.deepEqual(afterWs?.chat_ids, [chatId]);
    assert.equal(await getWorkspaceRoleFromPostgres(wsId, userId), 'owner');
    const restoredFile = await pool.query('SELECT checksum, storage_key FROM public.files WHERE id = $1', [fileId]);
    assert.equal(restoredFile.rows[0]?.checksum, fileChecksum);
    assert.equal(restoredFile.rows[0]?.storage_key, storageKey);

    // Corrupt the external object. Restore must fail before truncating or replacing live DB rows.
    await putEncryptedObject(storageKey, Buffer.from('tampered external object'));
    await assert.rejects(
      restoreStoreSnapshotAsync(envelope),
      (error: unknown) => error instanceof Error && error.message.includes('Внешнее содержимое файла')
    );
    const afterCorruptRestore = await listChatTasksFromPostgres(chatId);
    assert.deepEqual(afterCorruptRestore.tasks.map((item) => item.id), [task.id]);
    await putEncryptedObject(storageKey, encryptedFile.encrypted);

    // Add a row after the snapshot, then force a failure at COMMIT.
    // PostgreSQL setval() is not transactional: a failed restore must not lower
    // the sequence beneath IDs that were present before the attempted restore.
    const postRestoreTask = await createChatTaskInPostgres({
      chatId,
      title: 'Must survive failed restore',
      createdBy: userId,
      assigneeId: null,
      dueDate: null,
      now,
    });
    assert.ok(postRestoreTask.id > task.id);

    setBackupRestoreClientFactoryForTests(async () => {
      const client = await pool.connect();
      const wrapped: PgClientLike = {
        query: async (sql, values) => {
          if (sql.trim().toUpperCase() === 'COMMIT') {
            throw new Error('injected commit failure');
          }
          const result = await client.query(sql, values as unknown[]);
          return { rows: result.rows, rowCount: result.rowCount };
        },
        release: () => client.release(),
      };
      return wrapped;
    });
    try {
      await assert.rejects(
        restoreStoreSnapshotAsync(envelope),
        (error: unknown) =>
          error instanceof Error &&
          error.message.includes('транзакционного восстановления')
      );
    } finally {
      setBackupRestoreClientFactoryForTests(null);
    }

    const afterRollback = await listChatTasksFromPostgres(chatId);
    assert.deepEqual(
      afterRollback.tasks.map((item) => item.id).sort((a, b) => a - b),
      [task.id, postRestoreTask.id].sort((a, b) => a - b)
    );
    assert.equal(
      afterRollback.tasks.find((item) => item.id === postRestoreTask.id)?.title,
      'Must survive failed restore'
    );

    const wikiAfterRollback = await pool.query(
      'SELECT id, title FROM public.wiki_pages WHERE workspace_id = $1 ORDER BY id',
      [wsId]
    );
    assert.deepEqual(wikiAfterRollback.rows.map((page) => Number(page.id)).sort((a, b) => a - b), [wikiRoot.id, wikiChild.id].sort((a, b) => a - b));
    assert.equal(wikiAfterRollback.rows.find((page) => Number(page.id) === wikiRoot.id)?.title, 'Backup Wiki Root v2');
    const workspaceAfterRollback = await getWorkspaceDetailFromPostgres(wsId, userId);
    assert.equal(workspaceAfterRollback?.name, 'Snapshot Workspace');
    assert.equal((await getOrganizationFromPostgres(organization.id))?.slug, organization.slug);
    assert.equal(await getOrganizationFromPostgres(extraOrganization.id), null);

    // The failed restore must not lower the sequence and cause a duplicate ID.
    const nextTask = await createChatTaskInPostgres({
      chatId,
      title: 'Created after failed restore',
      createdBy: userId,
      assigneeId: null,
      dueDate: null,
      now,
    });
    assert.ok(nextTask.id > postRestoreTask.id);

    const nextOrganization = await createOrganizationInPostgres({
      slug: `after-restore-${suffix}`,
      name: 'After Restore Organization',
      description: null,
      ownerId: userId,
      storageQuotaMb: 32,
      retentionDays: 0,
      now,
    });
    assert.ok(nextOrganization.id > extraOrganization.id);
    const nextOrganizationAudit = await listOrganizationAuditFromPostgres(nextOrganization.id, 10);
    assert.ok(Math.max(...nextOrganizationAudit.map((entry) => entry.id)) > extraOrganizationAuditId);
  });
});
