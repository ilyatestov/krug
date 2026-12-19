import type { NextFunction, Response } from 'express';
import { getClientIp, requireUser, type AuthenticatedRequest } from './auth.ts';
import { logSecurityEvent } from './logging.ts';
import { db, type UserRecord } from './store.ts';

export const SYSTEM_ROLES = ['member', 'moderator', 'admin'] as const;
export type SystemRole = (typeof SYSTEM_ROLES)[number];

export type Permission =
  | 'chat:read'
  | 'chat:write'
  | 'message:own_manage'
  | 'thread:reply'
  | 'file:upload'
  | 'message:moderate_delete'
  | 'chat:pin'
  | 'audit:read'
  | 'sessions:read'
  | 'users:read'
  | 'sessions:revoke'
  | 'users:block'
  | 'users:role_change'
  | 'admin:panel'
  | 'backup:manage'
  | 'webhooks:manage';

export const ROLE_LABELS_RU: Record<SystemRole, string> = {
  member: 'Участник',
  moderator: 'Модератор',
  admin: 'Администратор',
};

const MEMBER_PERMISSIONS: readonly Permission[] = [
  'chat:read',
  'chat:write',
  'message:own_manage',
  'thread:reply',
  'file:upload',
];

const MODERATOR_PERMISSIONS: readonly Permission[] = [
  ...MEMBER_PERMISSIONS,
  'message:moderate_delete',
  'chat:pin',
  'audit:read',
  'sessions:read',
  'users:read',
];

const ADMIN_PERMISSIONS: readonly Permission[] = [
  ...MODERATOR_PERMISSIONS,
  'sessions:revoke',
  'users:block',
  'users:role_change',
  'admin:panel',
  'backup:manage',
  'webhooks:manage',
];

export const ROLE_PERMISSIONS: Record<SystemRole, readonly Permission[]> = {
  member: MEMBER_PERMISSIONS,
  moderator: MODERATOR_PERMISSIONS,
  admin: ADMIN_PERMISSIONS,
};

const ROLE_PERMISSION_SETS: Record<SystemRole, Set<Permission>> = {
  member: new Set(MEMBER_PERMISSIONS),
  moderator: new Set(MODERATOR_PERMISSIONS),
  admin: new Set(ADMIN_PERMISSIONS),
};

export function isValidRole(role: string): role is SystemRole {
  return (SYSTEM_ROLES as readonly string[]).includes(role);
}

export function normalizeRole(role: string | null | undefined): SystemRole {
  if (role && isValidRole(role)) return role;
  return 'member';
}

export function hasPermission(userOrRole: Pick<UserRecord, 'role' | 'is_active'> | string | undefined, perm: Permission): boolean {
  if (!userOrRole) return false;
  if (typeof userOrRole === 'string') {
    return ROLE_PERMISSION_SETS[normalizeRole(userOrRole)].has(perm);
  }
  if (!userOrRole.is_active) return false;
  return ROLE_PERMISSION_SETS[normalizeRole(userOrRole.role)].has(perm);
}

export function canModerateMessages(userId: number): boolean {
  const user = db.users.get(userId);
  return hasPermission(user, 'message:moderate_delete');
}

export function countActiveAdmins(): number {
  let count = 0;
  for (const u of db.users.values()) {
    if (u.is_active && u.role === 'admin') count += 1;
  }
  return count;
}

export function requirePermission(perm: Permission) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    void requireUser(req, res, () => {
      const user = req.userId ? db.users.get(req.userId) : undefined;
      if (!user || !hasPermission(user, perm)) {
        logSecurityEvent('unauthorized_permission_access', `perm=${perm} path=${req.path}`, req.userId || null, getClientIp(req));
        res.status(403).json({ detail: `Недостаточно прав (${perm})` });
        return;
      }
      next();
    });
  };
}

export function getRbacMatrixPayload() {
  return {
    roles: SYSTEM_ROLES.map((role) => ({
      role,
      label: ROLE_LABELS_RU[role],
      permissions: [...ROLE_PERMISSIONS[role]],
    })),
  };
}
