import { Router, type NextFunction, type Response } from 'express';
import {
  getClientIp,
  requireUser,
  sanitizeText,
  type AuthenticatedRequest,
} from './auth.ts';
import { logAction } from './logging.ts';
import { nowIso } from './store.ts';
import {
  addOrganizationMemberInPostgres,
  applyOrganizationRetentionInPostgres,
  createOrganizationInPostgres,
  deleteOrganizationInPostgres,
  findActiveOrganizationUserIdFromPostgres,
  getOrganizationFromPostgres,
  getOrganizationMembersFromPostgres,
  getOrganizationRoleFromPostgres,
  getOrganizationStorageUsageBytesFromPostgres,
  getOrganizationWorkspacesFromPostgres,
  isSystemAdminForOrganizationsFromPostgres,
  linkWorkspaceToOrganizationInPostgres,
  listOrganizationAuditFromPostgres,
  listOrganizationsFromPostgres,
  OrganizationRepositoryActionError,
  removeOrganizationMemberInPostgres,
  unlinkWorkspaceFromOrganizationInPostgres,
  updateOrganizationInPostgres,
} from './db/organizationRepository.ts';
import { DatabasePersistenceError } from './db/repository.ts';

export const postgresOrganizationsRouter = Router();

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const DEFAULT_QUOTA_MB = 1024;
const MIN_QUOTA_MB = 10;
const MAX_QUOTA_MB = 102_400;
const DEFAULT_RETENTION_DAYS = 365;
const MAX_RETENTION_DAYS = 3650;

function asyncRoute(
  handler: (req: AuthenticatedRequest, res: Response) => Promise<void>
) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    void handler(req, res).catch((error: unknown) => {
      if (error instanceof OrganizationRepositoryActionError || error instanceof DatabasePersistenceError) {
        res.status(error.statusCode).json({ detail: error.message });
        return;
      }
      next(error);
    });
  };
}

function trySanitizeText(raw: unknown): { ok: true; value: string } | { ok: false; detail: string } {
  try {
    return { ok: true, value: sanitizeText(String(raw ?? '')) };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : 'Некорректный текст' };
  }
}

function parsePositiveId(raw: unknown): number | null {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

async function getOrganizationView(organizationId: number, viewerId: number, includeDetail: boolean) {
  const organization = await getOrganizationFromPostgres(organizationId);
  if (!organization) return null;
  const [role, members, workspaces, usedBytes] = await Promise.all([
    getOrganizationRoleFromPostgres(organizationId, viewerId),
    getOrganizationMembersFromPostgres(organizationId),
    getOrganizationWorkspacesFromPostgres(organizationId),
    getOrganizationStorageUsageBytesFromPostgres(organizationId),
  ]);
  const quotaBytes = organization.storage_quota_mb * 1024 * 1024;
  const quota = {
    org_id: organizationId,
    used_bytes: usedBytes,
    quota_bytes: quotaBytes,
    storage_quota_mb: organization.storage_quota_mb,
    used_percent: quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 1000) / 10) : 0,
    retention_days: organization.retention_days,
    is_over_quota: usedBytes > quotaBytes,
  };
  const summary = {
    id: organization.id,
    slug: organization.slug,
    name: organization.name,
    description: organization.description,
    owner_id: organization.owner_id,
    my_role: role,
    member_count: members.length,
    workspace_count: workspaces.length,
    storage_quota_mb: organization.storage_quota_mb,
    retention_days: organization.retention_days,
    quota,
    created_at: organization.created_at,
    updated_at: organization.updated_at,
  };
  return includeDetail ? { ...summary, members, workspaces } : summary;
}

async function canReadOrganization(organizationId: number, userId: number): Promise<boolean> {
  const [role, isSystemAdmin] = await Promise.all([
    getOrganizationRoleFromPostgres(organizationId, userId),
    isSystemAdminForOrganizationsFromPostgres(userId),
  ]);
  return role !== null || isSystemAdmin;
}

async function canAdminOrganization(organizationId: number, userId: number): Promise<boolean> {
  const [role, isSystemAdmin] = await Promise.all([
    getOrganizationRoleFromPostgres(organizationId, userId),
    isSystemAdminForOrganizationsFromPostgres(userId),
  ]);
  return role === 'owner' || role === 'admin' || isSystemAdmin;
}

postgresOrganizationsRouter.get('/', requireUser, asyncRoute(async (req, res) => {
  const userId = req.userId!;
  const isSystemAdmin = await isSystemAdminForOrganizationsFromPostgres(userId);
  const organizations = await listOrganizationsFromPostgres(userId, isSystemAdmin);
  const views = await Promise.all(organizations.map((organization) =>
    getOrganizationView(organization.id, userId, false)
  ));
  res.json({ organizations: views.filter((item) => item !== null) });
}));

postgresOrganizationsRouter.post('/', requireUser, asyncRoute(async (req, res) => {
  const userId = req.userId!;
  const parsedName = trySanitizeText(String(req.body?.name || '').trim());
  if (!parsedName.ok) {
    res.status(400).json({ detail: parsedName.detail });
    return;
  }
  const name = parsedName.value.slice(0, 80);
  if (!name) {
    res.status(400).json({ detail: 'Укажите название организации' });
    return;
  }
  const slug = String(req.body?.slug || '').trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    res.status(400).json({ detail: 'Slug организации: 2–32 латинских символа, цифры, _ или -' });
    return;
  }
  let description: string | null = null;
  if (req.body?.description) {
    const parsedDescription = trySanitizeText(req.body.description);
    if (!parsedDescription.ok) {
      res.status(400).json({ detail: parsedDescription.detail });
      return;
    }
    description = parsedDescription.value.slice(0, 280) || null;
  }
  const organization = await createOrganizationInPostgres({
    slug,
    name,
    description,
    ownerId: userId,
    storageQuotaMb: clampInt(req.body?.storage_quota_mb, DEFAULT_QUOTA_MB, MIN_QUOTA_MB, MAX_QUOTA_MB),
    retentionDays: clampInt(req.body?.retention_days, DEFAULT_RETENTION_DAYS, 0, MAX_RETENTION_DAYS),
    now: nowIso(),
  });
  logAction(userId, 'org_created', `org_id=${organization.id} slug=${slug}`, getClientIp(req));
  res.json({ organization: await getOrganizationView(organization.id, userId, true) });
}));

postgresOrganizationsRouter.get('/:org_id', requireUser, asyncRoute(async (req, res) => {
  const organizationId = parsePositiveId(req.params.org_id);
  if (organizationId === null) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const organization = await getOrganizationFromPostgres(organizationId);
  if (!organization) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!(await canReadOrganization(organizationId, req.userId!))) {
    res.status(403).json({ detail: 'Нет доступа к этой организации' });
    return;
  }
  res.json({ organization: await getOrganizationView(organizationId, req.userId!, true) });
}));

postgresOrganizationsRouter.put('/:org_id', requireUser, asyncRoute(async (req, res) => {
  const organizationId = parsePositiveId(req.params.org_id);
  if (organizationId === null) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const userId = req.userId!;
  const existing = await getOrganizationFromPostgres(organizationId);
  if (!existing) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!(await canAdminOrganization(organizationId, userId))) {
    res.status(403).json({ detail: 'Требуются права владельца или администратора организации' });
    return;
  }
  let name: string | undefined;
  let description: string | null | undefined;
  if (req.body?.name !== undefined) {
    const parsedName = trySanitizeText(String(req.body.name || '').trim());
    if (!parsedName.ok) {
      res.status(400).json({ detail: parsedName.detail });
      return;
    }
    name = parsedName.value.slice(0, 80);
    if (!name) {
      res.status(400).json({ detail: 'Название не может быть пустым' });
      return;
    }
  }
  if (req.body?.description !== undefined) {
    if (req.body.description) {
      const parsedDescription = trySanitizeText(req.body.description);
      if (!parsedDescription.ok) {
        res.status(400).json({ detail: parsedDescription.detail });
        return;
      }
      description = parsedDescription.value.slice(0, 280) || null;
    } else {
      description = null;
    }
  }
  const updated = await updateOrganizationInPostgres({
    organizationId,
    actorUserId: userId,
    isSystemAdmin: await isSystemAdminForOrganizationsFromPostgres(userId),
    name,
    description,
    storageQuotaMb: req.body?.storage_quota_mb === undefined
      ? undefined
      : clampInt(req.body.storage_quota_mb, existing.storage_quota_mb, MIN_QUOTA_MB, MAX_QUOTA_MB),
    retentionDays: req.body?.retention_days === undefined
      ? undefined
      : clampInt(req.body.retention_days, existing.retention_days, 0, MAX_RETENTION_DAYS),
    now: nowIso(),
  });
  if (!updated) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  res.json({ organization: await getOrganizationView(organizationId, userId, true) });
}));

postgresOrganizationsRouter.delete('/:org_id', requireUser, asyncRoute(async (req, res) => {
  const organizationId = parsePositiveId(req.params.org_id);
  if (organizationId === null) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const userId = req.userId!;
  const deleted = await deleteOrganizationInPostgres({
    organizationId,
    actorUserId: userId,
    isSystemAdmin: await isSystemAdminForOrganizationsFromPostgres(userId),
    now: nowIso(),
  });
  if (!deleted) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  logAction(userId, 'org_deleted', `org_id=${organizationId}`, getClientIp(req));
  res.json({ message: 'Организация удалена' });
}));

postgresOrganizationsRouter.post('/:org_id/members', requireUser, asyncRoute(async (req, res) => {
  const organizationId = parsePositiveId(req.params.org_id);
  if (organizationId === null) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const userId = req.userId!;
  if (!(await getOrganizationFromPostgres(organizationId))) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!(await canAdminOrganization(organizationId, userId))) {
    res.status(403).json({ detail: 'Требуются права владельца или администратора организации' });
    return;
  }
  const rawUserId = Number(req.body?.user_id || 0);
  const username = req.body?.username
    ? String(req.body.username).trim().replace(/^@/, '').toLowerCase()
    : undefined;
  const targetUserId = await findActiveOrganizationUserIdFromPostgres({
    userId: Number.isInteger(rawUserId) && rawUserId > 0 ? rawUserId : undefined,
    username,
  });
  if (!targetUserId) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  const role = req.body?.role === 'admin' ? 'admin' : 'member';
  const added = await addOrganizationMemberInPostgres({
    organizationId, actorUserId: userId, userId: targetUserId, role,
    isSystemAdmin: await isSystemAdminForOrganizationsFromPostgres(userId), now: nowIso(),
  });
  if (!added) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  res.json({ organization: await getOrganizationView(organizationId, userId, true) });
}));

postgresOrganizationsRouter.delete('/:org_id/members/:user_id', requireUser, asyncRoute(async (req, res) => {
  const organizationId = parsePositiveId(req.params.org_id);
  if (organizationId === null) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const targetUserId = parsePositiveId(req.params.user_id);
  if (targetUserId === null) {
    res.status(404).json({ detail: 'Участник не найден' });
    return;
  }
  const userId = req.userId!;
  if (!(await getOrganizationFromPostgres(organizationId))) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const removed = await removeOrganizationMemberInPostgres({
    organizationId, actorUserId: userId, userId: targetUserId,
    isSystemAdmin: await isSystemAdminForOrganizationsFromPostgres(userId), now: nowIso(),
  });
  if (!removed) {
    res.status(404).json({ detail: 'Участник не найден' });
    return;
  }
  res.json({ message: 'Участник удалён' });
}));

postgresOrganizationsRouter.post('/:org_id/workspaces', requireUser, asyncRoute(async (req, res) => {
  const organizationId = parsePositiveId(req.params.org_id);
  if (organizationId === null) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const workspaceId = parsePositiveId(req.body?.workspace_id);
  if (workspaceId === null) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return;
  }
  const userId = req.userId!;
  if (!(await getOrganizationFromPostgres(organizationId))) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  await linkWorkspaceToOrganizationInPostgres({
    organizationId, workspaceId, actorUserId: userId,
    isSystemAdmin: await isSystemAdminForOrganizationsFromPostgres(userId), now: nowIso(),
  });
  res.json({ organization: await getOrganizationView(organizationId, userId, true) });
}));

postgresOrganizationsRouter.delete('/:org_id/workspaces/:workspace_id', requireUser, asyncRoute(async (req, res) => {
  const organizationId = parsePositiveId(req.params.org_id);
  if (organizationId === null) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const workspaceId = parsePositiveId(req.params.workspace_id);
  if (workspaceId === null) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return;
  }
  const userId = req.userId!;
  if (!(await getOrganizationFromPostgres(organizationId))) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  await unlinkWorkspaceFromOrganizationInPostgres({
    organizationId, workspaceId, actorUserId: userId,
    isSystemAdmin: await isSystemAdminForOrganizationsFromPostgres(userId), now: nowIso(),
  });
  res.json({ organization: await getOrganizationView(organizationId, userId, true) });
}));

postgresOrganizationsRouter.get('/:org_id/quota', requireUser, asyncRoute(async (req, res) => {
  const organizationId = parsePositiveId(req.params.org_id);
  if (organizationId === null) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const userId = req.userId!;
  const view = await getOrganizationView(organizationId, userId, false);
  if (!view) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!(await canReadOrganization(organizationId, userId))) {
    res.status(403).json({ detail: 'Нет доступа к этой организации' });
    return;
  }
  res.json({ quota: view.quota });
}));

postgresOrganizationsRouter.post('/:org_id/retention/apply', requireUser, asyncRoute(async (req, res) => {
  const organizationId = parsePositiveId(req.params.org_id);
  if (organizationId === null) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const userId = req.userId!;
  if (!(await getOrganizationFromPostgres(organizationId))) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const result = await applyOrganizationRetentionInPostgres({
    organizationId, actorUserId: userId,
    isSystemAdmin: await isSystemAdminForOrganizationsFromPostgres(userId), now: nowIso(),
  });
  res.json({
    removed_messages: result.removedMessages,
    retention_days: result.retentionDays,
    ...(result.retentionDays === 0 ? { message: 'Бессрочное хранение включено' } : {}),
  });
}));

postgresOrganizationsRouter.get('/:org_id/audit', requireUser, asyncRoute(async (req, res) => {
  const organizationId = parsePositiveId(req.params.org_id);
  if (organizationId === null) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const userId = req.userId!;
  if (!(await getOrganizationFromPostgres(organizationId))) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!(await canAdminOrganization(organizationId, userId))) {
    res.status(403).json({ detail: 'Журнал аудита организации доступен только администраторам' });
    return;
  }
  const limit = clampInt(req.query.limit, 50, 1, 200);
  const entries = await listOrganizationAuditFromPostgres(organizationId, limit);
  res.json({ entries: entries.map((entry) => ({
    id: entry.id,
    org_id: entry.organization_id,
    user_id: entry.user_id,
    username: entry.username,
    action: entry.action,
    details: entry.details,
    created_at: entry.created_at,
  })) });
}));
