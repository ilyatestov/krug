import { Router, type Response } from 'express';
import { getClientIp, requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { canPostInChat, ensureChatMemberAsync, getChatRole, isSystemAdmin } from './chatService.ts';
import { logAction } from './logging.ts';
import { canModerateMessages } from './rbac.ts';
import { DatabasePersistenceError } from './db/repository.ts';
import {
  createChatTaskInPostgres,
  deleteChatTaskFromPostgres,
  getTaskChatAccessFromPostgres,
  isChatTaskAssigneeMemberInPostgres,
  isPostgresTaskPersistenceActive,
  listChatTasksFromPostgres,
  updateChatTaskInPostgres,
  TaskRepositoryActionError,
} from './db/taskRepository.ts';
import { db, isChatMember, nowIso, type ChatTaskRecord } from './store.ts';
import { broadcastChat } from './ws.ts';

export const tasksRouter = Router();

const MAX_TASK_TITLE_LENGTH = 240;

function formatUserLabel(userId: number | null): string | null {
  if (!userId) return null;
  const u = db.users.get(userId);
  return u ? u.display_name || u.username : `#${userId}`;
}

function enrichTask(t: ChatTaskRecord) {
  return {
    ...t,
    created_by_name: formatUserLabel(t.created_by),
    assignee_name: formatUserLabel(t.assignee_id),
    completed_by_name: formatUserLabel(t.completed_by),
  };
}

function getChatTaskList(chatId: number) {
  const ids = db.tasksByChat.get(chatId);
  const raw: ChatTaskRecord[] = [];
  if (ids) {
    for (const id of ids) {
      const rec = db.chatTasks.get(id);
      if (rec) raw.push(rec);
    }
  }
  raw.sort((a, b) => {
    if (a.is_done !== b.is_done) return a.is_done - b.is_done;
    return b.id - a.id;
  });
  const done = raw.reduce((acc, t) => acc + (t.is_done ? 1 : 0), 0);
  return {
    tasks: raw.map(enrichTask),
    stats: { total: raw.length, done, open: raw.length - done },
  };
}

function sendTaskActionError(error: unknown, res: Response): boolean {
  if (!(error instanceof TaskRepositoryActionError)) return false;
  res.status(error.statusCode).json({ detail: error.message });
  return true;
}

function sendPersistenceError(error: unknown, res: Response): boolean {
  if (!(error instanceof DatabasePersistenceError)) return false;
  res.status(503).json({ detail: 'Хранилище задач временно недоступно' });
  return true;
}

interface TaskAccess {
  dbMode: boolean;
  chat: { id: number; kind: string; title: string | null } | undefined;
  role: string | null;
  isAdmin: boolean;
  canModerate: boolean;
}

async function resolveTaskAccess(
  chatId: number,
  userId: number,
  res: Response
): Promise<TaskAccess | null> {
  const dbMode = isPostgresTaskPersistenceActive();
  if (dbMode) {
    try {
      const access = await getTaskChatAccessFromPostgres(chatId, userId);
      if (!access || (!access.isMember && !access.isSystemAdmin)) {
        res.status(403).json({ detail: 'Доступ запрещен' });
        return null;
      }
      return {
        dbMode: true,
        chat: access.chat,
        role: access.memberRole,
        isAdmin: access.isSystemAdmin,
        canModerate: access.canModerate,
      };
    } catch (error) {
      if (!sendPersistenceError(error, res)) throw error;
      return null;
    }
  }

  if (!(await ensureChatMemberAsync(chatId, userId, res))) return null;
  return {
    dbMode: false,
    chat: db.chats.get(chatId),
    role: getChatRole(chatId, userId),
    isAdmin: isSystemAdmin(userId),
    canModerate: canModerateMessages(userId),
  };
}

async function isTaskAssigneeMember(chatId: number, userId: number, dbMode: boolean): Promise<boolean> {
  return dbMode
    ? isChatTaskAssigneeMemberInPostgres(chatId, userId)
    : isChatMember(chatId, userId);
}

function normalizeDueDate(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const s = String(raw).trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return null;

  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) return null;
  return s;
}

tasksRouter.get('/:chat_id/tasks', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const access = await resolveTaskAccess(chatId, req.userId!, res);
  if (!access) return;
  try {
    if (access.dbMode) {
      res.json(await listChatTasksFromPostgres(chatId));
      return;
    }
    res.json(getChatTaskList(chatId));
  } catch (error) {
    if (!sendTaskActionError(error, res) && !sendPersistenceError(error, res)) throw error;
  }
});

tasksRouter.post('/:chat_id/tasks', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  const access = await resolveTaskAccess(chatId, userId, res);
  if (!access) return;

  const chat = access.chat;
  if (!chat) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }
  const canCreateInChat = access.dbMode
    ? (chat.kind !== 'channel' || access.role === 'owner' || access.role === 'admin' || access.isAdmin)
    : canPostInChat(chat as import('./store.ts').ChatRecord | undefined, userId);
  if (!canCreateInChat) {
    res.status(403).json({ detail: 'В канале задачи могут создавать только администраторы' });
    return;
  }

  const title = sanitizeText(String(req.body?.title || '').trim());
  if (!title) {
    res.status(400).json({ detail: 'Название задачи не может быть пустым' });
    return;
  }
  if (title.length > MAX_TASK_TITLE_LENGTH) {
    res.status(400).json({ detail: `Максимум ${MAX_TASK_TITLE_LENGTH} символов` });
    return;
  }

  const rawAssignee = req.body?.assignee_id !== undefined && req.body?.assignee_id !== '' && req.body?.assignee_id !== null
    ? Number(req.body.assignee_id)
    : null;
  if (rawAssignee !== null) {
    if (!Number.isInteger(rawAssignee) || rawAssignee <= 0) {
      res.status(400).json({ detail: 'Исполнитель должен быть участником чата' });
      return;
    }
    try {
      if (!(await isTaskAssigneeMember(chatId, rawAssignee, access.dbMode))) {
        res.status(400).json({ detail: 'Исполнитель должен быть участником чата' });
        return;
      }
    } catch (error) {
      if (!sendPersistenceError(error, res)) throw error;
      return;
    }
  }

  const rawDue = req.body?.due_date;
  const dueDate = normalizeDueDate(rawDue);
  if (rawDue !== undefined && rawDue !== null && rawDue !== '' && dueDate === null) {
    res.status(400).json({ detail: 'Формат даты: YYYY-MM-DD' });
    return;
  }

  const now = nowIso();
  try {
    if (access.dbMode) {
      const created = await createChatTaskInPostgres({
        chatId, title, createdBy: userId, assigneeId: rawAssignee, dueDate, now,
      });
      const summary = await listChatTasksFromPostgres(chatId);
      const task = summary.tasks.find((item) => item.id === created.id);
      if (!task) {
        res.status(404).json({ detail: 'Задача не найдена' });
        return;
      }
      broadcastChat(chatId, { event: 'tasks_updated', chat_id: chatId, stats: summary.stats }, 0);
      logAction(userId, 'task_created', `chat_id=${chatId} task_id=${task.id}`, getClientIp(req));
      res.json({ task, stats: summary.stats });
      return;
    }

    const id = ++db.seq.task;
    const task: ChatTaskRecord = {
      id, chat_id: chatId, title, is_done: 0, created_by: userId,
      assignee_id: rawAssignee, due_date: dueDate, created_at: now, updated_at: now,
      completed_by: null, completed_at: null,
    };
    db.chatTasks.set(id, task);
    let set = db.tasksByChat.get(chatId);
    if (!set) {
      set = new Set<number>();
      db.tasksByChat.set(chatId, set);
    }
    set.add(id);
    const summary = getChatTaskList(chatId);
    broadcastChat(chatId, { event: 'tasks_updated', chat_id: chatId, stats: summary.stats }, 0);
    schedulePersistenceFlush();
    logAction(userId, 'task_created', `chat_id=${chatId} task_id=${id}`, getClientIp(req));
    res.json({ task: enrichTask(task), stats: summary.stats });
  } catch (error) {
    if (!sendTaskActionError(error, res) && !sendPersistenceError(error, res)) throw error;
  }
});

tasksRouter.put('/:chat_id/tasks/:task_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const taskId = Number(req.params.task_id);
  const userId = req.userId!;
  const access = await resolveTaskAccess(chatId, userId, res);
  if (!access) return;

  const dbMode = access.dbMode;
  let task: ChatTaskRecord | undefined;
  if (dbMode) {
    try {
      task = (await listChatTasksFromPostgres(chatId)).tasks.find((item) => item.id === taskId);
    } catch (error) {
      if (!sendPersistenceError(error, res)) throw error;
      return;
    }
  } else {
    task = db.chatTasks.get(taskId);
  }
  if (!task || task.chat_id !== chatId) {
    res.status(404).json({ detail: 'Задача не найдена' });
    return;
  }

  let nextTitle: string | undefined;
  if (req.body?.title !== undefined) {
    nextTitle = sanitizeText(String(req.body.title || '').trim());
    if (!nextTitle) {
      res.status(400).json({ detail: 'Название задачи не может быть пустым' });
      return;
    }
    if (nextTitle.length > MAX_TASK_TITLE_LENGTH) {
      res.status(400).json({ detail: `Максимум ${MAX_TASK_TITLE_LENGTH} символов` });
      return;
    }
  }

  let nextAssignee: number | null | undefined;
  if (req.body?.assignee_id !== undefined) {
    nextAssignee = req.body.assignee_id !== '' && req.body.assignee_id !== null ? Number(req.body.assignee_id) : null;
    if (nextAssignee !== null) {
      if (!Number.isInteger(nextAssignee) || nextAssignee <= 0) {
        res.status(400).json({ detail: 'Исполнитель должен быть участником чата' });
        return;
      }
      try {
        if (!(await isTaskAssigneeMember(chatId, nextAssignee, dbMode))) {
          res.status(400).json({ detail: 'Исполнитель должен быть участником чата' });
          return;
        }
      } catch (error) {
        if (!sendPersistenceError(error, res)) throw error;
        return;
      }
    }
  }

  let nextDueDate: string | null | undefined;
  if (req.body?.due_date !== undefined) {
    nextDueDate = normalizeDueDate(req.body.due_date);
    if (req.body.due_date !== null && req.body.due_date !== '' && nextDueDate === null) {
      res.status(400).json({ detail: 'Формат даты: YYYY-MM-DD' });
      return;
    }
  }

  const now = nowIso();
  let nextDone: 0 | 1 | undefined;
  if (req.body?.is_done !== undefined) {
    nextDone = Boolean(Number(req.body.is_done) || req.body.is_done === true) ? 1 : 0;
  }

  try {
    if (dbMode) {
      const updated = await updateChatTaskInPostgres({
        chatId, taskId, actorUserId: userId, title: nextTitle, assigneeId: nextAssignee, dueDate: nextDueDate,
        isDone: nextDone, completedBy: userId, now,
      });
      if (!updated) {
        res.status(404).json({ detail: 'Задача не найдена' });
        return;
      }
      const summary = await listChatTasksFromPostgres(chatId);
      const enriched = summary.tasks.find((item) => item.id === taskId);
      if (!enriched) {
        res.status(404).json({ detail: 'Задача не найдена' });
        return;
      }
      broadcastChat(chatId, { event: 'tasks_updated', chat_id: chatId, stats: summary.stats }, 0);
      res.json({ task: enriched, stats: summary.stats });
      return;
    }

    if (nextTitle !== undefined) task.title = nextTitle;
    if (nextAssignee !== undefined) task.assignee_id = nextAssignee;
    if (nextDueDate !== undefined) task.due_date = nextDueDate;
    if (nextDone !== undefined) {
      task.is_done = nextDone;
      task.completed_by = nextDone ? userId : null;
      task.completed_at = nextDone ? now : null;
    }
    task.updated_at = now;
    const summary = getChatTaskList(chatId);
    broadcastChat(chatId, { event: 'tasks_updated', chat_id: chatId, stats: summary.stats }, 0);
    schedulePersistenceFlush();
    res.json({ task: enrichTask(task), stats: summary.stats });
  } catch (error) {
    if (!sendTaskActionError(error, res) && !sendPersistenceError(error, res)) throw error;
  }
});

tasksRouter.delete('/:chat_id/tasks/:task_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const taskId = Number(req.params.task_id);
  const userId = req.userId!;
  const access = await resolveTaskAccess(chatId, userId, res);
  if (!access) return;

  const dbMode = access.dbMode;
  let task: ChatTaskRecord | undefined;
  if (dbMode) {
    try {
      task = (await listChatTasksFromPostgres(chatId)).tasks.find((item) => item.id === taskId);
    } catch (error) {
      if (!sendPersistenceError(error, res)) throw error;
      return;
    }
  } else {
    task = db.chatTasks.get(taskId);
  }
  if (!task || task.chat_id !== chatId) {
    res.status(404).json({ detail: 'Задача не найдена' });
    return;
  }

  const canDelete =
    task.created_by === userId ||
    access.role === 'owner' ||
    access.role === 'admin' ||
    access.isAdmin ||
    access.canModerate;
  if (!canDelete) {
    res.status(403).json({ detail: 'Нет прав на удаление задачи' });
    return;
  }

  try {
    if (dbMode) {
      const deleted = await deleteChatTaskFromPostgres(chatId, taskId, userId);
      if (!deleted) {
        res.status(404).json({ detail: 'Задача не найдена' });
        return;
      }
      const summary = await listChatTasksFromPostgres(chatId);
      broadcastChat(chatId, { event: 'tasks_updated', chat_id: chatId, stats: summary.stats }, 0);
      logAction(userId, 'task_deleted', `chat_id=${chatId} task_id=${taskId}`, getClientIp(req));
      res.json({ message: 'Задача удалена', stats: summary.stats });
      return;
    }

    db.chatTasks.delete(taskId);
    db.tasksByChat.get(chatId)?.delete(taskId);
    const summary = getChatTaskList(chatId);
    broadcastChat(chatId, { event: 'tasks_updated', chat_id: chatId, stats: summary.stats }, 0);
    schedulePersistenceFlush();
    logAction(userId, 'task_deleted', `chat_id=${chatId} task_id=${taskId}`, getClientIp(req));
    res.json({ message: 'Задача удалена', stats: summary.stats });
  } catch (error) {
    if (!sendTaskActionError(error, res) && !sendPersistenceError(error, res)) throw error;
  }
});
