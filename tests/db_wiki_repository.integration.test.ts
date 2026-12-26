import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { isDatabaseConfigured, pool } from '../src/db/index.ts';
import { runPendingMigrations } from '../src/db/migrate.ts';
import { createWorkspaceInPostgres } from '../src/db/workspaceRepository.ts';
import {
  createWikiPageInPostgres,
  deleteWikiPageFromPostgres,
  getWikiPageFromPostgres,
  listWikiPagesFromPostgres,
  listWikiRevisionsFromPostgres,
  restoreWikiRevisionInPostgres,
  updateWikiPageInPostgres,
  WikiRepositoryActionError,
} from '../src/db/wikiRepository.ts';

const enabled = process.env['KRUG_RUN_POSTGRES_INTEGRATION_TESTS'] === '1' && isDatabaseConfigured();
const createdWorkspaceIds: number[] = [];
const createdUserIds: number[] = [];

describe('PostgreSQL Wiki repository', { skip: !enabled }, () => {
  after(async () => {
    for (const workspaceId of createdWorkspaceIds) {
      await pool.query('DELETE FROM public.workspaces WHERE id = $1', [workspaceId]);
    }
    for (const userId of createdUserIds) {
      await pool.query('DELETE FROM public.users WHERE id = $1', [userId]);
    }
    await pool.end();
  });

  it('persists pages and revisions and rejects cross-workspace parents and cycles', async () => {
    await runPendingMigrations();
    const suffix = randomUUID().replace(/-/g, '');
    const user = await pool.query(
      'INSERT INTO public.users (username, password_hash, salt) VALUES ($1, $2, $3) RETURNING id',
      [`wiki_it_${suffix}`, 'integration-test-hash', 'integration-test-salt']
    );
    const userId = Number(user.rows[0].id);
    createdUserIds.push(userId);
    const now = new Date().toISOString();
    const workspaceA = await createWorkspaceInPostgres({
      name: 'Wiki repository A', description: null, color: '#2563eb',
      ownerId: userId, inviteCode: `wiki_a_${suffix}`, now,
    });
    const workspaceB = await createWorkspaceInPostgres({
      name: 'Wiki repository B', description: null, color: '#7c3aed',
      ownerId: userId, inviteCode: `wiki_b_${suffix}`, now,
    });
    createdWorkspaceIds.push(workspaceA, workspaceB);

    const root = await createWikiPageInPostgres({
      workspaceId: workspaceA, parentId: null, title: 'Root', content: 'v1',
      linkedChatIds: [], linkedTaskIds: [], actorUserId: userId, now,
    });
    const child = await createWikiPageInPostgres({
      workspaceId: workspaceA, parentId: root.id, title: 'Child', content: 'child',
      linkedChatIds: [], linkedTaskIds: [], actorUserId: userId, now,
    });
    const foreignParent = await createWikiPageInPostgres({
      workspaceId: workspaceB, parentId: null, title: 'Foreign', content: 'private',
      linkedChatIds: [], linkedTaskIds: [], actorUserId: userId, now,
    });

    await assert.rejects(
      createWikiPageInPostgres({
        workspaceId: workspaceA, parentId: foreignParent.id, title: 'Invalid', content: '',
        linkedChatIds: [], linkedTaskIds: [], actorUserId: userId, now,
      }),
      (error: unknown) => error instanceof WikiRepositoryActionError && error.statusCode === 400
    );
    await assert.rejects(
      updateWikiPageInPostgres({
        workspaceId: workspaceA, pageId: root.id, actorUserId: userId,
        title: 'Root', content: 'v2', parentId: child.id,
        linkedChatIds: [], linkedTaskIds: [], now,
      }),
      (error: unknown) => error instanceof WikiRepositoryActionError && error.statusCode === 400
    );

    const updated = await updateWikiPageInPostgres({
      workspaceId: workspaceA, pageId: root.id, actorUserId: userId,
      title: 'Root updated', content: 'v2', parentId: null,
      linkedChatIds: [1, 1, -2], linkedTaskIds: [], now,
    });
    assert.equal(updated?.version, 2);
    assert.deepEqual(updated?.linked_chat_ids, [1]);
    assert.equal((await getWikiPageFromPostgres(workspaceA, root.id, userId))?.content, 'v2');

    const revisions = await listWikiRevisionsFromPostgres(workspaceA, root.id, userId);
    assert.equal(revisions?.length, 2);
    assert.equal(revisions?.[0]?.version, 2);
    const restored = await restoreWikiRevisionInPostgres({
      workspaceId: workspaceA, pageId: root.id,
      revisionId: revisions![1]!.id, actorUserId: userId, now,
    });
    assert.equal(restored?.content, 'v1');
    assert.equal(restored?.version, 3);

    assert.equal(await deleteWikiPageFromPostgres(workspaceA, root.id, userId), true);
    assert.equal((await getWikiPageFromPostgres(workspaceA, root.id, userId)), null);
    const remaining = await listWikiPagesFromPostgres(workspaceA, userId);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.parent_id, null);
    assert.equal(await deleteWikiPageFromPostgres(workspaceA, root.id, userId), false);
    assert.equal(await listWikiRevisionsFromPostgres(workspaceA, root.id, userId), null);
  });

  it('retains only the newest fifty revisions per page', async () => {
    await runPendingMigrations();
    const suffix = randomUUID().replace(/-/g, '');
    const user = await pool.query(
      'INSERT INTO public.users (username, password_hash, salt) VALUES ($1, $2, $3) RETURNING id',
      [`wiki_retention_${suffix}`, 'integration-test-hash', 'integration-test-salt']
    );
    const userId = Number(user.rows[0].id);
    createdUserIds.push(userId);
    const now = new Date().toISOString();
    const workspaceId = await createWorkspaceInPostgres({
      name: 'Wiki retention', description: null, color: '#2563eb',
      ownerId: userId, inviteCode: `wiki_retention_${suffix}`, now,
    });
    createdWorkspaceIds.push(workspaceId);
    let page = await createWikiPageInPostgres({
      workspaceId, parentId: null, title: 'Retention', content: '0',
      linkedChatIds: [], linkedTaskIds: [], actorUserId: userId, now,
    });
    for (let version = 1; version <= 51; version += 1) {
      page = (await updateWikiPageInPostgres({
        workspaceId, pageId: page.id, actorUserId: userId,
        title: 'Retention', content: String(version), parentId: null,
        linkedChatIds: [], linkedTaskIds: [], now,
      }))!;
    }
    const revisions = await listWikiRevisionsFromPostgres(workspaceId, page.id, userId);
    assert.equal(revisions?.length, 50);
    assert.equal(revisions?.[0]?.version, 52);
    assert.equal(revisions?.at(-1)?.version, 3);
  });
  it('revalidates Wiki actor ACL transactionally and serializes membership revocation races', async () => {
    await runPendingMigrations();
    const suffix = randomUUID().replace(/-/g, '');
    const users = await pool.query(
      `INSERT INTO public.users (username, password_hash, salt)
       VALUES ($1, $2, $3), ($4, $2, $3), ($5, $2, $3) RETURNING id, username`,
      [`wiki_acl_owner_${suffix}`, 'integration-test-hash', 'integration-test-salt',
       `wiki_acl_member_${suffix}`, `wiki_acl_outsider_${suffix}`]
    );
    const ownerId = Number(users.rows.find((row) => row.username === `wiki_acl_owner_${suffix}`)?.id);
    const memberId = Number(users.rows.find((row) => row.username === `wiki_acl_member_${suffix}`)?.id);
    const outsiderId = Number(users.rows.find((row) => row.username === `wiki_acl_outsider_${suffix}`)?.id);
    createdUserIds.push(ownerId, memberId, outsiderId);
    const now = new Date().toISOString();
    const workspaceId = await createWorkspaceInPostgres({
      name: 'Wiki ACL race', description: null, color: '#2563eb', ownerId, inviteCode: `wiki_acl_${suffix}`, now,
    });
    createdWorkspaceIds.push(workspaceId);
    await pool.query(\`INSERT INTO public.workspace_members (workspace_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)\`, [workspaceId, memberId, now]);
    const page = await createWikiPageInPostgres({
      workspaceId, parentId: null, title: 'Private page', content: 'secret', linkedChatIds: [], linkedTaskIds: [], actorUserId: ownerId, now,
    });
    const revisions = await listWikiRevisionsFromPostgres(workspaceId, page.id, ownerId);
    const revisionId = revisions?.[0]?.id;
    assert.ok(revisionId);
    const denied = (error: unknown) => error instanceof WikiRepositoryActionError && error.statusCode === 403;
    await assert.rejects(listWikiPagesFromPostgres(workspaceId, outsiderId), denied);
    await assert.rejects(getWikiPageFromPostgres(workspaceId, page.id, outsiderId), denied);
    await assert.rejects(listWikiRevisionsFromPostgres(workspaceId, page.id, outsiderId), denied);
    await assert.rejects(createWikiPageInPostgres({workspaceId,parentId:null,title:'Denied',content:'',linkedChatIds:[],linkedTaskIds:[],actorUserId:outsiderId,now}), denied);
    await assert.rejects(updateWikiPageInPostgres({workspaceId,pageId:page.id,actorUserId:outsiderId,title:page.title,content:page.content,parentId:null,linkedChatIds:[],linkedTaskIds:[],now}), denied);
    await assert.rejects(restoreWikiRevisionInPostgres({workspaceId,pageId:page.id,revisionId:revisionId!,actorUserId:outsiderId,now}), denied);
    await assert.rejects(deleteWikiPageFromPostgres(workspaceId,page.id,memberId), denied);
    await pool.query('UPDATE public.users SET is_active = 0 WHERE id = $1', [memberId]);
    await assert.rejects(listWikiPagesFromPostgres(workspaceId, memberId), denied);
    await pool.query('UPDATE public.users SET is_active = 1 WHERE id = $1', [memberId]);

    const assertRevocationRace = async (operation: () => Promise<unknown>) => {
      const revocationClient = await pool.connect();
      await revocationClient.query('BEGIN');
      await revocationClient.query('SELECT id FROM public.workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
      const pending = operation();
      const deadline = Date.now() + 5000;
      let observed = false;
      while (Date.now() < deadline) {
        const activity = await pool.query(`SELECT wait_event_type FROM pg_stat_activity WHERE datname = current_database() AND query LIKE '%wiki_acl_workspace_lock%' AND wait_event_type = 'Lock'`);
        if (activity.rowCount > 0) { observed = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (!observed) {
        await revocationClient.query('ROLLBACK'); revocationClient.release();
        await pending.catch(() => undefined);
        assert.fail('Wiki operation did not reach the workspace lock wait within 5 seconds');
      }
      await revocationClient.query('DELETE FROM public.workspace_members WHERE workspace_id = $1 AND user_id = $2', [workspaceId, memberId]);
      await revocationClient.query('COMMIT'); revocationClient.release();
      await assert.rejects(pending, denied);
      await pool.query(`INSERT INTO public.workspace_members (workspace_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3) ON CONFLICT (workspace_id, user_id) DO NOTHING`, [workspaceId, memberId, now]);
    };
    await assertRevocationRace(() => listWikiPagesFromPostgres(workspaceId, memberId));
    await assertRevocationRace(() => createWikiPageInPostgres({workspaceId,parentId:null,title:'Revoked during create',content:'',linkedChatIds:[],linkedTaskIds:[],actorUserId:memberId,now}));
    assert.equal(await deleteWikiPageFromPostgres(workspaceId, page.id, ownerId), true);
  });

});
