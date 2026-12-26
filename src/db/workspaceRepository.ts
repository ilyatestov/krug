import type { PoolClient } from 'pg';
import { isDatabaseConfigured, pool } from './index.ts';
import { runPendingMigrations } from './migrate.ts';
import { DatabasePersistenceError } from './repository.ts';
import {
  db as memDb,
  type WorkspaceChatRecord,
  type WorkspaceMemberRecord,
  type WorkspaceRecord,
  type WorkspaceRole,
} from '../store.ts';

export interface WorkspaceRow {
  id: number;
  name: string;
  description: string | null;
  color: string;
  owner_id: number;
  invite_code: string;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceSummary extends Omit<WorkspaceRow, 'invite_code'> {
  invite_code?: string;
  my_role: WorkspaceRole | null;
  member_count: number;
  chat_count: number;
  chat_ids: number[];
}

export interface WorkspaceDetail extends WorkspaceSummary {
  members: Array<{
    user_id: number;
    username: string;
    display_name: string | null;
    avatar_path: string | null;
    role: WorkspaceRole;
    joined_at: string;
  }>;
  chats: Array<{
    chat_id: number;
    title: string;
    kind: string;
    is_member: boolean;
    added_by: number;
    added_at: string;
  }>;
}

export class WorkspaceRepositoryActionError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'WorkspaceRepositoryActionError';
    this.statusCode = statusCode;
  }
}

function persistenceError(error: unknown): DatabasePersistenceError {
  if (error instanceof DatabasePersistenceError) return error;
  return new DatabasePersistenceError('Не удалось выполнить операцию с рабочим пространством', 503, { cause: error });
}

let legacyWorkspaceImportPromise: Promise<void> | null = null;

async function ensureLegacySnapshotWorkspacesImported(): Promise<void> {
  if (legacyWorkspaceImportPromise) return legacyWorkspaceImportPromise;
  legacyWorkspaceImportPromise = (async () => {
    await runPendingMigrations();
    let client: PoolClient | undefined;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      await client.query('LOCK TABLE public.workspaces IN SHARE ROW EXCLUSIVE MODE');
      const marker = await client.query(
        "SELECT 1 FROM public.schema_migrations WHERE version = 'legacy_workspaces_snapshot_import_v1' LIMIT 1"
      );
      if (marker.rowCount === 0) {
        const existing = await client.query('SELECT COUNT(*)::int AS count FROM public.workspaces');
        if (Number(existing.rows[0]?.count || 0) === 0 && memDb.workspaces.size > 0) {
          for (const workspace of memDb.workspaces.values()) {
            await client.query(
              `INSERT INTO public.workspaces
               (id, name, description, color, owner_id, invite_code, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
               ON CONFLICT (id) DO NOTHING`,
              [workspace.id, workspace.name, workspace.description, workspace.color, workspace.owner_id,
               workspace.invite_code, workspace.created_at, workspace.updated_at]
            );
          }
          for (const [workspaceId, members] of memDb.workspaceMembers) {
            for (const member of members.values()) {
              await client.query(
                `INSERT INTO public.workspace_members (workspace_id, user_id, role, joined_at)
                 VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, user_id) DO NOTHING`,
                [workspaceId, member.user_id, member.role, member.joined_at]
              );
            }
          }
          for (const [workspaceId, chats] of memDb.workspaceChats) {
            for (const linkedChat of chats.values()) {
              await client.query(
                `INSERT INTO public.workspace_chats (workspace_id, chat_id, added_by, added_at)
                 VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, chat_id) DO NOTHING`,
                [workspaceId, linkedChat.chat_id, linkedChat.added_by, linkedChat.added_at]
              );
            }
          }
          await client.query(
            `SELECT setval(pg_get_serial_sequence('public.workspaces', 'id'),
              GREATEST(COALESCE((SELECT MAX(id) FROM public.workspaces), 0), 1),
              EXISTS (SELECT 1 FROM public.workspaces))`
          );
        }
        await client.query(
          "INSERT INTO public.schema_migrations (version, description) VALUES ('legacy_workspaces_snapshot_import_v1', 'One-time import of legacy snapshot workspaces') ON CONFLICT DO NOTHING"
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      if (client) await client.query('ROLLBACK').catch(() => undefined);
      throw persistenceError(error);
    } finally {
      client?.release();
    }
  })();
  try {
    await legacyWorkspaceImportPromise;
  } catch (error) {
    legacyWorkspaceImportPromise = null;
    throw error;
  }
}

export function isPostgresWorkspacePersistenceActive(): boolean {
  if (!isDatabaseConfigured() || process.env['KRUG_DISABLE_DB'] === '1') return false;
  if (process.env['KRUG_ENABLE_DB_TESTS'] === '1') return true;
  return !process.argv.some((arg) => arg.includes('.test.'));
}

async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    if (error instanceof WorkspaceRepositoryActionError) throw error;
    throw persistenceError(error);
  } finally {
    client?.release();
  }
}

const SUMMARY_SELECT = `
  SELECT w.id, w.name, w.description, w.color, w.owner_id, w.invite_code,
         w.created_at, w.updated_at, wm.role AS my_role,
         (SELECT COUNT(*)::int FROM public.workspace_members m WHERE m.workspace_id = w.id) AS member_count,
         (SELECT COUNT(*)::int FROM public.workspace_chats wc JOIN public.chats c ON c.id = wc.chat_id WHERE wc.workspace_id = w.id) AS chat_count,
         COALESCE((SELECT ARRAY_AGG(wc.chat_id ORDER BY wc.chat_id) FROM public.workspace_chats wc JOIN public.chats c ON c.id = wc.chat_id WHERE wc.workspace_id = w.id), ARRAY[]::int[]) AS chat_ids
  FROM public.workspaces w
`;

function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function normalizeSummary(row: Record<string, unknown>, isSystemAdmin = false): WorkspaceSummary {
  return {
    id: Number(row['id']),
    name: String(row['name']),
    description: row['description'] === null ? null : String(row['description']),
    color: String(row['color']),
    owner_id: Number(row['owner_id']),
    ...(isSystemAdmin || row['my_role'] === 'owner' || row['my_role'] === 'admin'
      ? { invite_code: String(row['invite_code']) }
      : {}),
    created_at: toIso(row['created_at']),
    updated_at: toIso(row['updated_at']),
    my_role: row['my_role'] === null || row['my_role'] === undefined ? null : row['my_role'] as WorkspaceRole,
    member_count: Number(row['member_count'] || 0),
    chat_count: Number(row['chat_count'] || 0),
    chat_ids: Array.isArray(row['chat_ids']) ? (row['chat_ids'] as unknown[]).map(Number) : [],
  };
}

export async function listWorkspaceSummariesFromPostgres(userId: number): Promise<WorkspaceSummary[]> {
  await ensureLegacySnapshotWorkspacesImported();
  try {
    const result = await pool.query(
      `${SUMMARY_SELECT}
       JOIN public.workspace_members wm ON wm.workspace_id = w.id
       WHERE wm.user_id = $1
       ORDER BY w.name ASC, w.id ASC`,
      [userId]
    );
    const isAdmin = await isSystemAdminFromPostgres(userId);
    return result.rows.map((row) => normalizeSummary(row, isAdmin));
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function getWorkspaceFromPostgres(workspaceId: number): Promise<WorkspaceRow | null> {
  await ensureLegacySnapshotWorkspacesImported();
  try {
    const result = await pool.query(
      'SELECT id, name, description, color, owner_id, invite_code, created_at, updated_at FROM public.workspaces WHERE id = $1 LIMIT 1',
      [workspaceId]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: Number(row.id), name: String(row.name), description: row.description === null ? null : String(row.description),
      color: String(row.color), owner_id: Number(row.owner_id), invite_code: String(row.invite_code),
      created_at: toIso(row.created_at), updated_at: toIso(row.updated_at),
    };
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function isSystemAdminFromPostgres(userId: number): Promise<boolean> {
  await ensureLegacySnapshotWorkspacesImported();
  try {
    const result = await pool.query("SELECT 1 FROM public.users WHERE id = $1 AND role = 'admin' AND is_active = 1 LIMIT 1", [userId]);
    return result.rowCount === 1;
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function getWorkspaceRoleFromPostgres(workspaceId: number, userId: number): Promise<WorkspaceRole | null> {
  await ensureLegacySnapshotWorkspacesImported();
  try {
    const result = await pool.query(
      'SELECT role FROM public.workspace_members WHERE workspace_id = $1 AND user_id = $2 LIMIT 1',
      [workspaceId, userId]
    );
    return result.rows[0] ? result.rows[0].role as WorkspaceRole : null;
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function getWorkspaceMemberIdsFromPostgres(workspaceId: number): Promise<number[]> {
  await ensureLegacySnapshotWorkspacesImported();
  try {
    const result = await pool.query('SELECT user_id FROM public.workspace_members WHERE workspace_id = $1', [workspaceId]);
    return result.rows.map((row) => Number(row.user_id));
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function getWorkspaceDetailFromPostgres(workspaceId: number, viewerId: number): Promise<WorkspaceDetail | null> {
  await ensureLegacySnapshotWorkspacesImported();
  return transaction(async (client) => {
    // Match mutation lock order (workspace -> user -> membership). Holding the
    // membership row FOR SHARE until the detail read completes prevents a
    // concurrent revocation from racing between authorization and disclosure.
    const workspaceLock = await client.query(
      'SELECT id FROM public.workspaces WHERE id = $1 FOR SHARE',
      [workspaceId]
    );
    if (!workspaceLock.rows[0]) return null;

    const actorResult = await client.query(
      'SELECT role, is_active FROM public.users WHERE id = $1 FOR SHARE',
      [viewerId]
    );
    const actor = actorResult.rows[0];
    if (!actor || Number(actor.is_active) === 0) {
      throw new WorkspaceRepositoryActionError('Доступ запрещен', 403);
    }
    const membershipResult = await client.query(
      'SELECT role FROM public.workspace_members WHERE workspace_id = $1 AND user_id = $2 /* workspace_detail_acl_wait */ FOR SHARE',
      [workspaceId, viewerId]
    );
    const viewerRole = membershipResult.rows[0]?.role == null
      ? null
      : membershipResult.rows[0].role as WorkspaceRole;
    const isSystemAdmin = actor.role === 'admin';
    if (!viewerRole && !isSystemAdmin) {
      throw new WorkspaceRepositoryActionError('Нет доступа к рабочему пространству', 403);
    }

    const summaryResult = await client.query(
      `${SUMMARY_SELECT}
       LEFT JOIN public.workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = $2
       WHERE w.id = $1
       LIMIT 1`,
      [workspaceId, viewerId]
    );
    const summaryRow = summaryResult.rows[0];
    if (!summaryRow) return null;
    const summary = normalizeSummary(summaryRow, isSystemAdmin);
    const [membersResult, chatsResult] = await Promise.all([
      client.query(
        `SELECT wm.user_id, u.username, u.display_name, u.avatar_path, wm.role, wm.joined_at
         FROM public.workspace_members wm
         JOIN public.users u ON u.id = wm.user_id
         WHERE wm.workspace_id = $1
         ORDER BY CASE wm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.username ASC`,
        [workspaceId]
      ),
      client.query(
        `SELECT c.id AS chat_id,
                CASE
                  WHEN c.kind = 'direct' AND member_stats.member_count = 1 AND member_stats.viewer_is_member THEN 'Избранное'
                  WHEN c.kind = 'direct' AND member_stats.member_count = 2 AND member_stats.viewer_is_member
                    THEN COALESCE(NULLIF(member_stats.peer_display_name, ''), member_stats.peer_username, c.title, 'Чат #' || c.id::text)
                  ELSE COALESCE(c.title, 'Чат #' || c.id::text)
                END AS title,
                c.kind,
                COALESCE(member_stats.viewer_is_member, false) AS is_member,
                wc.added_by,
                wc.added_at
         FROM public.workspace_chats wc
         JOIN public.chats c ON c.id = wc.chat_id
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS member_count,
                  BOOL_OR(cm.user_id = $2) AS viewer_is_member,
                  MAX(CASE WHEN cm.user_id <> $2 THEN u.display_name END) AS peer_display_name,
                  MAX(CASE WHEN cm.user_id <> $2 THEN u.username END) AS peer_username
           FROM public.chat_members cm
           JOIN public.users u ON u.id = cm.user_id
           WHERE cm.chat_id = c.id
         ) member_stats ON true
         WHERE wc.workspace_id = $1
         ORDER BY title ASC, c.id ASC`,
        [workspaceId, viewerId]
      ),
    ]);
    return {
      ...summary,
      members: membersResult.rows.map((row) => ({
        user_id: Number(row.user_id), username: String(row.username),
        display_name: row.display_name === null ? null : String(row.display_name),
        avatar_path: row.avatar_path === null ? null : String(row.avatar_path),
        role: row.role as WorkspaceRole, joined_at: new Date(row.joined_at).toISOString(),
      })),
      chats: chatsResult.rows.map((row) => ({
        chat_id: Number(row.chat_id), title: String(row.title), kind: String(row.kind),
        is_member: Boolean(row.is_member), added_by: Number(row.added_by),
        added_at: new Date(row.added_at).toISOString(),
      })),
    };
  });
}

interface LockedWorkspaceActor {
  role: WorkspaceRole | null;
  isSystemAdmin: boolean;
}

async function lockWorkspaceActor(
  client: PoolClient,
  workspaceId: number,
  actorUserId: number
): Promise<LockedWorkspaceActor> {
  const workspace = await client.query(
    'SELECT id FROM public.workspaces WHERE id = $1 FOR UPDATE',
    [workspaceId]
  );
  if (!workspace.rows[0]) throw new WorkspaceRepositoryActionError('Рабочее пространство не найдено', 404);

  const user = await client.query(
    'SELECT role, is_active FROM public.users WHERE id = $1 FOR SHARE',
    [actorUserId]
  );
  if (!user.rows[0] || Number(user.rows[0].is_active) === 0) {
    throw new WorkspaceRepositoryActionError('Доступ запрещен', 403);
  }
  const member = await client.query(
    'SELECT role FROM public.workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR UPDATE',
    [workspaceId, actorUserId]
  );
  const role = member.rows[0]?.role == null ? null : member.rows[0].role as WorkspaceRole;
  const isSystemAdmin = user.rows[0].role === 'admin';
  if (!role && !isSystemAdmin) throw new WorkspaceRepositoryActionError('Нет доступа к рабочему пространству', 403);
  return { role, isSystemAdmin };
}

function requireWorkspaceAdmin(access: LockedWorkspaceActor): void {
  if (!access.isSystemAdmin && access.role !== 'owner' && access.role !== 'admin') {
    throw new WorkspaceRepositoryActionError('Требуются права владельца или администратора пространства', 403);
  }
}

export async function createWorkspaceInPostgres(input: {
  name: string; description: string | null; color: string; ownerId: number; inviteCode: string; now: string;
}): Promise<number> {
  await ensureLegacySnapshotWorkspacesImported();
  return transaction(async (client) => {
    const owner = await client.query('SELECT id FROM public.users WHERE id = $1 AND is_active = 1 FOR SHARE', [input.ownerId]);
    if (!owner.rows[0]) throw new WorkspaceRepositoryActionError('Доступ запрещен', 403);
    const created = await client.query(
      `INSERT INTO public.workspaces (name, description, color, owner_id, invite_code, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
      [input.name, input.description, input.color, input.ownerId, input.inviteCode, input.now]
    );
    const id = Number(created.rows[0].id);
    await client.query(
      `INSERT INTO public.workspace_members (workspace_id, user_id, role, joined_at)
       VALUES ($1, $2, 'owner', $3)`,
      [id, input.ownerId, input.now]
    );
    return id;
  });
}

export async function joinWorkspaceByInviteInPostgres(
  inviteCode: string,
  userId: number,
  now: string
): Promise<{ workspaceId: number; joined: boolean } | null> {
  await ensureLegacySnapshotWorkspacesImported();
  return transaction(async (client) => {
    const user = await client.query('SELECT id FROM public.users WHERE id = $1 AND is_active = 1 FOR SHARE', [userId]);
    if (!user.rows[0]) throw new WorkspaceRepositoryActionError('Доступ запрещен', 403);
    const found = await client.query('SELECT id FROM public.workspaces WHERE invite_code = $1 FOR UPDATE', [inviteCode]);
    if (!found.rows[0]) return null;
    const workspaceId = Number(found.rows[0].id);
    const joined = await client.query(
      `INSERT INTO public.workspace_members (workspace_id, user_id, role, joined_at)
       VALUES ($1, $2, 'member', $3)
       ON CONFLICT (workspace_id, user_id) DO NOTHING
       RETURNING user_id`,
      [workspaceId, userId, now]
    );
    if (joined.rowCount) await client.query('UPDATE public.workspaces SET updated_at = $2 WHERE id = $1', [workspaceId, now]);
    return { workspaceId, joined: joined.rowCount === 1 };
  });
}

export async function updateWorkspaceInPostgres(input: {
  workspaceId: number; actorUserId: number; name?: string; description?: string | null; color?: string; now: string;
}): Promise<boolean> {
  await ensureLegacySnapshotWorkspacesImported();
  return transaction(async (client) => {
    const access = await lockWorkspaceActor(client, input.workspaceId, input.actorUserId);
    requireWorkspaceAdmin(access);
    const result = await client.query(
      `UPDATE public.workspaces SET
         name = COALESCE($2, name),
         description = CASE WHEN $3::boolean THEN $4::text ELSE description END,
         color = COALESCE($5, color),
         updated_at = $6
       WHERE id = $1`,
      [input.workspaceId, input.name ?? null, input.description !== undefined, input.description ?? null, input.color ?? null, input.now]
    );
    return result.rowCount === 1;
  });
}

export async function deleteWorkspaceInPostgres(workspaceId: number, actorUserId: number): Promise<number[]> {
  await ensureLegacySnapshotWorkspacesImported();
  return transaction(async (client) => {
    const access = await lockWorkspaceActor(client, workspaceId, actorUserId);
    if (!access.isSystemAdmin && access.role !== 'owner') {
      throw new WorkspaceRepositoryActionError('Удалить пространство может только владелец', 403);
    }
    const members = await client.query('SELECT user_id FROM public.workspace_members WHERE workspace_id = $1', [workspaceId]);
    const userIds = members.rows.map((row) => Number(row.user_id));
    await client.query('DELETE FROM public.workspaces WHERE id = $1', [workspaceId]);
    return userIds;
  });
}

export async function addWorkspaceMemberInPostgres(input: {
  workspaceId: number; actorUserId: number; userId?: number; username?: string; role: Exclude<WorkspaceRole, 'owner'>; now: string;
}): Promise<{ userId: number; found: boolean }> {
  await ensureLegacySnapshotWorkspacesImported();
  return transaction(async (client) => {
    const access = await lockWorkspaceActor(client, input.workspaceId, input.actorUserId);
    requireWorkspaceAdmin(access);
    const target = await client.query(
      `SELECT id FROM public.users WHERE is_active = 1 AND
       (($1::integer IS NOT NULL AND id = $1) OR ($2::text IS NOT NULL AND lower(username) = lower($2)))
       LIMIT 1`,
      [input.userId ?? null, input.username ?? null]
    );
    if (!target.rows[0]) return { userId: 0, found: false };
    const userId = Number(target.rows[0].id);
    await client.query(
      `INSERT INTO public.workspace_members (workspace_id, user_id, role, joined_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (workspace_id, user_id) DO UPDATE
       SET role = CASE WHEN workspace_members.role = 'owner' THEN 'owner' ELSE EXCLUDED.role END`,
      [input.workspaceId, userId, input.role, input.now]
    );
    await client.query('UPDATE public.workspaces SET updated_at = $2 WHERE id = $1', [input.workspaceId, input.now]);
    return { userId, found: true };
  });
}

export async function removeWorkspaceMemberInPostgres(workspaceId: number, userId: number, actorUserId: number, now: string): Promise<WorkspaceRole | null> {
  await ensureLegacySnapshotWorkspacesImported();
  return transaction(async (client) => {
    const access = await lockWorkspaceActor(client, workspaceId, actorUserId);
    const isSelf = userId === actorUserId;
    if (!isSelf) requireWorkspaceAdmin(access);
    const member = await client.query(
      'SELECT role FROM public.workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR UPDATE',
      [workspaceId, userId]
    );
    if (!member.rows[0]) return null;
    if (member.rows[0].role === 'owner' && !access.isSystemAdmin) {
      throw new WorkspaceRepositoryActionError('Владельца нельзя удалить из пространства', 400);
    }
    await client.query('DELETE FROM public.workspace_members WHERE workspace_id = $1 AND user_id = $2', [workspaceId, userId]);
    await client.query('UPDATE public.workspaces SET updated_at = $2 WHERE id = $1', [workspaceId, now]);
    return member.rows[0].role as WorkspaceRole;
  });
}

export async function linkChatToWorkspaceInPostgres(input: {
  workspaceId: number; actorUserId?: number; chatId: number; userId: number; now: string; allowNonMember?: boolean;
}): Promise<'linked' | 'workspace_missing' | 'chat_missing' | 'not_chat_member'> {
  await ensureLegacySnapshotWorkspacesImported();
  return transaction(async (client) => {
    const actorUserId = input.actorUserId ?? input.userId;
    const access = await lockWorkspaceActor(client, input.workspaceId, actorUserId);
    const chat = await client.query('SELECT 1 FROM public.chats WHERE id = $1 FOR SHARE', [input.chatId]);
    if (!chat.rows[0]) return 'chat_missing';
    const member = await client.query('SELECT 1 FROM public.chat_members WHERE chat_id = $1 AND user_id = $2 FOR SHARE', [input.chatId, input.userId]);
    if (!member.rows[0] && !(input.allowNonMember && access.isSystemAdmin)) return 'not_chat_member';
    await client.query(
      `INSERT INTO public.workspace_chats (workspace_id, chat_id, added_by, added_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (workspace_id, chat_id) DO UPDATE SET added_by = EXCLUDED.added_by, added_at = EXCLUDED.added_at`,
      [input.workspaceId, input.chatId, input.userId, input.now]
    );
    await client.query('UPDATE public.workspaces SET updated_at = $2 WHERE id = $1', [input.workspaceId, input.now]);
    return 'linked';
  });
}

export async function unlinkChatFromWorkspaceInPostgres(workspaceId: number, chatId: number, actorUserId: number, now: string): Promise<boolean> {
  await ensureLegacySnapshotWorkspacesImported();
  return transaction(async (client) => {
    const access = await lockWorkspaceActor(client, workspaceId, actorUserId);
    requireWorkspaceAdmin(access);
    const deleted = await client.query(
      'DELETE FROM public.workspace_chats WHERE workspace_id = $1 AND chat_id = $2 RETURNING workspace_id',
      [workspaceId, chatId]
    );
    if (deleted.rowCount) await client.query('UPDATE public.workspaces SET updated_at = $2 WHERE id = $1', [workspaceId, now]);
    return deleted.rowCount === 1;
  });
}


export async function exportWorkspacesSnapshotFromPostgres(): Promise<{
  workspaces: Array<[number, WorkspaceRecord]>;
  workspaceMembers: Array<[number, WorkspaceMemberRecord[]]>;
  workspaceChats: Array<[number, WorkspaceChatRecord[]]>;
}> {
  await ensureLegacySnapshotWorkspacesImported();
  try {
    const [workspacesResult, membersResult, chatsResult] = await Promise.all([
      pool.query('SELECT id, name, description, color, owner_id, invite_code, created_at, updated_at FROM public.workspaces ORDER BY id ASC'),
      pool.query('SELECT workspace_id, user_id, role, joined_at FROM public.workspace_members ORDER BY workspace_id, user_id'),
      pool.query('SELECT workspace_id, chat_id, added_by, added_at FROM public.workspace_chats ORDER BY workspace_id, chat_id'),
    ]);
    const workspaces: Array<[number, WorkspaceRecord]> = workspacesResult.rows.map((row) => {
      const workspace: WorkspaceRecord = {
        id: Number(row.id), name: String(row.name),
        description: row.description === null ? null : String(row.description),
        color: String(row.color), owner_id: Number(row.owner_id), invite_code: String(row.invite_code),
        created_at: toIso(row.created_at), updated_at: toIso(row.updated_at),
      };
      return [workspace.id, workspace];
    });
    const memberMaps = new Map<number, WorkspaceMemberRecord[]>();
    for (const row of membersResult.rows) {
      const workspaceId = Number(row.workspace_id);
      const members = memberMaps.get(workspaceId) || [];
      members.push({
        workspace_id: workspaceId, user_id: Number(row.user_id), role: row.role as WorkspaceRole,
        joined_at: toIso(row.joined_at),
      });
      memberMaps.set(workspaceId, members);
    }
    const chatMaps = new Map<number, WorkspaceChatRecord[]>();
    for (const row of chatsResult.rows) {
      const workspaceId = Number(row.workspace_id);
      const chats = chatMaps.get(workspaceId) || [];
      chats.push({
        workspace_id: workspaceId, chat_id: Number(row.chat_id), added_by: Number(row.added_by),
        added_at: toIso(row.added_at),
      });
      chatMaps.set(workspaceId, chats);
    }
    return {
      workspaces,
      workspaceMembers: Array.from(memberMaps.entries()),
      workspaceChats: Array.from(chatMaps.entries()),
    };
  } catch (error) {
    throw persistenceError(error);
  }
}
