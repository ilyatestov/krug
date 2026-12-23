import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { isDatabaseConfigured, pool } from '../src/db/index.ts';
import { runPendingMigrations } from '../src/db/migrate.ts';
import { createWorkspaceInPostgres } from '../src/db/workspaceRepository.ts';
import {
  addOrganizationMemberInPostgres,
  createOrganizationInPostgres,
  exportOrganizationsSnapshotFromPostgres,
  getOrganizationFromPostgres,
  getOrganizationRoleFromPostgres,
  linkWorkspaceToOrganizationInPostgres,
  listOrganizationAuditFromPostgres,
  listOrganizationsFromPostgres,
  OrganizationRepositoryActionError,
  removeOrganizationMemberInPostgres,
  transferOrganizationOwnershipInPostgres,
  unlinkWorkspaceFromOrganizationInPostgres,
} from '../src/db/organizationRepository.ts';

const enabled = process.env['KRUG_RUN_POSTGRES_INTEGRATION_TESTS'] === '1' && isDatabaseConfigured();
const organizationIds: number[] = [];
const workspaceIds: number[] = [];
const userIds: number[] = [];

describe('PostgreSQL organization persistence foundation', { skip: !enabled }, () => {
  after(async () => {
    for (const organizationId of organizationIds) {
      await pool.query('DELETE FROM public.organizations WHERE id = $1', [organizationId]);
    }
    for (const workspaceId of workspaceIds) {
      await pool.query('DELETE FROM public.workspaces WHERE id = $1', [workspaceId]);
    }
    for (const userId of userIds) {
      await pool.query('DELETE FROM public.users WHERE id = $1', [userId]);
    }
    await pool.end();
  });

  it('persists organizations, memberships, exclusive workspace links, and bounded audit history', async () => {
    await runPendingMigrations();
    const suffix = randomUUID().replace(/-/g, '');
    const users = await pool.query(
      `INSERT INTO public.users (username, password_hash, salt)
       VALUES ($1, $2, $3), ($4, $2, $3), ($5, $2, $3)
       RETURNING id, username`,
      [`org_owner_${suffix}`, 'integration-test-hash', 'integration-test-salt',
       `org_member_${suffix}`, `org_other_${suffix}`]
    );
    const ownerId = Number(users.rows.find((row) => row.username === `org_owner_${suffix}`)?.id);
    const memberId = Number(users.rows.find((row) => row.username === `org_member_${suffix}`)?.id);
    const otherId = Number(users.rows.find((row) => row.username === `org_other_${suffix}`)?.id);
    userIds.push(ownerId, memberId, otherId);

    const now = new Date().toISOString();
    const organization = await createOrganizationInPostgres({
      slug: `org-${suffix.slice(0, 24)}`,
      name: 'Persistent organization',
      description: 'PostgreSQL integration',
      ownerId,
      storageQuotaMb: 50,
      retentionDays: 30,
      now,
    });
    organizationIds.push(organization.id);
    await assert.rejects(
      createOrganizationInPostgres({
        slug: organization.slug, name: 'Duplicate slug', description: null, ownerId: otherId,
        storageQuotaMb: 50, retentionDays: 30, now,
      }),
      (error: unknown) => error instanceof OrganizationRepositoryActionError && error.statusCode === 409
    );
    assert.equal((await getOrganizationFromPostgres(organization.id))?.slug, organization.slug);
    assert.equal(await getOrganizationRoleFromPostgres(organization.id, ownerId), 'owner');
    await assert.rejects(
      removeOrganizationMemberInPostgres({
        organizationId: organization.id, actorUserId: ownerId, userId: ownerId, isSystemAdmin: true, now,
      }),
      (error: unknown) => error instanceof OrganizationRepositoryActionError && error.statusCode === 400
    );
    assert.equal(await getOrganizationRoleFromPostgres(organization.id, ownerId), 'owner');
    assert.deepEqual((await listOrganizationsFromPostgres(ownerId)).map((item) => item.id), [organization.id]);
    assert.deepEqual(await listOrganizationsFromPostgres(otherId), []);

    assert.equal(await addOrganizationMemberInPostgres({
      organizationId: organization.id, actorUserId: ownerId, userId: memberId, role: 'admin', now,
    }), true);
    assert.equal(await getOrganizationRoleFromPostgres(organization.id, memberId), 'admin');
    assert.equal(await addOrganizationMemberInPostgres({
      organizationId: organization.id, actorUserId: memberId, userId: otherId, role: 'member', now,
    }), true);
    assert.equal(await getOrganizationRoleFromPostgres(organization.id, otherId), 'member');
    await assert.rejects(
      addOrganizationMemberInPostgres({
        organizationId: organization.id, actorUserId: otherId, userId: memberId, role: 'member', now,
      }),
      (error: unknown) => error instanceof OrganizationRepositoryActionError && error.statusCode === 403
    );

    const workspaceId = await createWorkspaceInPostgres({
      name: 'Organization workspace',
      description: null,
      color: '#2563eb',
      ownerId,
      inviteCode: `orgws_${suffix}`,
      now,
    });
    workspaceIds.push(workspaceId);
    assert.equal(await linkWorkspaceToOrganizationInPostgres({
      organizationId: organization.id, workspaceId, actorUserId: ownerId, now,
    }), 'linked');
    assert.equal(await linkWorkspaceToOrganizationInPostgres({
      organizationId: organization.id, workspaceId, actorUserId: ownerId, now,
    }), 'already_linked');

    const otherOrg = await createOrganizationInPostgres({
      slug: `other-${suffix.slice(0, 23)}`,
      name: 'Other organization',
      description: null,
      ownerId: otherId,
      storageQuotaMb: 100,
      retentionDays: 0,
      now,
    });
    organizationIds.push(otherOrg.id);
    await pool.query(
      `INSERT INTO public.workspace_members (workspace_id, user_id, role, joined_at) VALUES ($1, $2, 'member', $3)`,
      [workspaceId, otherId, now]
    );
    await assert.rejects(
      linkWorkspaceToOrganizationInPostgres({
        organizationId: otherOrg.id, workspaceId, actorUserId: otherId, now,
      }),
      (error: unknown) => error instanceof OrganizationRepositoryActionError && error.statusCode === 409
    );

    const audit = await listOrganizationAuditFromPostgres(organization.id);
    assert.ok(audit.some((entry) => entry.action === 'org_created' && entry.details === `slug=${organization.slug} quota_mb=50 retention_days=30`));
    assert.ok(audit.some((entry) => entry.action === 'org_member_added'));
    assert.ok(audit.some((entry) => entry.action === 'org_workspace_linked'));
    assert.ok(audit.every((entry) => entry.organization_id === organization.id));

    const snapshot = await exportOrganizationsSnapshotFromPostgres();
    assert.ok(snapshot.organizations.some((entry) => entry.id === organization.id));
    assert.ok(snapshot.members.some((entry) => entry.organization_id === organization.id && entry.user_id === ownerId));
    assert.ok(snapshot.workspaces.some((entry) => entry.organization_id === organization.id && entry.workspace_id === workspaceId));
    assert.ok(snapshot.audit.some((entry) => entry.organization_id === organization.id));

    assert.equal(await unlinkWorkspaceFromOrganizationInPostgres({
      organizationId: organization.id, workspaceId, actorUserId: ownerId, now,
    }), true);
    assert.equal(await removeOrganizationMemberInPostgres({
      organizationId: organization.id, actorUserId: ownerId, userId: memberId, now,
    }), 'admin');
    assert.equal(await getOrganizationRoleFromPostgres(organization.id, memberId), null);

    await assert.rejects(
      transferOrganizationOwnershipInPostgres({
        organizationId: organization.id, actorUserId: otherId, targetUserId: ownerId, now,
      }),
      (error: unknown) => error instanceof OrganizationRepositoryActionError && error.statusCode === 403
    );
    const transferred = await transferOrganizationOwnershipInPostgres({
      organizationId: organization.id, actorUserId: ownerId, targetUserId: otherId, now,
    });
    assert.equal(transferred.owner_id, otherId);
    assert.equal((await getOrganizationFromPostgres(organization.id))?.owner_id, otherId);
    assert.equal(await getOrganizationRoleFromPostgres(organization.id, otherId), 'owner');
    assert.equal(await getOrganizationRoleFromPostgres(organization.id, ownerId), 'admin');
    const transferAudit = await listOrganizationAuditFromPostgres(organization.id);
    assert.ok(transferAudit.some((entry) =>
      entry.action === 'org_ownership_transferred' &&
      entry.details === `from_user_id=${ownerId} to_user_id=${otherId}`
    ));
  });
});
