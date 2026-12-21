import type { PoolClient } from 'pg';
import { isDatabaseConfigured, pool } from './index.ts';
import { DatabasePersistenceError } from './repository.ts';
import { db as memDb, type ChatTaskRecord } from '../store.ts';

export interface ChatTaskWithNames extends ChatTaskRecord {
  created_by_name: string | null;
  assignee_name: string | null;
  completed_by_name: string | null;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapTask(row: Record<string, unknown>): ChatTaskRecord {
  return {
    id: Number(row.id),
    chat_id: Number(row.chat_id),
    title: String(row.title),
    is_done: Number(row.is_done),
    created_by: Number(row.created_by),
    assignee_id: row.assignee_id === null ? null : Number(row.assignee_id),
    due_date: row.due_date === null ? null : String(row.due_date).slice(0, 10),
    created_at: toIso(row.created_at as Date | string),
    updated_at: toIso(row.updated_at as Date | string),
    completed_by: row.completed_by === null ? null : Number(row.completed_by),
    completed_at: row.completed_at === null ? null : toIso(row.completed_at as Date | string),
  };
}

function persistenceError(error: unknown): DatabasePersistenceError {
  return new DatabasePersistenceError('Не удалось выполнить операцию с задачами в PostgreSQL', 503, {
    cause: error,
  });
}

async function inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    if (error instanceof TaskRepositoryActionError) throw error;
    throw persistenceError(error);
  } finally {
    client?.release();
  }
}

export class TaskRepositoryActionError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'TaskRepositoryActionError';
    this.statusCode = statusCode;
  }
}

interface LockedTaskActorAccess {
  chatKind: string;
  memberRole: string | null;
  userRole: string;
  isMember: boolean;
}

async function lockTaskActorAccess(
  client: PoolClient,
  chatId: number,
  userId: number
): Promise<LockedTaskActorAccess> {
  const userResult = await client.query(
    'SELECT role, is_active FROM public.users WHERE id = $1 FOR SHARE',
    [userId]
  );
  const user = userResult.rows[0];
  if (!user || Number(user.is_active) === 0) {
    throw new TaskRepositoryActionError('Доступ запрещен', 403);
  }

  const chatResult = await client.query(
    'SELECT kind FROM public.chats WHERE id = $1 FOR SHARE',
    [chatId]
  );
  const chat = chatResult.rows[0];
  if (!chat) throw new TaskRepositoryActionError('Чат не найден', 404);

  const memberResult = await client.query(
    'SELECT role FROM public.chat_members WHERE chat_id = $1 AND user_id = $2 FOR SHARE',
    [chatId, userId]
  );
  const memberRole = memberResult.rows[0]?.role == null ? null : String(memberResult.rows[0].role);
  const userRole = String(user.role);
  const isSystemAdmin = userRole === 'admin';
  if (memberRole === null && !isSystemAdmin) {
    throw new TaskRepositoryActionError('Доступ запрещен', 403);
  }

  return { chatKind: String(chat.kind), memberRole, userRole, isMember: memberRole !== null };
}

async function lockTaskAssigneeMembership(client: PoolClient, chatId: number, assigneeId: number): Promise<void> {
  const result = await client.query(
    'SELECT 1 FROM public.chat_members WHERE chat_id = $1 AND user_id = $2 FOR SHARE',
    [chatId, assigneeId]
  );
  if (result.rowCount !== 1) {
    throw new TaskRepositoryActionError('Исполнитель должен быть участником чата', 400);
  }
}

export interface PostgresTaskChatAccess {
  chat: { id: number; kind: string; title: string | null };
  memberRole: string | null;
  userRole: string;
  isMember: boolean;
  isSystemAdmin: boolean;
  canModerate: boolean;
}

export async function getTaskChatAccessFromPostgres(
  chatId: number,
  userId: number
): Promise<PostgresTaskChatAccess | null> {
  try {
    const result = await pool.query(
      `SELECT c.id, c.kind, c.title, cm.role AS member_role,
              u.role AS user_role, u.is_active
       FROM public.chats c
       JOIN public.users u ON u.id = $2
       LEFT JOIN public.chat_members cm ON cm.chat_id = c.id AND cm.user_id = u.id
       WHERE c.id = $1
       LIMIT 1`,
      [chatId, userId]
    );
    const row = result.rows[0];
    if (!row || Number(row.is_active) === 0) return null;
    const userRole = String(row.user_role);
    const memberRole = row.member_role === null ? null : String(row.member_role);
    return {
      chat: { id: Number(row.id), kind: String(row.kind), title: row.title as string | null },
      memberRole,
      userRole,
      isMember: memberRole !== null,
      isSystemAdmin: userRole === 'admin',
      canModerate: userRole === 'moderator' || userRole === 'admin',
    };
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function isChatTaskAssigneeMemberInPostgres(chatId: number, userId: number): Promise<boolean> {
  try {
    const result = await pool.query(
      'SELECT 1 FROM public.chat_members WHERE chat_id = $1 AND user_id = $2 LIMIT 1',
      [chatId, userId]
    );
    return result.rowCount === 1;
  } catch (error) {
    throw persistenceError(error);
  }
}

let legacySnapshotImportPromise: Promise<void> | null = null;

async function ensureLegacySnapshotTasksImported(): Promise<void> {
  if (legacySnapshotImportPromise) return legacySnapshotImportPromise;
  legacySnapshotImportPromise = (async () => {
    let client: PoolClient | undefined;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      await client.query('LOCK TABLE public.chat_tasks IN SHARE ROW EXCLUSIVE MODE');
      const marker = await client.query(
        "SELECT 1 FROM public.schema_migrations WHERE version = 'legacy_chat_tasks_snapshot_import_v1' LIMIT 1"
      );
      if (marker.rowCount === 0) {
        const existingTasks = await client.query('SELECT COUNT(*)::int AS count FROM public.chat_tasks');
        if (Number(existingTasks.rows[0]?.count || 0) === 0 && memDb.chatTasks.size > 0) {
          for (const task of memDb.chatTasks.values()) {
            await client.query(
              `INSERT INTO public.chat_tasks
                (id, chat_id, title, is_done, created_by, assignee_id, due_date,
                 created_at, updated_at, completed_by, completed_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
               ON CONFLICT (id) DO NOTHING`,
              [
                task.id, task.chat_id, task.title, task.is_done, task.created_by, task.assignee_id,
                task.due_date, task.created_at, task.updated_at, task.completed_by, task.completed_at,
              ]
            );
          }
          await client.query(
            `SELECT setval(
              pg_get_serial_sequence('public.chat_tasks', 'id'),
              GREATEST(COALESCE((SELECT MAX(id) FROM public.chat_tasks), 0), 1),
              EXISTS (SELECT 1 FROM public.chat_tasks)
            )`
          );
        }
        await client.query(
          "INSERT INTO public.schema_migrations (version, description) VALUES ('legacy_chat_tasks_snapshot_import_v1', 'One-time import of legacy snapshot chat tasks') ON CONFLICT DO NOTHING"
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
    await legacySnapshotImportPromise;
  } catch (error) {
    legacySnapshotImportPromise = null;
    throw error;
  }
}

export function isPostgresTaskPersistenceActive(): boolean {
  if (!isDatabaseConfigured() || process.env['KRUG_DISABLE_DB'] === '1') return false;
  if (process.env['KRUG_ENABLE_DB_TESTS'] === '1') return true;
  return !process.argv.some((arg) => arg.includes('.test.'));
}

export async function listChatTasksFromPostgres(chatId: number): Promise<{
  tasks: ChatTaskWithNames[];
  stats: { total: number; done: number; open: number };
}> {
  await ensureLegacySnapshotTasksImported();
  try {
    const result = await pool.query(
      `SELECT t.*,
        creator.display_name AS created_by_display_name, creator.username AS created_by_username,
        assignee.display_name AS assignee_display_name, assignee.username AS assignee_username,
        completer.display_name AS completed_by_display_name, completer.username AS completed_by_username
       FROM public.chat_tasks t
       LEFT JOIN public.users creator ON creator.id = t.created_by
       LEFT JOIN public.users assignee ON assignee.id = t.assignee_id
       LEFT JOIN public.users completer ON completer.id = t.completed_by
       WHERE t.chat_id = $1
       ORDER BY t.is_done ASC, t.id DESC`,
      [chatId]
    );
    const tasks = result.rows.map((row) => ({
      ...mapTask(row),
      created_by_name: (row.created_by_display_name as string | null) || (row.created_by_username as string | null) || `#${row.created_by}`,
      assignee_name: row.assignee_id === null ? null : ((row.assignee_display_name as string | null) || (row.assignee_username as string | null) || `#${row.assignee_id}`),
      completed_by_name: row.completed_by === null ? null : ((row.completed_by_display_name as string | null) || (row.completed_by_username as string | null) || `#${row.completed_by}`),
    }));
    const done = tasks.reduce((count, task) => count + (task.is_done ? 1 : 0), 0);
    return { tasks, stats: { total: tasks.length, done, open: tasks.length - done } };
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function createChatTaskInPostgres(input: {
  chatId: number;
  title: string;
  createdBy: number;
  assigneeId: number | null;
  dueDate: string | null;
  now: string;
}): Promise<ChatTaskRecord> {
  await ensureLegacySnapshotTasksImported();
  return inTransaction(async (client) => {
    const access = await lockTaskActorAccess(client, input.chatId, input.createdBy);
    if (access.chatKind === 'channel' &&
        access.memberRole !== 'owner' && access.memberRole !== 'admin' && access.userRole !== 'admin') {
      throw new TaskRepositoryActionError('В канале задачи могут создавать только администраторы', 403);
    }
    if (input.assigneeId !== null) {
      await lockTaskAssigneeMembership(client, input.chatId, input.assigneeId);
    }
    const result = await client.query(
      `INSERT INTO public.chat_tasks
        (chat_id, title, is_done, created_by, assignee_id, due_date, created_at, updated_at)
       VALUES ($1, $2, 0, $3, $4, $5, $6, $6)
       RETURNING *`,
      [input.chatId, input.title, input.createdBy, input.assigneeId, input.dueDate, input.now]
    );
    return mapTask(result.rows[0]);
  });
}

export async function updateChatTaskInPostgres(input: {
  chatId: number;
  taskId: number;
  actorUserId: number;
  title?: string;
  assigneeId?: number | null;
  dueDate?: string | null;
  isDone?: 0 | 1;
  completedBy?: number | null;
  now: string;
}): Promise<ChatTaskRecord | null> {
  const values: unknown[] = [];
  const sets: string[] = [];
  const add = (column: string, value: unknown) => {
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  };
  if (input.title !== undefined) add('title', input.title);
  if (input.assigneeId !== undefined) add('assignee_id', input.assigneeId);
  if (input.dueDate !== undefined) add('due_date', input.dueDate);
  if (input.isDone !== undefined) {
    add('is_done', input.isDone);
    add('completed_by', input.isDone ? (input.completedBy ?? null) : null);
    add('completed_at', input.isDone ? input.now : null);
  }
  add('updated_at', input.now);
  values.push(input.taskId, input.chatId);
  await ensureLegacySnapshotTasksImported();
  return inTransaction(async (client) => {
    await lockTaskActorAccess(client, input.chatId, input.actorUserId);
    if (input.assigneeId !== undefined && input.assigneeId !== null) {
      await lockTaskAssigneeMembership(client, input.chatId, input.assigneeId);
    }
    const result = await client.query(
      `UPDATE public.chat_tasks SET ${sets.join(', ')}
       WHERE id = $${values.length - 1} AND chat_id = $${values.length}
       RETURNING *`,
      values
    );
    return result.rows[0] ? mapTask(result.rows[0]) : null;
  });
}

export async function deleteChatTaskFromPostgres(chatId: number, taskId: number, actorUserId: number): Promise<boolean> {
  await ensureLegacySnapshotTasksImported();
  return inTransaction(async (client) => {
    const access = await lockTaskActorAccess(client, chatId, actorUserId);
    const taskResult = await client.query(
      'SELECT created_by FROM public.chat_tasks WHERE id = $1 AND chat_id = $2 FOR UPDATE',
      [taskId, chatId]
    );
    const task = taskResult.rows[0];
    if (!task) return false;
    const canDelete =
      Number(task.created_by) === actorUserId ||
      access.memberRole === 'owner' ||
      access.memberRole === 'admin' ||
      access.userRole === 'admin' ||
      access.userRole === 'moderator';
    if (!canDelete) {
      throw new TaskRepositoryActionError('Нет прав на удаление задачи', 403);
    }
    const result = await client.query(
      'DELETE FROM public.chat_tasks WHERE id = $1 AND chat_id = $2 RETURNING id',
      [taskId, chatId]
    );
    return result.rowCount === 1;
  });
}


export async function exportChatTasksSnapshotFromPostgres(): Promise<Array<[number, ChatTaskRecord]>> {
  await ensureLegacySnapshotTasksImported();
  try {
    const result = await pool.query('SELECT * FROM public.chat_tasks ORDER BY id ASC');
    return result.rows.map((row) => {
      const task = mapTask(row);
      return [task.id, task];
    });
  } catch (error) {
    throw persistenceError(error);
  }
}
