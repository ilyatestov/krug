import type { PoolClient } from 'pg';
import { db as memDb, setMessageDeletedFlag } from '../store.ts';
import { isDatabaseConfigured, pool } from './index.ts';
import { runPendingMigrations } from './migrate.ts';
import { DatabasePersistenceError } from './repository.ts';

export type OrganizationRole = 'owner' | 'admin' | 'member';

export interface OrganizationRow {
  id: number;
  slug: string;
  name: string;
  description: string | null;
  owner_id: number;
  storage_quota_mb: number;
  retention_days: number;
  created_at: string;
  updated_at: string;
}

export interface OrganizationMemberRow {
  organization_id: number;
  user_id: number;
  role: OrganizationRole;
  joined_at: string;
}

export interface OrganizationAuditRow {
  id: number;
  organization_id: number;
  user_id: number | null;
  username: string | null;
  action: string;
  details: string;
  created_at: string;
}

export interface OrganizationSnapshot {
  organizations: OrganizationRow[];
  members: OrganizationMemberRow[];
  workspaces: Array<{ organization_id: number; workspace_id: number; linked_by: number; linked_at: string }>;
  audit: OrganizationAuditRow[];
}

export class OrganizationRepositoryActionError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'OrganizationRepositoryActionError';
    this.statusCode = statusCode;
  }
}

function persistenceError(error: unknown): DatabasePersistenceError {
  if (error instanceof DatabasePersistenceError) return error;
  return new DatabasePersistenceError('Не удалось выполнить операцию с организацией', 503, { cause: error });
}

function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function normalizeOrganization(row: Record<string, unknown>): OrganizationRow {
  return {
    id: Number(row['id']),
    slug: String(row['slug']),
    name: String(row['name']),
    description: row['description'] === null ? null : String(row['description']),
    owner_id: Number(row['owner_id']),
    storage_quota_mb: Number(row['storage_quota_mb']),
    retention_days: Number(row['retention_days']),
    created_at: toIso(row['created_at']),
    updated_at: toIso(row['updated_at']),
  };
}

function normalizeMember(row: Record<string, unknown>): OrganizationMemberRow {
  return {
    organization_id: Number(row['organization_id']),
    user_id: Number(row['user_id']),
    role: row['role'] as OrganizationRole,
    joined_at: toIso(row['joined_at']),
  };
}

async function ensureReady(): Promise<void> {
  if (!isDatabaseConfigured() || process.env['KRUG_DISABLE_DB'] === '1') {
    throw new DatabasePersistenceError('PostgreSQL persistence is not configured', 503);
  }
  await runPendingMigrations();
}

async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  await ensureReady();
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    if (error instanceof OrganizationRepositoryActionError || error instanceof DatabasePersistenceError) throw error;
    const pgError = error as { code?: string; constraint?: string };
    if (pgError?.code === '23505' && pgError.constraint === 'organizations_slug_uidx') {
      throw new OrganizationRepositoryActionError('Организация с таким slug уже существует', 409);
    }
    throw persistenceError(error);
  } finally {
    client?.release();
  }
}

async function appendAudit(
  client: PoolClient,
  organizationId: number,
  userId: number | null,
  action: string,
  details: string,
  now: string
): Promise<void> {
  const cleanDetails = String(details || '').replace(/[\r\n\0]+/g, ' ').trim().slice(0, 300);
  await client.query(
    `INSERT INTO public.organization_audit (organization_id, user_id, username, action, details, created_at)
     SELECT $1, $2, u.username, $3, $4, $5 FROM (SELECT 1) AS seed
     LEFT JOIN public.users u ON u.id = $2`,
    [organizationId, userId, action, cleanDetails, now]
  );
  await client.query(
    `DELETE FROM public.organization_audit
     WHERE organization_id = $1 AND id NOT IN (
       SELECT id FROM public.organization_audit
       WHERE organization_id = $1 ORDER BY id DESC LIMIT 1000
     )`,
    [organizationId]
  );
}

async function requireOrgAdmin(
  client: PoolClient,
  organizationId: number,
  actorUserId: number,
  organizationLock: 'share' | 'update' = 'share'
): Promise<boolean> {
  const actor = await client.query(
    'SELECT role, is_active FROM public.users WHERE id = $1 FOR SHARE',
    [actorUserId]
  );
  const isSystemAdmin = actor.rows[0]?.role === 'admin' && Number(actor.rows[0]?.is_active) === 1;
  const organization = await client.query(
    `SELECT 1 FROM public.organizations WHERE id = $1 FOR ${organizationLock === 'update' ? 'UPDATE' : 'SHARE'}`,
    [organizationId]
  );
  if (!organization.rows[0]) throw new OrganizationRepositoryActionError('Организация не найдена', 404);
  if (isSystemAdmin) return true;
  const result = await client.query(
    `SELECT 1 FROM public.organization_members
     WHERE organization_id = $1 AND user_id = $2 AND role IN ('owner', 'admin') LIMIT 1 FOR UPDATE`,
    [organizationId, actorUserId]
  );
  if (result.rowCount !== 1) throw new OrganizationRepositoryActionError('Требуются права владельца или администратора организации', 403);
  return false;
}

export function isPostgresOrganizationPersistenceActive(): boolean {
  if (!isDatabaseConfigured() || process.env['KRUG_DISABLE_DB'] === '1') return false;
  if (process.env['KRUG_ENABLE_DB_TESTS'] === '1') return true;
  return !process.argv.some((arg) => arg.includes('.test.'));
}

export async function createOrganizationInPostgres(input: {
  slug: string;
  name: string;
  description: string | null;
  ownerId: number;
  storageQuotaMb: number;
  retentionDays: number;
  now: string;
}): Promise<OrganizationRow> {
  return transaction(async (client) => {
    const inserted = await client.query(
      `INSERT INTO public.organizations
       (slug, name, description, owner_id, storage_quota_mb, retention_days, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
       RETURNING id, slug, name, description, owner_id, storage_quota_mb, retention_days, created_at, updated_at`,
      [input.slug, input.name, input.description, input.ownerId, input.storageQuotaMb, input.retentionDays, input.now]
    );
    const organization = normalizeOrganization(inserted.rows[0]);
    await client.query(
      `INSERT INTO public.organization_members (organization_id, user_id, role, joined_at)
       VALUES ($1, $2, 'owner', $3)`,
      [organization.id, input.ownerId, input.now]
    );
    await appendAudit(client, organization.id, input.ownerId, 'org_created',
      `slug=${organization.slug} quota_mb=${organization.storage_quota_mb} retention_days=${organization.retention_days}`, input.now);
    return organization;
  });
}

export async function listOrganizationsFromPostgres(userId: number, isSystemAdmin = false): Promise<OrganizationRow[]> {
  await ensureReady();
  try {
    const result = await pool.query(
      `SELECT o.id, o.slug, o.name, o.description, o.owner_id, o.storage_quota_mb, o.retention_days, o.created_at, o.updated_at
       FROM public.organizations o
       LEFT JOIN public.organization_members m ON m.organization_id = o.id AND m.user_id = $1
       WHERE $2::boolean OR m.user_id IS NOT NULL
       ORDER BY o.name ASC, o.id ASC`,
      [userId, isSystemAdmin]
    );
    return result.rows.map(normalizeOrganization);
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function getOrganizationFromPostgres(organizationId: number): Promise<OrganizationRow | null> {
  await ensureReady();
  try {
    const result = await pool.query(
      `SELECT id, slug, name, description, owner_id, storage_quota_mb, retention_days, created_at, updated_at
       FROM public.organizations WHERE id = $1 LIMIT 1`,
      [organizationId]
    );
    return result.rows[0] ? normalizeOrganization(result.rows[0]) : null;
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function getOrganizationRoleFromPostgres(organizationId: number, userId: number): Promise<OrganizationRole | null> {
  await ensureReady();
  try {
    const result = await pool.query(
      'SELECT role FROM public.organization_members WHERE organization_id = $1 AND user_id = $2 LIMIT 1',
      [organizationId, userId]
    );
    return result.rows[0] ? result.rows[0].role as OrganizationRole : null;
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function addOrganizationMemberInPostgres(input: {
  organizationId: number; actorUserId: number; userId?: number; username?: string;
  role: 'admin' | 'member'; isSystemAdmin?: boolean; now: string;
}): Promise<boolean> {
  return transaction(async (client) => {
    await requireOrgAdmin(client, input.organizationId, input.actorUserId);
    const target = await client.query(
      `SELECT id, username FROM public.users
       WHERE is_active = 1 AND
         (($1::integer IS NOT NULL AND id = $1) OR ($2::text IS NOT NULL AND lower(username) = lower($2)))
       LIMIT 1 FOR SHARE`,
      [input.userId ?? null, input.username ?? null]
    );
    if (target.rowCount !== 1) return false;
    const targetUserId = Number(target.rows[0].id);
    await client.query(
      `INSERT INTO public.organization_members (organization_id, user_id, role, joined_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (organization_id, user_id) DO UPDATE
       SET role = CASE WHEN organization_members.role = 'owner' THEN 'owner' ELSE EXCLUDED.role END`,
      [input.organizationId, targetUserId, input.role, input.now]
    );
    await appendAudit(client, input.organizationId, input.actorUserId, 'org_member_added',
      `target=${String(target.rows[0].username)} role=${input.role}`, input.now);
    return true;
  });
}

export async function removeOrganizationMemberInPostgres(input: {
  organizationId: number; actorUserId: number; userId: number; isSystemAdmin?: boolean; now: string;
}): Promise<OrganizationRole | null> {
  return transaction(async (client) => {
    if (input.userId !== input.actorUserId) {
      await requireOrgAdmin(client, input.organizationId, input.actorUserId);
    } else {
      const actor = await client.query(
        'SELECT id FROM public.users WHERE id = $1 FOR SHARE',
        [input.actorUserId]
      );
      const organization = await client.query(
        'SELECT id FROM public.organizations WHERE id = $1 FOR SHARE',
        [input.organizationId]
      );
      if (!actor.rows[0] || !organization.rows[0]) {
        throw new OrganizationRepositoryActionError('Организация не найдена', 404);
      }
    }
    const existing = await client.query(
      'SELECT role FROM public.organization_members WHERE organization_id = $1 AND user_id = $2 FOR UPDATE',
      [input.organizationId, input.userId]
    );
    if (!existing.rows[0]) return null;
    const role = existing.rows[0].role as OrganizationRole;
    // Ownership transfer is a separate operation; never leave owner_id without an owner membership.
    if (role === 'owner') {
      throw new OrganizationRepositoryActionError('Владельца нельзя удалить из организации', 400);
    }
    await client.query(
      'DELETE FROM public.organization_members WHERE organization_id = $1 AND user_id = $2',
      [input.organizationId, input.userId]
    );
    await appendAudit(client, input.organizationId, input.actorUserId, 'org_member_removed',
      `target_user_id=${input.userId}`, input.now);
    return role;
  });
}

export async function linkWorkspaceToOrganizationInPostgres(input: {
  organizationId: number; workspaceId: number; actorUserId: number; isSystemAdmin?: boolean; now: string;
}): Promise<'linked' | 'already_linked'> {
  return transaction(async (client) => {
    const isSystemAdmin = await requireOrgAdmin(client, input.organizationId, input.actorUserId);
    const workspace = await client.query('SELECT 1 FROM public.workspaces WHERE id = $1 FOR SHARE', [input.workspaceId]);
    if (workspace.rowCount !== 1) throw new OrganizationRepositoryActionError('Рабочее пространство не найдено', 404);
    if (!isSystemAdmin) {
      const membership = await client.query(
        'SELECT 1 FROM public.workspace_members WHERE workspace_id = $1 AND user_id = $2 LIMIT 1 FOR UPDATE',
        [input.workspaceId, input.actorUserId]
      );
      if (membership.rowCount !== 1) {
        throw new OrganizationRepositoryActionError('Нет доступа к подключаемому рабочему пространству', 403);
      }
    }
    const result = await client.query(
      `INSERT INTO public.organization_workspaces (organization_id, workspace_id, linked_by, linked_at)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING workspace_id`,
      [input.organizationId, input.workspaceId, input.actorUserId, input.now]
    );
    if (result.rowCount === 0) {
      const existing = await client.query(
        'SELECT organization_id FROM public.organization_workspaces WHERE workspace_id = $1 LIMIT 1',
        [input.workspaceId]
      );
      if (Number(existing.rows[0]?.organization_id) !== input.organizationId) {
        throw new OrganizationRepositoryActionError('Это рабочее пространство уже привязано к другой организации', 409);
      }
      return 'already_linked';
    }
    await appendAudit(client, input.organizationId, input.actorUserId, 'org_workspace_linked',
      `workspace_id=${input.workspaceId}`, input.now);
    return 'linked';
  });
}

export async function unlinkWorkspaceFromOrganizationInPostgres(input: {
  organizationId: number; workspaceId: number; actorUserId: number; isSystemAdmin?: boolean; now: string;
}): Promise<boolean> {
  return transaction(async (client) => {
    await requireOrgAdmin(client, input.organizationId, input.actorUserId);
    const result = await client.query(
      'DELETE FROM public.organization_workspaces WHERE organization_id = $1 AND workspace_id = $2 RETURNING workspace_id',
      [input.organizationId, input.workspaceId]
    );
    if (result.rowCount === 0) return false;
    await appendAudit(client, input.organizationId, input.actorUserId, 'org_workspace_unlinked',
      `workspace_id=${input.workspaceId}`, input.now);
    return true;
  });
}

export async function listOrganizationAuditFromPostgres(organizationId: number, limit = 100): Promise<OrganizationAuditRow[]> {
  await ensureReady();
  try {
    const requestedLimit = Number(limit);
    const boundedLimit = Number.isFinite(requestedLimit) ? Math.min(1000, Math.max(1, Math.floor(requestedLimit))) : 100;
    const result = await pool.query(
      `SELECT id, organization_id, user_id, username, action, details, created_at
       FROM public.organization_audit WHERE organization_id = $1
       ORDER BY id DESC LIMIT $2`,
      [organizationId, boundedLimit]
    );
    return result.rows.map((row) => ({
      id: Number(row.id), organization_id: Number(row.organization_id),
      user_id: row.user_id === null ? null : Number(row.user_id),
      username: row.username === null ? null : String(row.username),
      action: String(row.action), details: String(row.details), created_at: toIso(row.created_at),
    }));
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function exportOrganizationsSnapshotFromPostgres(): Promise<OrganizationSnapshot> {
  await ensureReady();
  try {
    const [organizations, members, workspaces, audit] = await Promise.all([
      pool.query('SELECT id, slug, name, description, owner_id, storage_quota_mb, retention_days, created_at, updated_at FROM public.organizations ORDER BY id'),
      pool.query('SELECT organization_id, user_id, role, joined_at FROM public.organization_members ORDER BY organization_id, user_id'),
      pool.query('SELECT organization_id, workspace_id, linked_by, linked_at FROM public.organization_workspaces ORDER BY organization_id, workspace_id'),
      pool.query('SELECT id, organization_id, user_id, username, action, details, created_at FROM public.organization_audit ORDER BY id'),
    ]);
    return {
      organizations: organizations.rows.map(normalizeOrganization),
      members: members.rows.map(normalizeMember),
      workspaces: workspaces.rows.map((row) => ({
        organization_id: Number(row.organization_id), workspace_id: Number(row.workspace_id),
        linked_by: Number(row.linked_by), linked_at: toIso(row.linked_at),
      })),
      audit: audit.rows.map((row) => ({
        id: Number(row.id), organization_id: Number(row.organization_id),
        user_id: row.user_id === null ? null : Number(row.user_id),
        username: row.username === null ? null : String(row.username),
        action: String(row.action), details: String(row.details), created_at: toIso(row.created_at),
      })),
    };
  } catch (error) {
    throw persistenceError(error);
  }
}


export async function isSystemAdminForOrganizationsFromPostgres(userId: number): Promise<boolean> {
  await ensureReady();
  try {
    const result = await pool.query(
      "SELECT 1 FROM public.users WHERE id = $1 AND role = 'admin' AND is_active = 1 LIMIT 1",
      [userId]
    );
    return result.rowCount === 1;
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function findActiveOrganizationUserIdFromPostgres(input: {
  userId?: number; username?: string;
}): Promise<number | null> {
  await ensureReady();
  try {
    const result = await pool.query(
      `SELECT id FROM public.users
       WHERE is_active = 1 AND
         (($1::integer IS NOT NULL AND id = $1) OR ($2::text IS NOT NULL AND lower(username) = lower($2)))
       LIMIT 1`,
      [input.userId ?? null, input.username ?? null]
    );
    return result.rows[0] ? Number(result.rows[0].id) : null;
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function getOrganizationMembersFromPostgres(organizationId: number): Promise<Array<{
  user_id: number; username: string; display_name: string | null; role: OrganizationRole; joined_at: string;
}>> {
  await ensureReady();
  try {
    const result = await pool.query(
      `SELECT m.user_id, u.username, u.display_name, m.role, m.joined_at
       FROM public.organization_members m
       JOIN public.users u ON u.id = m.user_id
       WHERE m.organization_id = $1
       ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, lower(u.username), m.user_id`,
      [organizationId]
    );
    return result.rows.map((row) => ({
      user_id: Number(row.user_id), username: String(row.username),
      display_name: row.display_name === null ? null : String(row.display_name),
      role: row.role as OrganizationRole, joined_at: toIso(row.joined_at),
    }));
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function getOrganizationWorkspacesFromPostgres(organizationId: number): Promise<Array<{
  id: number; name: string; color: string;
}>> {
  await ensureReady();
  try {
    const result = await pool.query(
      `SELECT w.id, w.name, w.color
       FROM public.organization_workspaces ow
       JOIN public.workspaces w ON w.id = ow.workspace_id
       WHERE ow.organization_id = $1
       ORDER BY w.name, w.id`,
      [organizationId]
    );
    return result.rows.map((row) => ({ id: Number(row.id), name: String(row.name), color: String(row.color) }));
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function getOrganizationStorageUsageBytesFromPostgres(organizationId: number): Promise<number> {
  await ensureReady();
  try {
    const result = await pool.query(
      `SELECT COALESCE(SUM(f.stored_size), 0)::bigint AS used_bytes
       FROM public.files f
       WHERE EXISTS (
         SELECT 1
         FROM public.messages m
         JOIN public.workspace_chats wc ON wc.chat_id = m.chat_id
         JOIN public.organization_workspaces ow ON ow.workspace_id = wc.workspace_id
         WHERE ow.organization_id = $1 AND m.file_id = f.id AND m.is_deleted = 0
       )`,
      [organizationId]
    );
    return Number(result.rows[0]?.used_bytes || 0);
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function updateOrganizationInPostgres(input: {
  organizationId: number; actorUserId: number; isSystemAdmin?: boolean;
  name?: string; description?: string | null; storageQuotaMb?: number; retentionDays?: number; now: string;
}): Promise<OrganizationRow | null> {
  return transaction(async (client) => {
    await requireOrgAdmin(client, input.organizationId, input.actorUserId, 'update');
    const updated = await client.query(
      `UPDATE public.organizations SET
         name = COALESCE($2, name),
         description = CASE WHEN $3::boolean THEN $4::text ELSE description END,
         storage_quota_mb = COALESCE($5, storage_quota_mb),
         retention_days = COALESCE($6, retention_days),
         updated_at = $7
       WHERE id = $1
       RETURNING id, slug, name, description, owner_id, storage_quota_mb, retention_days, created_at, updated_at`,
      [input.organizationId, input.name ?? null, input.description !== undefined, input.description ?? null,
       input.storageQuotaMb ?? null, input.retentionDays ?? null, input.now]
    );
    await appendAudit(client, input.organizationId, input.actorUserId, 'org_updated',
      `quota_mb=${updated.rows[0].storage_quota_mb} retention_days=${updated.rows[0].retention_days}`, input.now);
    return normalizeOrganization(updated.rows[0]);
  });
}

export async function deleteOrganizationInPostgres(input: {
  organizationId: number; actorUserId: number; isSystemAdmin?: boolean; now: string;
}): Promise<boolean> {
  return transaction(async (client) => {
    const actor = await client.query(
      'SELECT role, is_active FROM public.users WHERE id = $1 FOR SHARE',
      [input.actorUserId]
    );
    const isSystemAdmin = actor.rows[0]?.role === 'admin' && Number(actor.rows[0]?.is_active) === 1;
    const organization = await client.query(
      'SELECT id FROM public.organizations WHERE id = $1 FOR UPDATE',
      [input.organizationId]
    );
    if (!organization.rows[0]) return false;
    if (!isSystemAdmin) {
      const owner = await client.query(
        "SELECT 1 FROM public.organization_members WHERE organization_id = $1 AND user_id = $2 AND role = 'owner' FOR UPDATE",
        [input.organizationId, input.actorUserId]
      );
      if (owner.rowCount !== 1) {
        throw new OrganizationRepositoryActionError('Удалить организацию может только владелец', 403);
      }
    }
    await client.query('DELETE FROM public.organizations WHERE id = $1', [input.organizationId]);
    return true;
  });
}

export async function applyOrganizationRetentionInPostgres(input: {
  organizationId: number; actorUserId: number; isSystemAdmin?: boolean; now: string;
}): Promise<{ removedMessages: number; retentionDays: number }> {
  return transaction(async (client) => {
    await requireOrgAdmin(client, input.organizationId, input.actorUserId, 'update');
    const organization = await client.query(
      'SELECT retention_days FROM public.organizations WHERE id = $1',
      [input.organizationId]
    );
    const retentionDays = Number(organization.rows[0].retention_days);
    if (retentionDays <= 0) return { removedMessages: 0, retentionDays: 0 };
    const cutoff = new Date(Date.parse(input.now) - retentionDays * 86_400_000).toISOString();
    const removed = await client.query(
      `UPDATE public.messages m
       SET is_deleted = 1, deleted_by = $2
       FROM public.workspace_chats wc
       JOIN public.organization_workspaces ow ON ow.workspace_id = wc.workspace_id
       JOIN public.chats c ON c.id = wc.chat_id
       WHERE ow.organization_id = $3
         AND m.chat_id = c.id
         AND m.is_deleted = 0
         AND m.created_at < $1
         AND m.id <> COALESCE(c.pinned_message_id, 0)
         AND NOT EXISTS (
           SELECT 1
           FROM jsonb_array_elements_text(
             CASE
               WHEN c.pinned_message_ids ~ '^\\s*\\[\\s*([0-9]+\\s*(,\\s*[0-9]+\\s*)*)?\\]\\s*$' THEN c.pinned_message_ids::jsonb
               ELSE '[]'::jsonb
             END
           ) AS pinned(message_id)
           WHERE pinned.message_id ~ '^[0-9]+$' AND pinned.message_id::bigint = m.id
         )
       RETURNING m.id, m.chat_id`,
      [cutoff, input.actorUserId, input.organizationId]
    );
    for (const row of removed.rows) {
      const message = memDb.messages.get(Number(row.id));
      if (message) {
        setMessageDeletedFlag(message, 1);
        message.deleted_by = input.actorUserId;
      }
    }
    await appendAudit(client, input.organizationId, input.actorUserId, 'org_retention_applied',
      `days=${retentionDays} removed_messages=${removed.rowCount || 0}`, input.now);
    return { removedMessages: removed.rowCount || 0, retentionDays };
  });
}


export interface OrganizationViewerData {
  organization: OrganizationRow;
  role: OrganizationRole | null;
  isSystemAdmin: boolean;
  members: Array<{ user_id: number; username: string; display_name: string | null; role: OrganizationRole; joined_at: string }>;
  workspaces: Array<{ id: number; name: string; color: string }>;
  usedBytes: number;
}

export async function listOrganizationsForViewerFromPostgres(viewerId: number): Promise<OrganizationRow[]> {
  return transaction(async (client) => {
    const user = await client.query(
      "SELECT role, is_active FROM public.users WHERE id = $1 FOR SHARE",
      [viewerId]
    );
    const isSystemAdmin = user.rows[0]?.role === 'admin' && Number(user.rows[0]?.is_active) === 1;
    const result = await client.query(
      `SELECT o.id, o.slug, o.name, o.description, o.owner_id, o.storage_quota_mb, o.retention_days, o.created_at, o.updated_at
       FROM public.organizations o
       LEFT JOIN public.organization_members m ON m.organization_id = o.id AND m.user_id = $1
       WHERE $2::boolean OR m.user_id IS NOT NULL
       ORDER BY o.name ASC, o.id ASC`,
      [viewerId, isSystemAdmin]
    );
    return result.rows.map(normalizeOrganization);
  });
}

export async function getOrganizationViewerDataFromPostgres(
  organizationId: number,
  viewerId: number
): Promise<OrganizationViewerData | null> {
  return transaction(async (client) => {
    const user = await client.query(
      "SELECT role, is_active FROM public.users WHERE id = $1 FOR SHARE",
      [viewerId]
    );
    const organization = await client.query(
      `SELECT id, slug, name, description, owner_id, storage_quota_mb, retention_days, created_at, updated_at
       FROM public.organizations WHERE id = $1 FOR SHARE`,
      [organizationId]
    );
    if (!organization.rows[0]) return null;
    const isSystemAdmin = user.rows[0]?.role === 'admin' && Number(user.rows[0]?.is_active) === 1;
    const membership = await client.query(
      'SELECT role FROM public.organization_members WHERE organization_id = $1 AND user_id = $2 FOR SHARE',
      [organizationId, viewerId]
    );
    if (!isSystemAdmin && !membership.rows[0]) {
      throw new OrganizationRepositoryActionError('Нет доступа к этой организации', 403);
    }
    const [members, workspaces, usage] = await Promise.all([
      client.query(
        `SELECT m.user_id, u.username, u.display_name, m.role, m.joined_at
         FROM public.organization_members m
         JOIN public.users u ON u.id = m.user_id
         WHERE m.organization_id = $1
         ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, lower(u.username), m.user_id`,
        [organizationId]
      ),
      client.query(
        `SELECT w.id, w.name, w.color
         FROM public.organization_workspaces ow
         JOIN public.workspaces w ON w.id = ow.workspace_id
         WHERE ow.organization_id = $1
         ORDER BY w.name, w.id`,
        [organizationId]
      ),
      client.query(
        `SELECT COALESCE(SUM(f.stored_size), 0)::bigint AS used_bytes
         FROM public.files f
         WHERE EXISTS (
           SELECT 1
           FROM public.messages m
           JOIN public.workspace_chats wc ON wc.chat_id = m.chat_id
           JOIN public.organization_workspaces ow ON ow.workspace_id = wc.workspace_id
           WHERE ow.organization_id = $1 AND m.file_id = f.id AND m.is_deleted = 0
         )`,
        [organizationId]
      ),
    ]);
    return {
      organization: normalizeOrganization(organization.rows[0]),
      role: membership.rows[0] ? membership.rows[0].role as OrganizationRole : null,
      isSystemAdmin,
      members: members.rows.map((row) => ({
        user_id: Number(row.user_id), username: String(row.username),
        display_name: row.display_name === null ? null : String(row.display_name),
        role: row.role as OrganizationRole, joined_at: toIso(row.joined_at),
      })),
      workspaces: workspaces.rows.map((row) => ({
        id: Number(row.id), name: String(row.name), color: String(row.color),
      })),
      usedBytes: Number(usage.rows[0]?.used_bytes || 0),
    };
  });
}

export async function listOrganizationAuditForViewerFromPostgres(input: {
  organizationId: number; viewerId: number; limit?: number;
}): Promise<OrganizationAuditRow[]> {
  return transaction(async (client) => {
    const user = await client.query(
      "SELECT role, is_active FROM public.users WHERE id = $1 FOR SHARE",
      [input.viewerId]
    );
    const organization = await client.query(
      'SELECT 1 FROM public.organizations WHERE id = $1 FOR SHARE',
      [input.organizationId]
    );
    if (!organization.rows[0]) throw new OrganizationRepositoryActionError('Организация не найдена', 404);
    const isSystemAdmin = user.rows[0]?.role === 'admin' && Number(user.rows[0]?.is_active) === 1;
    if (!isSystemAdmin) {
      const membership = await client.query(
        `SELECT role FROM public.organization_members
         WHERE organization_id = $1 AND user_id = $2 AND role IN ('owner', 'admin')
         LIMIT 1 FOR SHARE`,
        [input.organizationId, input.viewerId]
      );
      if (membership.rowCount !== 1) {
        throw new OrganizationRepositoryActionError('Журнал аудита организации доступен только администраторам', 403);
      }
    }
    const requestedLimit = Number(input.limit ?? 50);
    const boundedLimit = Number.isFinite(requestedLimit) ? Math.min(200, Math.max(1, Math.floor(requestedLimit))) : 50;
    const result = await client.query(
      `SELECT id, organization_id, user_id, username, action, details, created_at
       FROM public.organization_audit WHERE organization_id = $1
       ORDER BY id DESC LIMIT $2`,
      [input.organizationId, boundedLimit]
    );
    return result.rows.map((row) => ({
      id: Number(row.id), organization_id: Number(row.organization_id),
      user_id: row.user_id === null ? null : Number(row.user_id),
      username: row.username === null ? null : String(row.username),
      action: String(row.action), details: String(row.details), created_at: toIso(row.created_at),
    }));
  });
}
 THEN c.pinned_message_ids::jsonb
               ELSE '[]'::jsonb
             END
           ) AS pinned(message_id)
           WHERE pinned.message_id ~ '^[0-9]+$' AND pinned.message_id::bigint = m.id
         )
       RETURNING m.id, m.chat_id`,
      [cutoff, input.actorUserId, input.organizationId]
    );
    for (const row of removed.rows) {
      const message = memDb.messages.get(Number(row.id));
      if (message) {
        setMessageDeletedFlag(message, 1);
        message.deleted_by = input.actorUserId;
      }
    }
    await appendAudit(client, input.organizationId, input.actorUserId, 'org_retention_applied',
      `days=${retentionDays} removed_messages=${removed.rowCount || 0}`, input.now);
    return { removedMessages: removed.rowCount || 0, retentionDays };
  });
}


export interface OrganizationViewerData {
  organization: OrganizationRow;
  role: OrganizationRole | null;
  isSystemAdmin: boolean;
  members: Array<{ user_id: number; username: string; display_name: string | null; role: OrganizationRole; joined_at: string }>;
  workspaces: Array<{ id: number; name: string; color: string }>;
  usedBytes: number;
}

export async function listOrganizationsForViewerFromPostgres(viewerId: number): Promise<OrganizationRow[]> {
  return transaction(async (client) => {
    const user = await client.query(
      "SELECT role, is_active FROM public.users WHERE id = $1 FOR SHARE",
      [viewerId]
    );
    const isSystemAdmin = user.rows[0]?.role === 'admin' && Number(user.rows[0]?.is_active) === 1;
    const result = await client.query(
      `SELECT o.id, o.slug, o.name, o.description, o.owner_id, o.storage_quota_mb, o.retention_days, o.created_at, o.updated_at
       FROM public.organizations o
       LEFT JOIN public.organization_members m ON m.organization_id = o.id AND m.user_id = $1
       WHERE $2::boolean OR m.user_id IS NOT NULL
       ORDER BY o.name ASC, o.id ASC`,
      [viewerId, isSystemAdmin]
    );
    return result.rows.map(normalizeOrganization);
  });
}

export async function getOrganizationViewerDataFromPostgres(
  organizationId: number,
  viewerId: number
): Promise<OrganizationViewerData | null> {
  return transaction(async (client) => {
    const user = await client.query(
      "SELECT role, is_active FROM public.users WHERE id = $1 FOR SHARE",
      [viewerId]
    );
    const organization = await client.query(
      `SELECT id, slug, name, description, owner_id, storage_quota_mb, retention_days, created_at, updated_at
       FROM public.organizations WHERE id = $1 FOR SHARE`,
      [organizationId]
    );
    if (!organization.rows[0]) return null;
    const isSystemAdmin = user.rows[0]?.role === 'admin' && Number(user.rows[0]?.is_active) === 1;
    const membership = await client.query(
      'SELECT role FROM public.organization_members WHERE organization_id = $1 AND user_id = $2 FOR SHARE',
      [organizationId, viewerId]
    );
    if (!isSystemAdmin && !membership.rows[0]) {
      throw new OrganizationRepositoryActionError('Нет доступа к этой организации', 403);
    }
    const [members, workspaces, usage] = await Promise.all([
      client.query(
        `SELECT m.user_id, u.username, u.display_name, m.role, m.joined_at
         FROM public.organization_members m
         JOIN public.users u ON u.id = m.user_id
         WHERE m.organization_id = $1
         ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, lower(u.username), m.user_id`,
        [organizationId]
      ),
      client.query(
        `SELECT w.id, w.name, w.color
         FROM public.organization_workspaces ow
         JOIN public.workspaces w ON w.id = ow.workspace_id
         WHERE ow.organization_id = $1
         ORDER BY w.name, w.id`,
        [organizationId]
      ),
      client.query(
        `SELECT COALESCE(SUM(f.stored_size), 0)::bigint AS used_bytes
         FROM public.files f
         WHERE EXISTS (
           SELECT 1
           FROM public.messages m
           JOIN public.workspace_chats wc ON wc.chat_id = m.chat_id
           JOIN public.organization_workspaces ow ON ow.workspace_id = wc.workspace_id
           WHERE ow.organization_id = $1 AND m.file_id = f.id AND m.is_deleted = 0
         )`,
        [organizationId]
      ),
    ]);
    return {
      organization: normalizeOrganization(organization.rows[0]),
      role: membership.rows[0] ? membership.rows[0].role as OrganizationRole : null,
      isSystemAdmin,
      members: members.rows.map((row) => ({
        user_id: Number(row.user_id), username: String(row.username),
        display_name: row.display_name === null ? null : String(row.display_name),
        role: row.role as OrganizationRole, joined_at: toIso(row.joined_at),
      })),
      workspaces: workspaces.rows.map((row) => ({
        id: Number(row.id), name: String(row.name), color: String(row.color),
      })),
      usedBytes: Number(usage.rows[0]?.used_bytes || 0),
    };
  });
}

export async function listOrganizationAuditForViewerFromPostgres(input: {
  organizationId: number; viewerId: number; limit?: number;
}): Promise<OrganizationAuditRow[]> {
  return transaction(async (client) => {
    const user = await client.query(
      "SELECT role, is_active FROM public.users WHERE id = $1 FOR SHARE",
      [input.viewerId]
    );
    const organization = await client.query(
      'SELECT 1 FROM public.organizations WHERE id = $1 FOR SHARE',
      [input.organizationId]
    );
    if (!organization.rows[0]) throw new OrganizationRepositoryActionError('Организация не найдена', 404);
    const isSystemAdmin = user.rows[0]?.role === 'admin' && Number(user.rows[0]?.is_active) === 1;
    if (!isSystemAdmin) {
      const membership = await client.query(
        `SELECT role FROM public.organization_members
         WHERE organization_id = $1 AND user_id = $2 AND role IN ('owner', 'admin')
         LIMIT 1 FOR SHARE`,
        [input.organizationId, input.viewerId]
      );
      if (membership.rowCount !== 1) {
        throw new OrganizationRepositoryActionError('Журнал аудита организации доступен только администраторам', 403);
      }
    }
    const requestedLimit = Number(input.limit ?? 50);
    const boundedLimit = Number.isFinite(requestedLimit) ? Math.min(200, Math.max(1, Math.floor(requestedLimit))) : 50;
    const result = await client.query(
      `SELECT id, organization_id, user_id, username, action, details, created_at
       FROM public.organization_audit WHERE organization_id = $1
       ORDER BY id DESC LIMIT $2`,
      [input.organizationId, boundedLimit]
    );
    return result.rows.map((row) => ({
      id: Number(row.id), organization_id: Number(row.organization_id),
      user_id: row.user_id === null ? null : Number(row.user_id),
      username: row.username === null ? null : String(row.username),
      action: String(row.action), details: String(row.details), created_at: toIso(row.created_at),
    }));
  });
}
