import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { getClientIp, requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { isSystemAdmin, resolveChatTitleForViewer } from './chatService.ts';
import { logAction } from './logging.ts';
import { DatabasePersistenceError } from './db/repository.ts';
import {
  addWorkspaceMemberInPostgres,
  createWorkspaceInPostgres,
  deleteWorkspaceInPostgres,
  getWorkspaceDetailFromPostgres,
  getWorkspaceFromPostgres,
  getWorkspaceMemberIdsFromPostgres,
  getWorkspaceRoleFromPostgres,
  isPostgresWorkspacePersistenceActive,
  isSystemAdminFromPostgres,
  joinWorkspaceByInviteInPostgres,
  linkChatToWorkspaceInPostgres,
  listWorkspaceSummariesFromPostgres,
  removeWorkspaceMemberInPostgres,
  unlinkChatFromWorkspaceInPostgres,
  updateWorkspaceInPostgres,
  WorkspaceRepositoryActionError,
} from './db/workspaceRepository.ts';
import {
  db,
  getChatMembers,
  isChatMember,
  nowIso,
  type WorkspaceChatRecord,
  type WorkspaceMemberRecord,
  type WorkspaceRecord,
  type WorkspaceRole,
} from './store.ts';
import { sendToUser } from './ws.ts';
import { workspaceMediaRouter } from './workspaceMedia.ts';
import { wikiRouter } from './wiki.ts';

export const workspacesRouter = Router();
workspacesRouter.use(workspaceMediaRouter);
workspacesRouter.use(wikiRouter);

export const WORKSPACE_COLORS = [
  '#2563eb',
  '#16a34a',
  '#7c3aed',
  '#d97706',
  '#dc2626',
  '#0891b2',
] as const;

const MAX_WORKSPACE_NAME = 80;
const MAX_WORKSPACE_DESC = 280;

function generateInviteCode(): string {
  return crypto.randomBytes(12).toString('base64url');
}

function normalizeColor(raw: unknown): string {
  const s = String(raw || '').trim().toLowerCase();
  if ((WORKSPACE_COLORS as readonly string[]).includes(s)) return s;
  return WORKSPACE_COLORS[0];
}

function getWorkspaceMember(wsId: number, userId: number): WorkspaceMemberRecord | undefined {
  return db.workspaceMembers.get(wsId)?.get(userId);
}

function isWorkspaceMember(wsId: number, userId: number): boolean {
  return Boolean(getWorkspaceMember(wsId, userId));
}

function isWorkspaceAdmin(wsId: number, userId: number): boolean {
  if (isSystemAdmin(userId)) return true;
  const role = getWorkspaceMember(wsId, userId)?.role;
  return role === 'owner' || role === 'admin';
}

function broadcastWorkspace(wsId: number, payload: unknown, extraUserIds: number[] = []): void {
  const recipients = new Set<number>(extraUserIds);
  const members = db.workspaceMembers.get(wsId);
  if (members) {
    for (const uid of members.keys()) recipients.add(uid);
  }
  for (const uid of recipients) {
    sendToUser(uid, payload);
  }
}

function broadcastWorkspaceToUsers(payload: unknown, userIds: number[]): void {
  for (const userId of new Set(userIds)) sendToUser(userId, payload);
}

function sendWorkspaceDbError(error: unknown, res: Response): void {
  const status = error instanceof WorkspaceRepositoryActionError || error instanceof DatabasePersistenceError ? error.statusCode : 503;
  const detail = error instanceof WorkspaceRepositoryActionError ? error.message : 'Сервис рабочих пространств временно недоступен';
  res.status(status).json({ detail });
}

async function getWorkspaceDbAccess(
  workspaceId: number,
  userId: number
): Promise<{ exists: boolean; role: WorkspaceRole | null; isSystemAdmin: boolean }> {
  if (!Number.isInteger(workspaceId) || workspaceId <= 0) {
    return { exists: false, role: null, isSystemAdmin: false };
  }
  const [workspace, role, isAdmin] = await Promise.all([
    getWorkspaceFromPostgres(workspaceId),
    getWorkspaceRoleFromPostgres(workspaceId, userId),
    isSystemAdminFromPostgres(userId),
  ]);
  return { exists: workspace !== null, role, isSystemAdmin: isAdmin };
}

async function respondWithWorkspaceDbDetail(workspaceId: number, userId: number, res: Response): Promise<void> {
  const workspace = await getWorkspaceDetailFromPostgres(workspaceId, userId);
  if (!workspace) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return;
  }
  res.json({ workspace });
}

function linkMember(wsId: number, record: WorkspaceMemberRecord): void {
  let members = db.workspaceMembers.get(wsId);
  if (!members) {
    members = new Map<number, WorkspaceMemberRecord>();
    db.workspaceMembers.set(wsId, members);
  }
  members.set(record.user_id, record);

  let uSet = db.workspacesByUser.get(record.user_id);
  if (!uSet) {
    uSet = new Set<number>();
    db.workspacesByUser.set(record.user_id, uSet);
  }
  uSet.add(wsId);
}

function unlinkMember(wsId: number, userId: number): void {
  db.workspaceMembers.get(wsId)?.delete(userId);
  const uSet = db.workspacesByUser.get(userId);
  if (uSet) {
    uSet.delete(wsId);
    if (uSet.size === 0) db.workspacesByUser.delete(userId);
  }
}

function linkChat(wsId: number, record: WorkspaceChatRecord): void {
  let chats = db.workspaceChats.get(wsId);
  if (!chats) {
    chats = new Map<number, WorkspaceChatRecord>();
    db.workspaceChats.set(wsId, chats);
  }
  chats.set(record.chat_id, record);

  let cSet = db.workspacesByChat.get(record.chat_id);
  if (!cSet) {
    cSet = new Set<number>();
    db.workspacesByChat.set(record.chat_id, cSet);
  }
  cSet.add(wsId);
}

function unlinkChat(wsId: number, chatId: number): void {
  db.workspaceChats.get(wsId)?.delete(chatId);
  const cSet = db.workspacesByChat.get(chatId);
  if (cSet) {
    cSet.delete(wsId);
    if (cSet.size === 0) db.workspacesByChat.delete(chatId);
  }
}

function serializeWorkspaceSummary(ws: WorkspaceRecord, viewerId: number) {
  const member = getWorkspaceMember(ws.id, viewerId);
  const canManage = isWorkspaceAdmin(ws.id, viewerId);
  const membersMap = db.workspaceMembers.get(ws.id);
  const chatsMap = db.workspaceChats.get(ws.id);
  const chatIds = chatsMap
    ? Array.from(chatsMap.keys()).filter((cid) => db.chats.has(cid))
    : [];
  return {
    id: ws.id,
    name: ws.name,
    description: ws.description,
    color: ws.color,
    owner_id: ws.owner_id,
    my_role: member?.role ?? null,
    member_count: membersMap ? membersMap.size : 0,
    chat_count: chatIds.length,
    chat_ids: chatIds,
    ...(canManage ? { invite_code: ws.invite_code } : {}),
    created_at: ws.created_at,
    updated_at: ws.updated_at,
  };
}

function serializeWorkspaceDetail(ws: WorkspaceRecord, viewerId: number) {
  const summary = serializeWorkspaceSummary(ws, viewerId);
  const membersMap = db.workspaceMembers.get(ws.id);
  const members = membersMap
    ? Array.from(membersMap.values())
        .map((m) => {
          const u = db.users.get(m.user_id);
          return {
            user_id: m.user_id,
            username: u?.username || `user_${m.user_id}`,
            display_name: u?.display_name || null,
            avatar_path: u?.avatar_path || null,
            role: m.role,
            joined_at: m.joined_at,
          };
        })
        .sort((a, b) => {
          const rank: Record<WorkspaceRole, number> = { owner: 0, admin: 1, member: 2 };
          if (rank[a.role] !== rank[b.role]) return rank[a.role] - rank[b.role];
          return a.username.localeCompare(b.username);
        })
    : [];

  const chatsMap = db.workspaceChats.get(ws.id);
  const chats = chatsMap
    ? Array.from(chatsMap.values())
        .map((wc) => {
          const chat = db.chats.get(wc.chat_id);
          if (!chat) return null;
          const chatMembers = getChatMembers(chat.id);
          return {
            chat_id: chat.id,
            title: resolveChatTitleForViewer(chat, chatMembers, viewerId) || `Чат #${chat.id}`,
            kind: chat.kind,
            is_member: isChatMember(chat.id, viewerId),
            added_by: wc.added_by,
            added_at: wc.added_at,
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .sort((a, b) => a.title.localeCompare(b.title))
    : [];

  return {
    ...summary,
    members,
    chats,
  };
}

workspacesRouter.get('/', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const workspaces = await listWorkspaceSummariesFromPostgres(userId);
      res.json({ workspaces, colors: WORKSPACE_COLORS });
    } catch (error) {
      sendWorkspaceDbError(error, res);
    }
    return;
  }
  const wsIds = db.workspacesByUser.get(userId);
  const list: WorkspaceRecord[] = [];
  if (wsIds) {
    for (const id of wsIds) {
      const ws = db.workspaces.get(id);
      if (ws) list.push(ws);
    }
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  res.json({
    workspaces: list.map((ws) => serializeWorkspaceSummary(ws, userId)),
    colors: WORKSPACE_COLORS,
  });
});

workspacesRouter.post('/', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const name = sanitizeText(String(req.body?.name || '').trim());
  if (!name) {
    res.status(400).json({ detail: 'Укажите название рабочего пространства' });
    return;
  }
  if (name.length > MAX_WORKSPACE_NAME) {
    res.status(400).json({ detail: `Максимум ${MAX_WORKSPACE_NAME} символов` });
    return;
  }

  const rawDesc = req.body?.description !== undefined && req.body?.description !== null
    ? sanitizeText(String(req.body.description).trim())
    : '';
  if (rawDesc.length > MAX_WORKSPACE_DESC) {
    res.status(400).json({ detail: `Описание: максимум ${MAX_WORKSPACE_DESC} символов` });
    return;
  }

  const color = normalizeColor(req.body?.color);
  const now = nowIso();
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const inviteCode = generateInviteCode();
      const id = await createWorkspaceInPostgres({
        name, description: rawDesc || null, color, ownerId: userId, inviteCode, now,
      });
      const workspace = await getWorkspaceDetailFromPostgres(id, userId);
      if (!workspace) {
        res.status(503).json({ detail: 'Рабочее пространство создано, но не удалось загрузить его данные' });
        return;
      }
      broadcastWorkspaceToUsers({ event: 'workspaces_updated', workspace_id: id, action: 'created' }, [userId]);
      logAction(userId, 'workspace_created', `workspace_id=${id}`, getClientIp(req));
      res.json({ workspace });
    } catch (error) {
      sendWorkspaceDbError(error, res);
    }
    return;
  }
  const id = ++db.seq.workspace;
  let inviteCode = generateInviteCode();
  while (db.workspacesByInvite.has(inviteCode)) {
    inviteCode = generateInviteCode();
  }

  const ws: WorkspaceRecord = {
    id,
    name,
    description: rawDesc || null,
    color,
    owner_id: userId,
    invite_code: inviteCode,
    created_at: now,
    updated_at: now,
  };
  db.workspaces.set(id, ws);
  db.workspacesByInvite.set(inviteCode, id);
  linkMember(id, {
    workspace_id: id,
    user_id: userId,
    role: 'owner',
    joined_at: now,
  });

  broadcastWorkspace(id, { event: 'workspaces_updated', workspace_id: id, action: 'created' });
  schedulePersistenceFlush();
  logAction(userId, 'workspace_created', `workspace_id=${id}`, getClientIp(req));
  res.json({ workspace: serializeWorkspaceDetail(ws, userId) });
});

workspacesRouter.post('/join', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const code = String(req.body?.invite_code || '').trim();
  if (!code || code.length < 8) {
    res.status(400).json({ detail: 'Введите корректный код приглашения' });
    return;
  }
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const joined = await joinWorkspaceByInviteInPostgres(code, userId, nowIso());
      if (!joined) {
        res.status(404).json({ detail: 'Рабочее пространство не найдено' });
        return;
      }
      const wsId = joined.workspaceId;
      if (joined.joined) {
        const members = await getWorkspaceMemberIdsFromPostgres(wsId);
        broadcastWorkspaceToUsers({ event: 'workspaces_updated', workspace_id: wsId, action: 'member_joined' }, members);
        logAction(userId, 'workspace_joined', `workspace_id=${wsId}`, getClientIp(req));
      }
      await respondWithWorkspaceDbDetail(wsId, userId, res);
    } catch (error) {
      sendWorkspaceDbError(error, res);
    }
    return;
  }
  const wsId = db.workspacesByInvite.get(code);
  const ws = wsId ? db.workspaces.get(wsId) : undefined;
  if (!ws) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return;
  }
  if (!isWorkspaceMember(ws.id, userId)) {
    linkMember(ws.id, {
      workspace_id: ws.id,
      user_id: userId,
      role: 'member',
      joined_at: nowIso(),
    });
    ws.updated_at = nowIso();
    broadcastWorkspace(ws.id, { event: 'workspaces_updated', workspace_id: ws.id, action: 'member_joined' });
    schedulePersistenceFlush();
    logAction(userId, 'workspace_joined', `workspace_id=${ws.id}`, getClientIp(req));
  }
  res.json({ workspace: serializeWorkspaceDetail(ws, userId) });
});

workspacesRouter.get('/:workspace_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const wsId = Number(req.params.workspace_id);
  const userId = req.userId!;
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const access = await getWorkspaceDbAccess(wsId, userId);
      if (!access.exists) {
        res.status(404).json({ detail: 'Рабочее пространство не найдено' });
        return;
      }
      if (!access.role && !access.isSystemAdmin) {
        res.status(403).json({ detail: 'Нет доступа к этому рабочему пространству' });
        return;
      }
      await respondWithWorkspaceDbDetail(wsId, userId, res);
    } catch (error) {
      sendWorkspaceDbError(error, res);
    }
    return;
  }
  const ws = db.workspaces.get(wsId);
  if (!ws) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return;
  }
  if (!isWorkspaceMember(wsId, userId) && !isSystemAdmin(userId)) {
    res.status(403).json({ detail: 'Нет доступа к этому рабочему пространству' });
    return;
  }
  res.json({ workspace: serializeWorkspaceDetail(ws, userId) });
});

workspacesRouter.put('/:workspace_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const wsId = Number(req.params.workspace_id);
  const userId = req.userId!;
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const access = await getWorkspaceDbAccess(wsId, userId);
      if (!access.exists) {
        res.status(404).json({ detail: 'Рабочее пространство не найдено' });
        return;
      }
      if (!(access.role === 'owner' || access.role === 'admin' || access.isSystemAdmin)) {
        res.status(403).json({ detail: 'Требуются права владельца или администратора пространства' });
        return;
      }
      let nextName: string | undefined;
      let nextDescription: string | null | undefined;
      let nextColor: string | undefined;
      if (req.body?.name !== undefined) {
        nextName = sanitizeText(String(req.body.name || '').trim());
        if (!nextName) {
          res.status(400).json({ detail: 'Название не может быть пустым' });
          return;
        }
        if (nextName.length > MAX_WORKSPACE_NAME) {
          res.status(400).json({ detail: `Максимум ${MAX_WORKSPACE_NAME} символов` });
          return;
        }
      }
      if (req.body?.description !== undefined) {
        const value = req.body.description === null ? '' : sanitizeText(String(req.body.description).trim());
        if (value.length > MAX_WORKSPACE_DESC) {
          res.status(400).json({ detail: `Описание: максимум ${MAX_WORKSPACE_DESC} символов` });
          return;
        }
        nextDescription = value || null;
      }
      if (req.body?.color !== undefined) nextColor = normalizeColor(req.body.color);
      await updateWorkspaceInPostgres({
        workspaceId: wsId, actorUserId: userId, name: nextName, description: nextDescription, color: nextColor, now: nowIso(),
      });
      const recipients = await getWorkspaceMemberIdsFromPostgres(wsId);
      broadcastWorkspaceToUsers({ event: 'workspaces_updated', workspace_id: wsId, action: 'updated' }, recipients);
      logAction(userId, 'workspace_updated', `workspace_id=${wsId}`, getClientIp(req));
      await respondWithWorkspaceDbDetail(wsId, userId, res);
    } catch (error) {
      sendWorkspaceDbError(error, res);
    }
    return;
  }
  const ws = db.workspaces.get(wsId);
  if (!ws) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return;
  }
  if (!isWorkspaceAdmin(wsId, userId)) {
    res.status(403).json({ detail: 'Требуются права владельца или администратора пространства' });
    return;
  }

  if (req.body?.name !== undefined) {
    const nextName = sanitizeText(String(req.body.name || '').trim());
    if (!nextName) {
      res.status(400).json({ detail: 'Название не может быть пустым' });
      return;
    }
    if (nextName.length > MAX_WORKSPACE_NAME) {
      res.status(400).json({ detail: `Максимум ${MAX_WORKSPACE_NAME} символов` });
      return;
    }
    ws.name = nextName;
  }

  if (req.body?.description !== undefined) {
    const nextDesc = req.body.description === null ? '' : sanitizeText(String(req.body.description).trim());
    if (nextDesc.length > MAX_WORKSPACE_DESC) {
      res.status(400).json({ detail: `Описание: максимум ${MAX_WORKSPACE_DESC} символов` });
      return;
    }
    ws.description = nextDesc || null;
  }

  if (req.body?.color !== undefined) {
    ws.color = normalizeColor(req.body.color);
  }

  ws.updated_at = nowIso();
  broadcastWorkspace(wsId, { event: 'workspaces_updated', workspace_id: wsId, action: 'updated' });
  schedulePersistenceFlush();
  logAction(userId, 'workspace_updated', `workspace_id=${wsId}`, getClientIp(req));
  res.json({ workspace: serializeWorkspaceDetail(ws, userId) });
});

workspacesRouter.delete('/:workspace_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const wsId = Number(req.params.workspace_id);
  const userId = req.userId!;
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const access = await getWorkspaceDbAccess(wsId, userId);
      if (!access.exists) {
        res.status(404).json({ detail: 'Рабочее пространство не найдено' });
        return;
      }
      if (access.role !== 'owner' && !access.isSystemAdmin) {
        res.status(403).json({ detail: 'Удалить пространство может только владелец' });
        return;
      }
      const affectedUsers = await deleteWorkspaceInPostgres(wsId, userId);
      broadcastWorkspaceToUsers({ event: 'workspaces_updated', workspace_id: wsId, action: 'deleted' }, affectedUsers);
      logAction(userId, 'workspace_deleted', `workspace_id=${wsId}`, getClientIp(req));
      res.json({ message: 'Рабочее пространство удалено' });
    } catch (error) {
      sendWorkspaceDbError(error, res);
    }
    return;
  }
  const ws = db.workspaces.get(wsId);
  if (!ws) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return;
  }
  const member = getWorkspaceMember(wsId, userId);
  if (member?.role !== 'owner' && !isSystemAdmin(userId)) {
    res.status(403).json({ detail: 'Удалить пространство может только владелец' });
    return;
  }

  const affectedUsers = Array.from(db.workspaceMembers.get(wsId)?.keys() || []);
  const linkedChats = Array.from(db.workspaceChats.get(wsId)?.keys() || []);

  db.workspaces.delete(wsId);
  db.workspacesByInvite.delete(ws.invite_code);
  for (const uid of affectedUsers) unlinkMember(wsId, uid);
  db.workspaceMembers.delete(wsId);
  for (const cid of linkedChats) unlinkChat(wsId, cid);
  db.workspaceChats.delete(wsId);

  broadcastWorkspace(wsId, { event: 'workspaces_updated', workspace_id: wsId, action: 'deleted' }, affectedUsers);
  schedulePersistenceFlush();
  logAction(userId, 'workspace_deleted', `workspace_id=${wsId}`, getClientIp(req));
  res.json({ message: 'Рабочее пространство удалено' });
});

workspacesRouter.post('/:workspace_id/members', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const wsId = Number(req.params.workspace_id);
  const userId = req.userId!;
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const access = await getWorkspaceDbAccess(wsId, userId);
      if (!access.exists) {
        res.status(404).json({ detail: 'Рабочее пространство не найдено' });
        return;
      }
      if (!(access.role === 'owner' || access.role === 'admin' || access.isSystemAdmin)) {
        res.status(403).json({ detail: 'Требуются права владельца или администратора пространства' });
        return;
      }
      const rawUserId = Number(req.body?.user_id || 0);
      const targetId = Number.isInteger(rawUserId) && rawUserId > 0 ? rawUserId : undefined;
      const username = !targetId && req.body?.username
        ? String(req.body.username).trim().replace(/^@/, '').toLowerCase()
        : undefined;
      const nextRole: Exclude<WorkspaceRole, 'owner'> = req.body?.role === 'admin' ? 'admin' : 'member';
      const added = await addWorkspaceMemberInPostgres({
        workspaceId: wsId, actorUserId: userId, userId: targetId, username, role: nextRole, now: nowIso(),
      });
      if (!added.found) {
        res.status(404).json({ detail: 'Пользователь не найден' });
        return;
      }
      const recipients = await getWorkspaceMemberIdsFromPostgres(wsId);
      broadcastWorkspaceToUsers({ event: 'workspaces_updated', workspace_id: wsId, action: 'member_added' }, recipients);
      logAction(userId, 'workspace_member_added', `workspace_id=${wsId} target_user=${added.userId}`, getClientIp(req));
      await respondWithWorkspaceDbDetail(wsId, userId, res);
    } catch (error) {
      sendWorkspaceDbError(error, res);
    }
    return;
  }
  const ws = db.workspaces.get(wsId);
  if (!ws) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return;
  }
  if (!isWorkspaceAdmin(wsId, userId)) {
    res.status(403).json({ detail: 'Требуются права владельца или администратора пространства' });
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

  const nextRole: WorkspaceRole = req.body?.role === 'admin' ? 'admin' : 'member';
  const existing = getWorkspaceMember(wsId, targetUser.id);
  if (existing) {
    if (existing.role !== 'owner') existing.role = nextRole;
  } else {
    linkMember(wsId, {
      workspace_id: wsId,
      user_id: targetUser.id,
      role: nextRole,
      joined_at: nowIso(),
    });
  }
  ws.updated_at = nowIso();
  broadcastWorkspace(wsId, { event: 'workspaces_updated', workspace_id: wsId, action: 'member_added' });
  schedulePersistenceFlush();
  logAction(userId, 'workspace_member_added', `workspace_id=${wsId} target_user=${targetUser.id}`, getClientIp(req));
  res.json({ workspace: serializeWorkspaceDetail(ws, userId) });
});

workspacesRouter.delete('/:workspace_id/members/:user_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const wsId = Number(req.params.workspace_id);
  const targetUserId = Number(req.params.user_id);
  const userId = req.userId!;
  if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
    res.status(404).json({ detail: 'Участник не найден' });
    return;
  }
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const access = await getWorkspaceDbAccess(wsId, userId);
      if (!access.exists) {
        res.status(404).json({ detail: 'Рабочее пространство не найдено' });
        return;
      }
      const targetRole = await getWorkspaceRoleFromPostgres(wsId, targetUserId);
      if (!targetRole) {
        res.status(404).json({ detail: 'Участник не найден' });
        return;
      }
      const isSelf = targetUserId === userId;
      if (!isSelf && !(access.role === 'owner' || access.role === 'admin' || access.isSystemAdmin)) {
        res.status(403).json({ detail: 'Нет прав на удаление участника' });
        return;
      }
      if (targetRole === 'owner' && !access.isSystemAdmin) {
        res.status(400).json({ detail: 'Владельца нельзя удалить из пространства' });
        return;
      }
      const recipients = await getWorkspaceMemberIdsFromPostgres(wsId);
      await removeWorkspaceMemberInPostgres(wsId, targetUserId, userId, nowIso());
      broadcastWorkspaceToUsers(
        { event: 'workspaces_updated', workspace_id: wsId, action: 'member_removed' },
        [...recipients, targetUserId]
      );
      logAction(userId, 'workspace_member_removed', `workspace_id=${wsId} target_user=${targetUserId}`, getClientIp(req));
      res.json({ message: 'Участник удалён' });
    } catch (error) {
      sendWorkspaceDbError(error, res);
    }
    return;
  }
  const ws = db.workspaces.get(wsId);
  if (!ws) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return;
  }
  const targetMember = getWorkspaceMember(wsId, targetUserId);
  if (!targetMember) {
    res.status(404).json({ detail: 'Участник не найден' });
    return;
  }
  const isSelf = targetUserId === userId;
  if (!isSelf && !isWorkspaceAdmin(wsId, userId)) {
    res.status(403).json({ detail: 'Нет прав на удаление участника' });
    return;
  }
  if (targetMember.role === 'owner' && !isSystemAdmin(userId)) {
    res.status(400).json({ detail: 'Владельца нельзя удалить из пространства' });
    return;
  }

  unlinkMember(wsId, targetUserId);
  ws.updated_at = nowIso();
  broadcastWorkspace(
    wsId,
    { event: 'workspaces_updated', workspace_id: wsId, action: 'member_removed' },
    [targetUserId]
  );
  schedulePersistenceFlush();
  logAction(userId, 'workspace_member_removed', `workspace_id=${wsId} target_user=${targetUserId}`, getClientIp(req));
  res.json({ message: 'Участник удалён' });
});

workspacesRouter.post('/:workspace_id/chats', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const wsId = Number(req.params.workspace_id);
  const chatId = Number(req.body?.chat_id);
  const userId = req.userId!;
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const access = await getWorkspaceDbAccess(wsId, userId);
      if (!access.exists) {
        res.status(404).json({ detail: 'Рабочее пространство не найдено' });
        return;
      }
      if (!access.role && !access.isSystemAdmin) {
        res.status(403).json({ detail: 'Нет доступа к рабочему пространству' });
        return;
      }
      if (!Number.isInteger(chatId) || chatId <= 0) {
        res.status(404).json({ detail: 'Чат не найден' });
        return;
      }
      const result = await linkChatToWorkspaceInPostgres({
        workspaceId: wsId, chatId, userId, actorUserId: userId, now: nowIso(), allowNonMember: access.isSystemAdmin,
      });
      if (result === 'chat_missing') {
        res.status(404).json({ detail: 'Чат не найден' });
        return;
      }
      if (result === 'not_chat_member') {
        res.status(403).json({ detail: 'Вы должны быть участником добавляемого чата' });
        return;
      }
      if (result === 'workspace_missing') {
        res.status(404).json({ detail: 'Рабочее пространство не найдено' });
        return;
      }
      const recipients = await getWorkspaceMemberIdsFromPostgres(wsId);
      broadcastWorkspaceToUsers({ event: 'workspaces_updated', workspace_id: wsId, action: 'chat_linked' }, recipients);
      logAction(userId, 'workspace_chat_linked', `workspace_id=${wsId} chat_id=${chatId}`, getClientIp(req));
      await respondWithWorkspaceDbDetail(wsId, userId, res);
    } catch (error) {
      sendWorkspaceDbError(error, res);
    }
    return;
  }
  const ws = db.workspaces.get(wsId);
  if (!ws) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return;
  }
  if (!isWorkspaceMember(wsId, userId) && !isSystemAdmin(userId)) {
    res.status(403).json({ detail: 'Нет доступа к рабочему пространству' });
    return;
  }
  const chat = Number.isInteger(chatId) && chatId > 0 ? db.chats.get(chatId) : undefined;
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }
  if (!isChatMember(chatId, userId) && !isSystemAdmin(userId)) {
    res.status(403).json({ detail: 'Вы должны быть участником добавляемого чата' });
    return;
  }

  linkChat(wsId, {
    workspace_id: wsId,
    chat_id: chatId,
    added_by: userId,
    added_at: nowIso(),
  });
  ws.updated_at = nowIso();
  broadcastWorkspace(wsId, { event: 'workspaces_updated', workspace_id: wsId, action: 'chat_linked' });
  schedulePersistenceFlush();
  logAction(userId, 'workspace_chat_linked', `workspace_id=${wsId} chat_id=${chatId}`, getClientIp(req));
  res.json({ workspace: serializeWorkspaceDetail(ws, userId) });
});

workspacesRouter.delete('/:workspace_id/chats/:chat_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const wsId = Number(req.params.workspace_id);
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const access = await getWorkspaceDbAccess(wsId, userId);
      if (!access.exists) {
        res.status(404).json({ detail: 'Рабочее пространство не найдено' });
        return;
      }
      if (!(access.role === 'owner' || access.role === 'admin' || access.isSystemAdmin)) {
        res.status(403).json({ detail: 'Требуются права владельца или администратора пространства' });
        return;
      }
      if (!Number.isInteger(chatId) || chatId <= 0) {
        await respondWithWorkspaceDbDetail(wsId, userId, res);
        return;
      }
      await unlinkChatFromWorkspaceInPostgres(wsId, chatId, userId, nowIso());
      const recipients = await getWorkspaceMemberIdsFromPostgres(wsId);
      broadcastWorkspaceToUsers({ event: 'workspaces_updated', workspace_id: wsId, action: 'chat_unlinked' }, recipients);
      logAction(userId, 'workspace_chat_unlinked', `workspace_id=${wsId} chat_id=${chatId}`, getClientIp(req));
      await respondWithWorkspaceDbDetail(wsId, userId, res);
    } catch (error) {
      sendWorkspaceDbError(error, res);
    }
    return;
  }
  const ws = db.workspaces.get(wsId);
  if (!ws) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return;
  }
  if (!isWorkspaceAdmin(wsId, userId)) {
    res.status(403).json({ detail: 'Требуются права владельца или администратора пространства' });
    return;
  }
  unlinkChat(wsId, chatId);
  ws.updated_at = nowIso();
  broadcastWorkspace(wsId, { event: 'workspaces_updated', workspace_id: wsId, action: 'chat_unlinked' });
  schedulePersistenceFlush();
  logAction(userId, 'workspace_chat_unlinked', `workspace_id=${wsId} chat_id=${chatId}`, getClientIp(req));
  res.json({ workspace: serializeWorkspaceDetail(ws, userId) });
});
