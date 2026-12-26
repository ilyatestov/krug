import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { isDatabaseConfigured, pool } from '../src/db/index.ts';
import { runPendingMigrations } from '../src/db/migrate.ts';
import {
  addWorkspaceMemberInPostgres,
  WorkspaceRepositoryActionError,
  updateWorkspaceInPostgres,
  createWorkspaceInPostgres,
  deleteWorkspaceInPostgres,
  exportWorkspacesSnapshotFromPostgres,
  getWorkspaceDetailFromPostgres,
  getWorkspaceRoleFromPostgres,
  joinWorkspaceByInviteInPostgres,
  linkChatToWorkspaceInPostgres,
  listWorkspaceSummariesFromPostgres,
  removeWorkspaceMemberInPostgres,
  unlinkChatFromWorkspaceInPostgres,
} from '../src/db/workspaceRepository.ts';

const enabled = process.env['KRUG_RUN_POSTGRES_INTEGRATION_TESTS'] === '1' && isDatabaseConfigured();
const createdWorkspaceIds: number[] = [];
const createdChatIds: number[] = [];
const createdUserIds: number[] = [];

describe('PostgreSQL workspace persistence', { skip: !enabled }, () => {
  after(async () => {
    for (const workspaceId of createdWorkspaceIds) {
      await pool.query('DELETE FROM public.workspaces WHERE id = $1', [workspaceId]);
    }
    for (const chatId of createdChatIds) {
      await pool.query('DELETE FROM public.chats WHERE id = $1', [chatId]);
    }
    for (const userId of createdUserIds) {
      await pool.query('DELETE FROM public.users WHERE id = $1', [userId]);
    }
    await pool.end();
  });

  it('persists workspace CRUD, transactional owner membership, invite joins, and chat links', async () => {
    await runPendingMigrations();
    const suffix = randomUUID().replace(/-/g, '');
    const userRows = await pool.query(
      `INSERT INTO public.users (username, password_hash, salt)
       VALUES ($1, $2, $3), ($4, $2, $3), ($5, $2, $3), ($6, $2, $3)
       RETURNING id, username`,
      [`ws_owner_${suffix}`, 'integration-test-hash', 'integration-test-salt',
       `ws_member_${suffix}`, `ws_admin_${suffix}`, `ws_outsider_${suffix}`]
    );
    const ownerId = Number(userRows.rows.find((row) => row.username === `ws_owner_${suffix}`)?.id);
    const memberId = Number(userRows.rows.find((row) => row.username === `ws_member_${suffix}`)?.id);
    const adminId = Number(userRows.rows.find((row) => row.username === `ws_admin_${suffix}`)?.id);
    const outsiderId = Number(userRows.rows.find((row) => row.username === `ws_outsider_${suffix}`)?.id);
    createdUserIds.push(ownerId, memberId, adminId, outsiderId);

    const now = new Date().toISOString();
    const inviteCode = `ws_${suffix}`;
    const workspaceId = await createWorkspaceInPostgres({
      name: 'Workspace integration test',
      description: 'PostgreSQL persistence',
      color: '#2563eb',
      ownerId,
      inviteCode,
      now,
    });
    createdWorkspaceIds.push(workspaceId);
    assert.equal(await getWorkspaceRoleFromPostgres(workspaceId, ownerId), 'owner');

    const joined = await Promise.all([
      joinWorkspaceByInviteInPostgres(inviteCode, memberId, now),
      joinWorkspaceByInviteInPostgres(inviteCode, memberId, now),
    ]);
    assert.deepEqual(joined, [
      { workspaceId, joined: true },
      { workspaceId, joined: false },
    ]);
    assert.equal(await getWorkspaceRoleFromPostgres(workspaceId, memberId), 'member');
    assert.equal((await getWorkspaceDetailFromPostgres(workspaceId, memberId))?.invite_code, undefined);
    assert.equal((await getWorkspaceDetailFromPostgres(workspaceId, ownerId))?.invite_code, inviteCode);
    await assert.rejects(
      getWorkspaceDetailFromPostgres(workspaceId, outsiderId),
      (error: unknown) => error instanceof WorkspaceRepositoryActionError && error.statusCode === 403
    );

    // A revocation racing the detail read must be observed before any member/chat
    // metadata is returned. The detail loader waits on the membership row lock.
    const revocationClient = await pool.connect();
    await revocationClient.query('BEGIN');
    await revocationClient.query(
      'SELECT user_id FROM public.workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR UPDATE',
      [workspaceId, memberId]
    );
    const detailDuringRevocation = getWorkspaceDetailFromPostgres(workspaceId, memberId);
    // Wait until PostgreSQL confirms the detail query is blocked on the membership
    // row lock. This proves the revocation/read interleaving instead of relying on
    // a scheduler-sensitive sleep.
    const waitDeadline = Date.now() + 5000;
    let observedLockWait = false;
    while (Date.now() < waitDeadline) {
      const activity = await pool.query(
        `SELECT wait_event_type
         FROM pg_stat_activity
         WHERE datname = current_database()
           AND query LIKE '%workspace_detail_acl_wait%'
           AND wait_event_type = 'Lock'`
      );
      if (activity.rowCount > 0) {
        observedLockWait = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!observedLockWait) {
      await revocationClient.query('ROLLBACK');
      revocationClient.release();
      await detailDuringRevocation.catch(() => undefined);
      assert.fail('detail query did not reach the membership lock wait within 5 seconds');
    }
    await revocationClient.query(
      'DELETE FROM public.workspace_members WHERE workspace_id = $1 AND user_id = $2',
      [workspaceId, memberId]
    );
    await revocationClient.query('COMMIT');
    revocationClient.release();
    await assert.rejects(
      detailDuringRevocation,
      (error: unknown) => error instanceof WorkspaceRepositoryActionError && error.statusCode === 403
    );
    await pool.query(
      `INSERT INTO public.workspace_members (workspace_id, user_id, role, joined_at)
       VALUES ($1, $2, 'member', $3) ON CONFLICT (workspace_id, user_id) DO NOTHING`,
      [workspaceId, memberId, now]
    );

    const added = await addWorkspaceMemberInPostgres({
      workspaceId, actorUserId: ownerId, userId: adminId, role: 'admin', now,
    });
    assert.deepEqual(added, { userId: adminId, found: true });
    assert.equal(await getWorkspaceRoleFromPostgres(workspaceId, adminId), 'admin');
    await assert.rejects(
      updateWorkspaceInPostgres({ workspaceId, actorUserId: memberId, name: 'Unauthorized', now }),
      (error: unknown) => error instanceof WorkspaceRepositoryActionError && error.statusCode === 403
    );
    assert.equal(await updateWorkspaceInPostgres({ workspaceId, actorUserId: ownerId, name: 'Updated by owner', now }), true);
    await assert.rejects(
      addWorkspaceMemberInPostgres({ workspaceId, actorUserId: memberId, userId: adminId, role: 'member', now }),
      (error: unknown) => error instanceof WorkspaceRepositoryActionError && error.statusCode === 403
    );
    await assert.rejects(
      deleteWorkspaceInPostgres(workspaceId, memberId),
      (error: unknown) => error instanceof WorkspaceRepositoryActionError && error.statusCode === 403
    );



    const chatResult = await pool.query(
      'INSERT INTO public.chats (created_by, title) VALUES ($1, $2) RETURNING id',
      [ownerId, 'Workspace persistence chat']
    );
    const chatId = Number(chatResult.rows[0].id);
    createdChatIds.push(chatId);
    await pool.query(
      'INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, $3)',
      [chatId, ownerId, 'owner']
    );

    assert.equal(await linkChatToWorkspaceInPostgres({ workspaceId, chatId, userId: ownerId, actorUserId: ownerId, now }), 'linked');
    const detail = await getWorkspaceDetailFromPostgres(workspaceId, ownerId);
    assert.equal(detail?.member_count, 3);
    assert.deepEqual(detail?.chat_ids, [chatId]);
    assert.equal(detail?.chats[0]?.is_member, true);
    assert.equal((await listWorkspaceSummariesFromPostgres(memberId)).length, 1);
    const backup = await exportWorkspacesSnapshotFromPostgres();
    assert.ok(backup.workspaces.some(([id]) => id === workspaceId));
    assert.equal(backup.workspaceMembers.find(([id]) => id === workspaceId)?.[1].length, 3);
    assert.deepEqual(backup.workspaceChats.find(([id]) => id === workspaceId)?.[1].map((item) => item.chat_id), [chatId]);

    assert.equal(await unlinkChatFromWorkspaceInPostgres(workspaceId, chatId, ownerId, now), true);
    assert.equal(await removeWorkspaceMemberInPostgres(workspaceId, adminId, ownerId, now), 'admin');
    assert.equal(await getWorkspaceRoleFromPostgres(workspaceId, adminId), null);

    const removedUsers = await deleteWorkspaceInPostgres(workspaceId, ownerId);
    assert.deepEqual(new Set(removedUsers), new Set([ownerId, memberId]));
    const remaining = await pool.query('SELECT user_id FROM public.workspace_members WHERE workspace_id = $1', [workspaceId]);
    assert.equal(remaining.rowCount, 0);
  });

  it('rolls back workspace creation if owner membership cannot be inserted', async () => {
    await runPendingMigrations();
    const inviteCode = `ws_rollback_${randomUUID().replace(/-/g, '')}`;
    await assert.rejects(() => createWorkspaceInPostgres({
      name: 'Must rollback',
      description: null,
      color: '#2563eb',
      ownerId: 2147483000,
      inviteCode,
      now: new Date().toISOString(),
    }));
    const result = await pool.query('SELECT id FROM public.workspaces WHERE invite_code = $1', [inviteCode]);
    assert.equal(result.rowCount, 0);
  });
});
