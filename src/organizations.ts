import { Router, type Response } from 'express';
import { getClientIp, requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { isSystemAdmin } from './chatService.ts';
import { logAction } from './logging.ts';
import { db, getChatMessages, nowIso, setMessageDeletedFlag } from './store.ts';
import type { OrganizationSnapshot } from './db/organizationRepository.ts';

export const organizationsRouter = Router();

export type OrgRole = 'owner' | 'admin' | 'member';

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const DEFAULT_QUOTA_MB = 1024;
const MIN_QUOTA_MB = 10;
const MAX_QUOTA_MB = 102_400;
const DEFAULT_RETENTION_DAYS = 365;
const MAX_RETENTION_DAYS = 3650;
const MAX_AUDIT_PER_ORG = 1000;

export interface OrganizationRecord {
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

export interface OrgMemberRecord {
  org_id: number;
  user_id: number;
  role: OrgRole;
  joined_at: string;
}

export interface OrgAuditEntry {
  id: number;
  org_id: number;
  user_id: number | null;
  username: string | null;
  action: string;
  details: string;
  created_at: string;
}

const orgsById = new Map<number, OrganizationRecord>();
const orgsBySlug = new Map<string, number>();
const membersByOrg = new Map<number, Map<number, OrgMemberRecord>>();
const workspaceIdsByOrg = new Map<number, Set<number>>();
const orgIdByWorkspace = new Map<number, number>();
const workspaceLinkMetadata = new Map<number, { linked_by: number; linked_at: string }>();
const auditByOrg = new Map<number, OrgAuditEntry[]>();
let orgSeq = 0;
let orgAuditSeq = 0;

export function resetOrganizationsForTests(): void {
  orgsById.clear();
  orgsBySlug.clear();
  membersByOrg.clear();
  workspaceIdsByOrg.clear();
  orgIdByWorkspace.clear();
  workspaceLinkMetadata.clear();
  auditByOrg.clear();
  orgSeq = 0;
  orgAuditSeq = 0;
}

export function exportOrganizationsSnapshotFromMemory(): OrganizationSnapshot {
  return {
    organizations: Array.from(orgsById.values()).map((org) => ({ ...org })),
    members: Array.from(membersByOrg.values()).flatMap((members) =>
      Array.from(members.values()).map((member) => ({
        organization_id: member.org_id,
        user_id: member.user_id,
        role: member.role,
        joined_at: member.joined_at,
      }))
    ),
    workspaces: Array.from(orgIdByWorkspace.entries()).flatMap(([workspaceId, organizationId]) => {
      const organization = orgsById.get(organizationId);
      if (!organization) return [];
      const metadata = workspaceLinkMetadata.get(workspaceId);
      return [{
        organization_id: organizationId,
        workspace_id: workspaceId,
        linked_by: metadata?.linked_by ?? organization.owner_id,
        linked_at: metadata?.linked_at ?? organization.updated_at,
      }];
    }),
    audit: Array.from(auditByOrg.values()).flatMap((entries) =>
      entries.map((entry) => ({
        id: entry.id,
        organization_id: entry.org_id,
        user_id: entry.user_id,
        username: entry.username,
        action: entry.action,
        details: entry.details,
        created_at: entry.created_at,
      }))
    ),
  };
}

export function restoreOrganizationsSnapshotToMemory(snapshot: OrganizationSnapshot): void {
  resetOrganizationsForTests();
  const validOrganizations = new Set<number>();
  for (const organization of snapshot.organizations) {
    if (
      !Number.isInteger(organization.id) || organization.id <= 0 || orgsById.has(organization.id) ||
      !organization.slug || !organization.name || orgsBySlug.has(organization.slug)
    ) continue;
    const restored = { ...organization };
    orgsById.set(restored.id, restored);
    orgsBySlug.set(restored.slug, restored.id);
    workspaceIdsByOrg.set(restored.id, new Set<number>());
    validOrganizations.add(restored.id);
    orgSeq = Math.max(orgSeq, restored.id);
  }

  const validRoles = new Set<OrgRole>(['owner', 'admin', 'member']);
  for (const member of snapshot.members) {
    if (!validOrganizations.has(member.organization_id) ||
        !Number.isInteger(member.user_id) || member.user_id <= 0 ||
        !validRoles.has(member.role as OrgRole)) continue;
    const organization = orgsById.get(member.organization_id)!;
    const role: OrgRole = member.user_id === organization.owner_id
      ? 'owner'
      : member.role === 'owner' ? 'member' : member.role as OrgRole;
    let members = membersByOrg.get(member.organization_id);
    if (!members) {
      members = new Map<number, OrgMemberRecord>();
      membersByOrg.set(member.organization_id, members);
    }
    members.set(member.user_id, {
      org_id: member.organization_id,
      user_id: member.user_id,
      role,
      joined_at: member.joined_at || organization.created_at,
    });
  }

  for (const organization of orgsById.values()) {
    let members = membersByOrg.get(organization.id);
    if (!members) {
      members = new Map<number, OrgMemberRecord>();
      membersByOrg.set(organization.id, members);
    }
    const owner = members.get(organization.owner_id);
    if (owner) owner.role = 'owner';
    else members.set(organization.owner_id, {
      org_id: organization.id,
      user_id: organization.owner_id,
      role: 'owner',
      joined_at: organization.created_at,
    });
  }

  for (const link of snapshot.workspaces) {
    if (!validOrganizations.has(link.organization_id) ||
        !Number.isInteger(link.workspace_id) || link.workspace_id <= 0 ||
        orgIdByWorkspace.has(link.workspace_id)) continue;
    const organization = orgsById.get(link.organization_id)!;
    const linkedBy = Number.isInteger(link.linked_by) && link.linked_by > 0
      ? link.linked_by
      : organization.owner_id;
    orgIdByWorkspace.set(link.workspace_id, link.organization_id);
    workspaceIdsByOrg.get(link.organization_id)!.add(link.workspace_id);
    workspaceLinkMetadata.set(link.workspace_id, {
      linked_by: linkedBy,
      linked_at: link.linked_at || organization.created_at,
    });
  }

  const auditIds = new Set<number>();
  for (const entry of snapshot.audit) {
    if (!validOrganizations.has(entry.organization_id) ||
        !Number.isInteger(entry.id) || entry.id <= 0 || auditIds.has(entry.id)) continue;
    auditIds.add(entry.id);
    const restored: OrgAuditEntry = {
      id: entry.id,
      org_id: entry.organization_id,
      user_id: entry.user_id,
      username: entry.username,
      action: entry.action,
      details: sanitizeAuditDetails(entry.details),
      created_at: entry.created_at,
    };
    let entries = auditByOrg.get(entry.organization_id);
    if (!entries) {
      entries = [];
      auditByOrg.set(entry.organization_id, entries);
    }
    entries.push(restored);
    orgAuditSeq = Math.max(orgAuditSeq, entry.id);
  }
  for (const entries of auditByOrg.values()) {
    entries.sort((a, b) => a.id - b.id);
    if (entries.length > MAX_AUDIT_PER_ORG) entries.splice(0, entries.length - MAX_AUDIT_PER_ORG);
  }
}

function sanitizeAuditDetails(details: string): string {
  return String(details || '')
    .replace(/[\r\n\0]+/g, ' ')
    .trim()
    .slice(0, 300);
}

function trySanitizeText(raw: unknown): { ok: true; value: string } | { ok: false; detail: string } {
  try {
    return { ok: true, value: sanitizeText(String(raw ?? '')) };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : 'Некорректный текст' };
  }
}

export function recordOrgAudit(orgId: number, userId: number | null, action: string, details: string): OrgAuditEntry {
  const user = userId ? db.users.get(userId) : undefined;
  const entry: OrgAuditEntry = {
    id: ++orgAuditSeq,
    org_id: orgId,
    user_id: userId,
    username: user?.username || null,
    action,
    details: sanitizeAuditDetails(details),
    created_at: nowIso(),
  };
  let list = auditByOrg.get(orgId);
  if (!list) {
    list = [];
    auditByOrg.set(orgId, list);
  }
  list.push(entry);
  while (list.length > MAX_AUDIT_PER_ORG) {
    list.shift();
  }
  return entry;
}

function getOrgMember(orgId: number, userId: number): OrgMemberRecord | undefined {
  return membersByOrg.get(orgId)?.get(userId);
}

function isOrgAdmin(orgId: number, userId: number): boolean {
  if (isSystemAdmin(userId)) return true;
  const role = getOrgMember(orgId, userId)?.role;
  return role === 'owner' || role === 'admin';
}

function getOrgChatIds(orgId: number): Set<number> {
  const chatIds = new Set<number>();
  const wsSet = workspaceIdsByOrg.get(orgId);
  if (!wsSet) return chatIds;
  for (const wsId of wsSet) {
    const wsChats = db.workspaceChats.get(wsId);
    if (!wsChats) continue;
    for (const cid of wsChats.keys()) {
      chatIds.add(cid);
    }
  }
  return chatIds;
}

export function computeOrgStorageUsageBytes(orgId: number): number {
  const chatIds = getOrgChatIds(orgId);
  const seenFiles = new Set<number>();
  let totalBytes = 0;
  for (const cid of chatIds) {
    const msgs = getChatMessages(cid);
    for (const m of msgs) {
      if (m.is_deleted || !m.file_id || seenFiles.has(m.file_id)) continue;
      const f = db.files.get(m.file_id);
      if (f) {
        seenFiles.add(f.id);
        totalBytes += Number(f.stored_size || f.size || 0);
      }
    }
  }
  return totalBytes;
}

export function checkOrgQuota(orgId: number, additionalBytes = 0) {
  const org = orgsById.get(orgId);
  if (!org) return null;
  const usedBytes = computeOrgStorageUsageBytes(orgId);
  const quotaBytes = org.storage_quota_mb * 1024 * 1024;
  const projected = usedBytes + Math.max(0, additionalBytes);
  return {
    org_id: orgId,
    used_bytes: usedBytes,
    quota_bytes: quotaBytes,
    storage_quota_mb: org.storage_quota_mb,
    used_percent: quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 1000) / 10) : 0,
    retention_days: org.retention_days,
    is_over_quota: projected > quotaBytes,
  };
}

function serializeOrgSummary(org: OrganizationRecord, viewerId: number) {
  const member = getOrgMember(org.id, viewerId);
  const membersMap = membersByOrg.get(org.id);
  const wsSet = workspaceIdsByOrg.get(org.id);
  const quota = checkOrgQuota(org.id, 0);
  return {
    id: org.id,
    slug: org.slug,
    name: org.name,
    description: org.description,
    owner_id: org.owner_id,
    my_role: member?.role ?? null,
    member_count: membersMap ? membersMap.size : 0,
    workspace_count: wsSet ? wsSet.size : 0,
    storage_quota_mb: org.storage_quota_mb,
    retention_days: org.retention_days,
    quota,
    created_at: org.created_at,
    updated_at: org.updated_at,
  };
}

function serializeOrgDetail(org: OrganizationRecord, viewerId: number) {
  const membersMap = membersByOrg.get(org.id);
  const members = membersMap
    ? Array.from(membersMap.values()).map((m) => {
        const u = db.users.get(m.user_id);
        return {
          user_id: m.user_id,
          username: u?.username || `user_${m.user_id}`,
          display_name: u?.display_name || null,
          role: m.role,
          joined_at: m.joined_at,
        };
      })
    : [];
  const wsSet = workspaceIdsByOrg.get(org.id);
  const workspaces = wsSet
    ? Array.from(wsSet)
        .map((wsId) => db.workspaces.get(wsId))
        .filter((w): w is NonNullable<typeof w> => Boolean(w))
        .map((w) => ({ id: w.id, name: w.name, color: w.color }))
    : [];
  return {
    ...serializeOrgSummary(org, viewerId),
    members,
    workspaces,
  };
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

organizationsRouter.get('/', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const sysAdmin = isSystemAdmin(userId);
  const list = Array.from(orgsById.values())
    .filter((o) => sysAdmin || Boolean(getOrgMember(o.id, userId)))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((o) => serializeOrgSummary(o, userId));
  res.json({ organizations: list });
});

organizationsRouter.post('/', requireUser, (req: AuthenticatedRequest, res: Response) => {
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
  if (orgsBySlug.has(slug)) {
    res.status(409).json({ detail: 'Организация с таким slug уже существует' });
    return;
  }
  let description: string | null = null;
  if (req.body?.description) {
    const parsedDesc = trySanitizeText(req.body.description);
    if (!parsedDesc.ok) {
      res.status(400).json({ detail: parsedDesc.detail });
      return;
    }
    description = parsedDesc.value.slice(0, 280) || null;
  }
  const quotaMb = clampInt(req.body?.storage_quota_mb, DEFAULT_QUOTA_MB, MIN_QUOTA_MB, MAX_QUOTA_MB);
  const retentionDays = clampInt(req.body?.retention_days, DEFAULT_RETENTION_DAYS, 0, MAX_RETENTION_DAYS);

  const now = nowIso();
  const id = ++orgSeq;
  const org: OrganizationRecord = {
    id,
    slug,
    name,
    description,
    owner_id: userId,
    storage_quota_mb: quotaMb,
    retention_days: retentionDays,
    created_at: now,
    updated_at: now,
  };
  orgsById.set(id, org);
  orgsBySlug.set(slug, id);
  const mMap = new Map<number, OrgMemberRecord>();
  mMap.set(userId, { org_id: id, user_id: userId, role: 'owner', joined_at: now });
  membersByOrg.set(id, mMap);
  workspaceIdsByOrg.set(id, new Set<number>());

  recordOrgAudit(id, userId, 'org_created', `slug=${slug} quota_mb=${quotaMb} retention_days=${retentionDays}`);
  logAction(userId, 'org_created', `org_id=${id} slug=${slug}`, getClientIp(req));
  res.json({ organization: serializeOrgDetail(org, userId) });
});

organizationsRouter.get('/:org_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const orgId = Number(req.params.org_id);
  const org = orgsById.get(orgId);
  if (!org) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!getOrgMember(orgId, req.userId!) && !isSystemAdmin(req.userId!)) {
    res.status(403).json({ detail: 'Нет доступа к этой организации' });
    return;
  }
  res.json({ organization: serializeOrgDetail(org, req.userId!) });
});

organizationsRouter.put('/:org_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const orgId = Number(req.params.org_id);
  const userId = req.userId!;
  const org = orgsById.get(orgId);
  if (!org) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!isOrgAdmin(orgId, userId)) {
    res.status(403).json({ detail: 'Требуются права владельца или администратора организации' });
    return;
  }
  if (req.body?.name !== undefined) {
    const parsedName = trySanitizeText(String(req.body.name || '').trim());
    if (!parsedName.ok) {
      res.status(400).json({ detail: parsedName.detail });
      return;
    }
    const nextName = parsedName.value.slice(0, 80);
    if (!nextName) {
      res.status(400).json({ detail: 'Название не может быть пустым' });
      return;
    }
    org.name = nextName;
  }
  if (req.body?.description !== undefined) {
    if (req.body.description) {
      const parsedDesc = trySanitizeText(req.body.description);
      if (!parsedDesc.ok) {
        res.status(400).json({ detail: parsedDesc.detail });
        return;
      }
      org.description = parsedDesc.value.slice(0, 280) || null;
    } else {
      org.description = null;
    }
  }
  if (req.body?.storage_quota_mb !== undefined) {
    org.storage_quota_mb = clampInt(req.body.storage_quota_mb, org.storage_quota_mb, MIN_QUOTA_MB, MAX_QUOTA_MB);
  }
  if (req.body?.retention_days !== undefined) {
    org.retention_days = clampInt(req.body.retention_days, org.retention_days, 0, MAX_RETENTION_DAYS);
  }
  org.updated_at = nowIso();
  recordOrgAudit(orgId, userId, 'org_updated', `quota_mb=${org.storage_quota_mb} retention_days=${org.retention_days}`);
  res.json({ organization: serializeOrgDetail(org, userId) });
});

organizationsRouter.delete('/:org_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const orgId = Number(req.params.org_id);
  const userId = req.userId!;
  const org = orgsById.get(orgId);
  if (!org) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const role = getOrgMember(orgId, userId)?.role;
  if (role !== 'owner' && !isSystemAdmin(userId)) {
    res.status(403).json({ detail: 'Удалить организацию может только владелец' });
    return;
  }
  const wsSet = workspaceIdsByOrg.get(orgId);
  if (wsSet) {
    for (const wsId of wsSet) {
      orgIdByWorkspace.delete(wsId);
      workspaceLinkMetadata.delete(wsId);
    }
  }
  workspaceIdsByOrg.delete(orgId);
  membersByOrg.delete(orgId);
  auditByOrg.delete(orgId);
  orgsBySlug.delete(org.slug);
  orgsById.delete(orgId);
  logAction(userId, 'org_deleted', `org_id=${orgId}`, getClientIp(req));
  res.json({ message: 'Организация удалена' });
});

organizationsRouter.post('/:org_id/members', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const orgId = Number(req.params.org_id);
  const userId = req.userId!;
  const org = orgsById.get(orgId);
  if (!org) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!isOrgAdmin(orgId, userId)) {
    res.status(403).json({ detail: 'Требуются права владельца или администратора организации' });
    return;
  }
  let targetId = Number(req.body?.user_id || 0);
  if ((!Number.isInteger(targetId) || targetId <= 0) && req.body?.username) {
    const uname = String(req.body.username).trim().replace(/^@/, '').toLowerCase();
    targetId = db.usersByUsername.get(uname) || 0;
  }
  const targetUser = targetId > 0 ? db.users.get(targetId) : undefined;
  if (!targetUser || !targetUser.is_active) {
    res.status(404).json({ detail: 'Пользователь не найден' });
    return;
  }
  const nextRole: OrgRole = req.body?.role === 'admin' ? 'admin' : 'member';
  let mMap = membersByOrg.get(orgId);
  if (!mMap) {
    mMap = new Map<number, OrgMemberRecord>();
    membersByOrg.set(orgId, mMap);
  }
  const existing = mMap.get(targetUser.id);
  if (existing) {
    if (existing.role !== 'owner') existing.role = nextRole;
  } else {
    mMap.set(targetUser.id, { org_id: orgId, user_id: targetUser.id, role: nextRole, joined_at: nowIso() });
  }
  recordOrgAudit(orgId, userId, 'org_member_added', `target=${targetUser.username} role=${nextRole}`);
  res.json({ organization: serializeOrgDetail(org, userId) });
});

organizationsRouter.post('/:org_id/transfer-ownership', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const orgId = Number(req.params.org_id);
  const targetUserId = Number(req.body?.user_id);
  const userId = req.userId!;
  const organization = orgsById.get(orgId);
  if (!organization) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0 || targetUserId === userId) {
    res.status(400).json({ detail: 'Укажите другого участника организации' });
    return;
  }
  if (organization.owner_id !== userId || getOrgMember(orgId, userId)?.role !== 'owner') {
    res.status(403).json({ detail: 'Передать владение может только текущий владелец' });
    return;
  }
  const target = getOrgMember(orgId, targetUserId);
  const targetUser = db.users.get(targetUserId);
  if (!target || !targetUser || !targetUser.is_active) {
    res.status(404).json({ detail: 'Новый владелец должен быть активным участником организации' });
    return;
  }
  const members = membersByOrg.get(orgId)!;
  const now = nowIso();
  members.set(userId, { ...getOrgMember(orgId, userId)!, role: 'admin' });
  members.set(targetUserId, { ...target, role: 'owner' });
  organization.owner_id = targetUserId;
  organization.updated_at = now;
  recordOrgAudit(orgId, userId, 'org_ownership_transferred',
    `from_user_id=${userId} to_user_id=${targetUserId}`);
  logAction(userId, 'org_ownership_transferred',
    `org_id=${orgId} to_user_id=${targetUserId}`, getClientIp(req));
  res.json({ organization: serializeOrgDetail(organization, userId) });
});

organizationsRouter.delete('/:org_id/members/:user_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const orgId = Number(req.params.org_id);
  const targetUserId = Number(req.params.user_id);
  const userId = req.userId!;
  const org = orgsById.get(orgId);
  if (!org) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  const target = getOrgMember(orgId, targetUserId);
  if (!target) {
    res.status(404).json({ detail: 'Участник не найден' });
    return;
  }
  if (targetUserId !== userId && !isOrgAdmin(orgId, userId)) {
    res.status(403).json({ detail: 'Нет прав на удаление участника' });
    return;
  }
  if (target.role === 'owner' && !isSystemAdmin(userId)) {
    res.status(400).json({ detail: 'Владельца нельзя удалить из организации' });
    return;
  }
  membersByOrg.get(orgId)?.delete(targetUserId);
  recordOrgAudit(orgId, userId, 'org_member_removed', `target_user_id=${targetUserId}`);
  res.json({ message: 'Участник удалён' });
});

organizationsRouter.post('/:org_id/workspaces', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const orgId = Number(req.params.org_id);
  const wsId = Number(req.body?.workspace_id);
  const userId = req.userId!;
  const org = orgsById.get(orgId);
  if (!org) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!isOrgAdmin(orgId, userId)) {
    res.status(403).json({ detail: 'Требуются права владельца или администратора организации' });
    return;
  }
  const ws = Number.isInteger(wsId) && wsId > 0 ? db.workspaces.get(wsId) : undefined;
  if (!ws) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return;
  }
  const wsMember = db.workspaceMembers.get(wsId)?.get(userId);
  if (!wsMember && !isSystemAdmin(userId)) {
    res.status(403).json({ detail: 'Нет доступа к подключаемому рабочему пространству' });
    return;
  }
  // Strict tenant boundary: a workspace can belong to at most ONE organization
  const existingOrgId = orgIdByWorkspace.get(wsId);
  if (existingOrgId !== undefined && existingOrgId !== orgId) {
    res.status(409).json({ detail: 'Это рабочее пространство уже привязано к другой организации' });
    return;
  }
  let set = workspaceIdsByOrg.get(orgId);
  if (!set) {
    set = new Set<number>();
    workspaceIdsByOrg.set(orgId, set);
  }
  set.add(wsId);
  orgIdByWorkspace.set(wsId, orgId);
  if (!workspaceLinkMetadata.has(wsId)) {
    workspaceLinkMetadata.set(wsId, { linked_by: userId, linked_at: nowIso() });
  }
  recordOrgAudit(orgId, userId, 'org_workspace_linked', `workspace_id=${wsId}`);
  res.json({ organization: serializeOrgDetail(org, userId) });
});

organizationsRouter.delete('/:org_id/workspaces/:workspace_id', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const orgId = Number(req.params.org_id);
  const wsId = Number(req.params.workspace_id);
  const userId = req.userId!;
  if (!orgsById.has(orgId)) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!isOrgAdmin(orgId, userId)) {
    res.status(403).json({ detail: 'Требуются права владельца или администратора организации' });
    return;
  }
  workspaceIdsByOrg.get(orgId)?.delete(wsId);
  if (orgIdByWorkspace.get(wsId) === orgId) {
    orgIdByWorkspace.delete(wsId);
    workspaceLinkMetadata.delete(wsId);
  }
  recordOrgAudit(orgId, userId, 'org_workspace_unlinked', `workspace_id=${wsId}`);
  res.json({ organization: serializeOrgDetail(orgsById.get(orgId)!, userId) });
});

organizationsRouter.get('/:org_id/quota', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const orgId = Number(req.params.org_id);
  if (!orgsById.has(orgId)) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!getOrgMember(orgId, req.userId!) && !isSystemAdmin(req.userId!)) {
    res.status(403).json({ detail: 'Нет доступа к этой организации' });
    return;
  }
  res.json({ quota: checkOrgQuota(orgId, 0) });
});

organizationsRouter.post('/:org_id/retention/apply', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const orgId = Number(req.params.org_id);
  const userId = req.userId!;
  const org = orgsById.get(orgId);
  if (!org) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!isOrgAdmin(orgId, userId)) {
    res.status(403).json({ detail: 'Требуются права владельца или администратора организации' });
    return;
  }
  if (org.retention_days <= 0) {
    res.json({ removed_messages: 0, retention_days: 0, message: 'Бессрочное хранение включено' });
    return;
  }
  const cutoffMs = Date.now() - org.retention_days * 86_400_000;
  const orgChats = getOrgChatIds(orgId);
  let removedMessages = 0;

  for (const cid of orgChats) {
    const chat = db.chats.get(cid);
    const pinned = new Set<number>(Array.isArray(chat?.pinned_message_ids) ? chat!.pinned_message_ids! : []);
    if (chat?.pinned_message_id) pinned.add(chat.pinned_message_id);
    for (const m of getChatMessages(cid)) {
      if (m.is_deleted || pinned.has(m.id)) continue;
      const createdMs = Date.parse(m.created_at || '');
      if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
        setMessageDeletedFlag(m, 1);
        m.deleted_by = userId;
        removedMessages += 1;
      }
    }
  }
  recordOrgAudit(orgId, userId, 'org_retention_applied', `days=${org.retention_days} removed_messages=${removedMessages}`);
  res.json({ removed_messages: removedMessages, retention_days: org.retention_days });
});

organizationsRouter.get('/:org_id/audit', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const orgId = Number(req.params.org_id);
  const userId = req.userId!;
  if (!orgsById.has(orgId)) {
    res.status(404).json({ detail: 'Организация не найдена' });
    return;
  }
  if (!isOrgAdmin(orgId, userId)) {
    res.status(403).json({ detail: 'Журнал аудита организации доступен только администраторам' });
    return;
  }
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
  const entries = (auditByOrg.get(orgId) || []).slice(-limit).reverse();
  res.json({ entries });
});
