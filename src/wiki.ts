import { Router, type Response } from 'express';
import { getClientIp, requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { isSystemAdmin, resolveChatTitleForViewer } from './chatService.ts';
import {
  getWorkspaceFromPostgres,
  getWorkspaceRoleFromPostgres,
  isPostgresWorkspacePersistenceActive,
  isSystemAdminFromPostgres,
} from './db/workspaceRepository.ts';
import {
  DatabasePersistenceError,
  fetchChatAndMembersFromDb,
  getWikiTaskFromDb,
  isChatMemberOrAdminFromDb,
  isDbPersistenceActive,
} from './db/repository.ts';
import {
  createWikiPageInPostgres,
  deleteWikiPageFromPostgres,
  getWikiPageFromPostgres,
  listWikiPagesFromPostgres,
  listWikiRevisionsFromPostgres,
  restoreWikiRevisionInPostgres,
  updateWikiPageInPostgres,
  WikiRepositoryActionError,
} from './db/wikiRepository.ts';
import { logAction } from './logging.ts';
import { db, getChatMembers, isChatMember, nowIso, type WorkspaceRole } from './store.ts';

export const wikiRouter = Router();

const MAX_TITLE_LEN = 120;
const MAX_CONTENT_LEN = 50_000;
const MAX_REVISIONS_PER_PAGE = 50;
const MAX_LINKS_PER_PAGE = 20;

export interface WikiRevision {
  id: number;
  page_id: number;
  version: number;
  title: string;
  content: string;
  editor_id: number;
  created_at: string;
}

export interface WikiPageRecord {
  id: number;
  workspace_id: number;
  parent_id: number | null;
  title: string;
  content: string;
  linked_chat_ids: number[];
  linked_task_ids: number[];
  version: number;
  created_by: number;
  updated_by: number;
  created_at: string;
  updated_at: string;
}

const pagesById = new Map<number, WikiPageRecord>();
const pageIdsByWorkspace = new Map<number, Set<number>>();
const revisionsByPage = new Map<number, WikiRevision[]>();
let wikiPageSeq = 0;
let wikiRevSeq = 0;

export function listAccessibleWikiPagesForUser(userId: number, sysAdmin = false): WikiPageRecord[] {
  const accessible: WikiPageRecord[] = [];
  for (const page of pagesById.values()) {
    if (sysAdmin || Boolean(db.workspaceMembers.get(page.workspace_id)?.get(userId))) {
      accessible.push(page);
    }
  }
  return accessible;
}

export function resetWikiForTests(): void {
  pagesById.clear();
  pageIdsByWorkspace.clear();
  revisionsByPage.clear();
  wikiPageSeq = 0;
  wikiRevSeq = 0;
}

export function exportWikiSnapshotFromMemory(): {
  pages: Array<[number, WikiPageRecord]>;
  revisions: Array<[number, WikiRevision[]]>;
  pageSeq: number;
  revisionSeq: number;
} {
  return {
    pages: Array.from(pagesById.entries()).map(([id, page]) => [id, {
      ...page,
      linked_chat_ids: [...page.linked_chat_ids],
      linked_task_ids: [...page.linked_task_ids],
    }]),
    revisions: Array.from(revisionsByPage.entries()).map(([pageId, revisions]) => [
      pageId,
      revisions.map((revision) => ({ ...revision })),
    ]),
    pageSeq: wikiPageSeq,
    revisionSeq: wikiRevSeq,
  };
}

export function restoreWikiSnapshot(snapshot: {
  pages: Array<[number, WikiPageRecord]>;
  revisions: Array<[number, WikiRevision[]]>;
  pageSeq?: number;
  revisionSeq?: number;
}): void {
  resetWikiForTests();
  for (const [id, page] of snapshot.pages) {
    const restored = {
      ...page,
      linked_chat_ids: [...page.linked_chat_ids],
      linked_task_ids: [...page.linked_task_ids],
    };
    pagesById.set(id, restored);
    let workspacePages = pageIdsByWorkspace.get(restored.workspace_id);
    if (!workspacePages) {
      workspacePages = new Set<number>();
      pageIdsByWorkspace.set(restored.workspace_id, workspacePages);
    }
    workspacePages.add(id);
    wikiPageSeq = Math.max(wikiPageSeq, id);
  }
  for (const [pageId, revisions] of snapshot.revisions) {
    revisionsByPage.set(pageId, revisions.map((revision) => ({ ...revision })));
    for (const revision of revisions) wikiRevSeq = Math.max(wikiRevSeq, revision.id);
  }
  wikiPageSeq = Math.max(wikiPageSeq, Number(snapshot.pageSeq) || 0);
  wikiRevSeq = Math.max(wikiRevSeq, Number(snapshot.revisionSeq) || 0);
}

function getUserDisplay(userId: number): string {
  const u = db.users.get(userId);
  return u ? u.display_name || u.username : `user_${userId}`;
}

function buildAttachmentDisposition(raw: string, ext: string, fallback: string): string {
  const utf8Base = String(raw || '')
    .replace(/[^a-zA-Z0-9\u0400-\u04FF_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || fallback;
  const asciiBase = String(raw || '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || fallback;
  const utf8Encoded = encodeURIComponent(`${utf8Base}.${ext}`);
  return `attachment; filename="${asciiBase}.${ext}"; filename*=UTF-8''${utf8Encoded}`;
}

function normalizeIdList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<number>();
  for (const v of raw) {
    const n = Number(v);
    if (Number.isInteger(n) && n > 0) out.add(n);
    if (out.size >= MAX_LINKS_PER_PAGE) break;
  }
  return Array.from(out);
}

async function hasWikiChatAccess(chatId: number, userId: number, sysAdmin: boolean): Promise<boolean> {
  if (isPostgresWorkspacePersistenceActive()) {
    const databaseAccess = await isChatMemberOrAdminFromDb(chatId, userId);
    if (databaseAccess === null) {
      throw new DatabasePersistenceError('Не удалось проверить доступ к связанному чату Wiki', 503);
    }
    if (!databaseAccess) return false;
    await fetchChatAndMembersFromDb(chatId);
    return true;
  }
  if (isDbPersistenceActive()) {
    try {
      const loaded = await fetchChatAndMembersFromDb(chatId);
      if (!loaded) return false;
      const databaseAccess = await isChatMemberOrAdminFromDb(chatId, userId);
      return databaseAccess ?? (sysAdmin || isChatMember(chatId, userId));
    } catch {
      return false;
    }
  }
  return db.chats.has(chatId) && (sysAdmin || isChatMember(chatId, userId));
}

async function filterAuthorizedChatIds(rawIds: number[], userId: number, sysAdmin: boolean): Promise<number[]> {
  const authorized: number[] = [];
  for (const chatId of rawIds) {
    if (await hasWikiChatAccess(chatId, userId, sysAdmin)) authorized.push(chatId);
  }
  return authorized;
}

async function getWikiTask(taskId: number) {
  const databaseTask = await getWikiTaskFromDb(taskId);
  if (isPostgresWorkspacePersistenceActive()) {
    if (databaseTask === undefined) {
      throw new DatabasePersistenceError('Не удалось проверить доступ к связанной задаче Wiki', 503);
    }
    return databaseTask;
  }
  if (databaseTask !== undefined) return databaseTask;
  return db.chatTasks.get(taskId) ?? null;
}

async function filterAuthorizedTaskIds(rawIds: number[], userId: number, sysAdmin: boolean): Promise<number[]> {
  const authorized: number[] = [];
  for (const taskId of rawIds) {
    const task = await getWikiTask(taskId);
    if (task && await hasWikiChatAccess(task.chat_id, userId, sysAdmin)) authorized.push(taskId);
  }
  return authorized;
}

function sendWikiRepositoryError(res: Response, error: unknown): void {
  const statusCode = error instanceof WikiRepositoryActionError
    ? error.statusCode
    : error instanceof DatabasePersistenceError
      ? error.statusCode
      : 503;
  const detail = statusCode === 503
    ? 'Сервис Wiki временно недоступен'
    : error instanceof Error ? error.message : 'Не удалось выполнить операцию Wiki';
  res.status(statusCode).json({ detail });
}

function getWorkspacePages(wsId: number): WikiPageRecord[] {
  const set = pageIdsByWorkspace.get(wsId);
  if (!set) return [];
  const list: WikiPageRecord[] = [];
  for (const id of set) {
    const p = pagesById.get(id);
    if (p) list.push(p);
  }
  return list.sort((a, b) => a.title.localeCompare(b.title) || a.id - b.id);
}

function createsCycle(pageId: number, candidateParentId: number | null, wsId: number): boolean {
  let cursor = candidateParentId;
  const seen = new Set<number>([pageId]);
  while (cursor !== null) {
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    const parent = pagesById.get(cursor);
    if (!parent || parent.workspace_id !== wsId) return false;
    cursor = parent.parent_id;
  }
  return false;
}

function appendRevision(page: WikiPageRecord, editorId: number): WikiRevision {
  const rev: WikiRevision = {
    id: ++wikiRevSeq,
    page_id: page.id,
    version: page.version,
    title: page.title,
    content: page.content,
    editor_id: editorId,
    created_at: page.updated_at,
  };
  let list = revisionsByPage.get(page.id);
  if (!list) {
    list = [];
    revisionsByPage.set(page.id, list);
  }
  list.push(rev);
  while (list.length > MAX_REVISIONS_PER_PAGE) {
    list.shift();
  }
  return rev;
}

async function serializePage(
  page: WikiPageRecord,
  viewerId: number,
  sysAdmin: boolean,
  includeContent: boolean,
  workspacePages?: WikiPageRecord[]
): Promise<Record<string, unknown>> {
  const pages = workspacePages ?? getWorkspacePages(page.workspace_id);
  const childCount = pages.filter((candidate) => candidate.parent_id === page.id).length;
  const linkedChatIds = await filterAuthorizedChatIds(page.linked_chat_ids, viewerId, sysAdmin);
  const linkedChats = linkedChatIds.map((chatId) => {
    const chat = db.chats.get(chatId);
    return {
      id: chatId,
      title: chat
        ? resolveChatTitleForViewer(chat, getChatMembers(chatId), viewerId) || `Чат #${chatId}`
        : `Чат #${chatId}`,
    };
  });
  const linkedTasks = [];
  for (const taskId of page.linked_task_ids) {
    const task = await getWikiTask(taskId);
    if (task && await hasWikiChatAccess(task.chat_id, viewerId, sysAdmin)) {
      linkedTasks.push({ id: task.id, chat_id: task.chat_id, title: task.title, is_done: Boolean(task.is_done) });
    }
  }

  return {
    id: page.id,
    workspace_id: page.workspace_id,
    parent_id: page.parent_id,
    title: page.title,
    ...(includeContent ? { content: page.content } : { excerpt: page.content.slice(0, 140) }),
    linked_chat_ids: linkedChats.map((c) => c.id),
    linked_chats: linkedChats,
    linked_task_ids: linkedTasks.map((t) => t.id),
    linked_tasks: linkedTasks,
    child_count: childCount,
    version: page.version,
    created_by: page.created_by,
    updated_by: page.updated_by,
    updated_by_name: getUserDisplay(page.updated_by),
    created_at: page.created_at,
    updated_at: page.updated_at,
  };
}

function buildMarkdownDocument(wsName: string, pages: WikiPageRecord[]): string {
  const byParent = new Map<number | null, WikiPageRecord[]>();
  for (const p of pages) {
    const key = p.parent_id && pages.some((x) => x.id === p.parent_id) ? p.parent_id : null;
    const arr = byParent.get(key) || [];
    arr.push(p);
    byParent.set(key, arr);
  }
  const lines: string[] = [`# Wiki: ${wsName}`, ''];
  const visit = (parentId: number | null, depth: number) => {
    const children = (byParent.get(parentId) || []).sort((a, b) => a.title.localeCompare(b.title));
    for (const p of children) {
      const hashes = '#'.repeat(Math.min(6, depth + 2));
      lines.push(`${hashes} ${p.title}`);
      lines.push('');
      if (p.content.trim()) {
        lines.push(p.content.trim());
        lines.push('');
      }
      visit(p.id, depth + 1);
    }
  };
  visit(null, 0);
  return lines.join('\n').trim() + '\n';
}

interface WorkspaceAccess {
  wsId: number;
  wsName: string;
  role: WorkspaceRole | null;
  sysAdmin: boolean;
}

async function resolveWorkspaceAccess(
  req: AuthenticatedRequest,
  res: Response
): Promise<WorkspaceAccess | null> {
  const wsId = Number(req.params.workspace_id);
  const userId = req.userId!;
  if (!Number.isInteger(wsId) || wsId <= 0) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return null;
  }
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const [ws, role, sysAdmin] = await Promise.all([
        getWorkspaceFromPostgres(wsId),
        getWorkspaceRoleFromPostgres(wsId, userId),
        isSystemAdminFromPostgres(userId),
      ]);
      if (!ws) {
        res.status(404).json({ detail: 'Рабочее пространство не найдено' });
        return null;
      }
      if (!role && !sysAdmin) {
        res.status(403).json({ detail: 'Нет доступа к этому рабочему пространству' });
        return null;
      }
      return { wsId, wsName: ws.name, role, sysAdmin };
    } catch {
      res.status(503).json({ detail: 'Сервис рабочих пространств временно недоступен' });
      return null;
    }
  }
  const ws = db.workspaces.get(wsId);
  if (!ws) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return null;
  }
  const member = db.workspaceMembers.get(wsId)?.get(userId);
  const sysAdmin = isSystemAdmin(userId);
  if (!member && !sysAdmin) {
    res.status(403).json({ detail: 'Нет доступа к этому рабочему пространству' });
    return null;
  }
  return { wsId, wsName: ws.name, role: member?.role ?? null, sysAdmin };
}

wikiRouter.get('/:workspace_id/wiki', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const access = await resolveWorkspaceAccess(req, res);
  if (!access) return;
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 120);
  const parentRaw = req.query.parent_id;
  const hasParent = parentRaw !== undefined && parentRaw !== '';
  const parentFilter = hasParent ? (parentRaw === 'null' ? null : Number(parentRaw)) : null;
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const allPages = await listWikiPagesFromPostgres(access.wsId);
      const pages = allPages.filter((p) =>
        (!hasParent || p.parent_id === parentFilter) &&
        (!q || p.title.toLowerCase().includes(q) || p.content.toLowerCase().includes(q))
      );
      res.json({ workspace_id: access.wsId, pages: await Promise.all(pages.map((p) =>
        serializePage(p, req.userId!, access.sysAdmin, false, allPages))) });
    } catch (error) { sendWikiRepositoryError(res, error); }
    return;
  }
  const pages = getWorkspacePages(access.wsId).filter((p) => {
    if (hasParent && p.parent_id !== parentFilter) return false;
    return !q || p.title.toLowerCase().includes(q) || p.content.toLowerCase().includes(q);
  });
  res.json({ workspace_id: access.wsId, pages: await Promise.all(pages.map((p) =>
    serializePage(p, req.userId!, access.sysAdmin, false))) });
});

wikiRouter.get('/:workspace_id/wiki/export', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const access = await resolveWorkspaceAccess(req, res);
  if (!access) return;
  const format = String(req.query.format || 'md').toLowerCase() === 'json' ? 'json' : 'md';
  let pages: WikiPageRecord[];
  if (isPostgresWorkspacePersistenceActive()) {
    try { pages = await listWikiPagesFromPostgres(access.wsId); }
    catch (error) { sendWikiRepositoryError(res, error); return; }
  } else pages = getWorkspacePages(access.wsId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (format === 'json') {
    try {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', buildAttachmentDisposition(`wiki_${access.wsName}`, 'json', `wiki_${access.wsId}`));
      res.send(JSON.stringify({
        workspace_id: access.wsId, workspace_name: access.wsName, exported_at: nowIso(),
        pages: await Promise.all(pages.map((p) => serializePage(p, req.userId!, access.sysAdmin, true, pages))),
      }, null, 2));
    } catch (error) { if (!res.headersSent) sendWikiRepositoryError(res, error); }
    return;
  }
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', buildAttachmentDisposition(`wiki_${access.wsName}`, 'md', `wiki_${access.wsId}`));
  res.send(buildMarkdownDocument(access.wsName, pages));
});

wikiRouter.get('/:workspace_id/wiki/:page_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const access = await resolveWorkspaceAccess(req, res);
  if (!access) return;
  const pageId = Number(req.params.page_id);
  if (!Number.isSafeInteger(pageId) || pageId <= 0) {
    res.status(404).json({ detail: 'Страница Wiki не найдена' });
    return;
  }
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const page = await getWikiPageFromPostgres(access.wsId, pageId);
      if (!page) { res.status(404).json({ detail: 'Страница Wiki не найдена' }); return; }
      const pages = await listWikiPagesFromPostgres(access.wsId);
      res.json({ page: await serializePage(page, req.userId!, access.sysAdmin, true, pages) });
    } catch (error) { sendWikiRepositoryError(res, error); }
    return;
  }
  const page = pagesById.get(pageId);
  if (!page || page.workspace_id !== access.wsId) {
    res.status(404).json({ detail: 'Страница Wiki не найдена' }); return;
  }
  res.json({ page: await serializePage(page, req.userId!, access.sysAdmin, true) });
});

wikiRouter.get('/:workspace_id/wiki/:page_id/export', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const access = await resolveWorkspaceAccess(req, res);
  if (!access) return;
  const pageId = Number(req.params.page_id);
  if (!Number.isSafeInteger(pageId) || pageId <= 0) {
    res.status(404).json({ detail: 'Страница Wiki не найдена' });
    return;
  }
  let page: WikiPageRecord | null;
  let pages: WikiPageRecord[] = [];
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      page = await getWikiPageFromPostgres(access.wsId, pageId);
      if (!page) { res.status(404).json({ detail: 'Страница Wiki не найдена' }); return; }
      pages = await listWikiPagesFromPostgres(access.wsId);
    } catch (error) { sendWikiRepositoryError(res, error); return; }
  } else {
    page = pagesById.get(pageId) ?? null;
    if (!page || page.workspace_id !== access.wsId) {
      res.status(404).json({ detail: 'Страница Wiki не найдена' }); return;
    }
  }
  const format = String(req.query.format || 'md').toLowerCase() === 'json' ? 'json' : 'md';
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (format === 'json') {
    try {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', buildAttachmentDisposition(page.title, 'json', `page_${page.id}`));
      res.send(JSON.stringify({ page: await serializePage(page, req.userId!, access.sysAdmin, true, pages) }, null, 2));
    } catch (error) { if (!res.headersSent) sendWikiRepositoryError(res, error); }
    return;
  }
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', buildAttachmentDisposition(page.title, 'md', `page_${page.id}`));
  res.send(`# ${page.title}\n\n${page.content.trim()}\n`);
});

wikiRouter.post('/:workspace_id/wiki', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const access = await resolveWorkspaceAccess(req, res);
  if (!access) return;
  const title = sanitizeText(String(req.body?.title || '').trim()).slice(0, MAX_TITLE_LEN);
  if (!title) { res.status(400).json({ detail: 'Укажите заголовок страницы' }); return; }
  const content = sanitizeText(String(req.body?.content || '')).slice(0, MAX_CONTENT_LEN);
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const rawParent = req.body?.parent_id;
      const parentId = rawParent === undefined || rawParent === null || rawParent === '' ? null : Number(rawParent);
      const linkedChatIds = await filterAuthorizedChatIds(normalizeIdList(req.body?.linked_chat_ids), req.userId!, access.sysAdmin);
      const linkedTaskIds = await filterAuthorizedTaskIds(normalizeIdList(req.body?.linked_task_ids), req.userId!, access.sysAdmin);
      const page = await createWikiPageInPostgres({
        workspaceId: access.wsId, parentId, title, content, linkedChatIds, linkedTaskIds,
        actorUserId: req.userId!, now: nowIso(),
      });
      logAction(req.userId!, 'wiki_page_created', `workspace_id=${access.wsId} page_id=${page.id}`, getClientIp(req));
      const pages = await listWikiPagesFromPostgres(access.wsId);
      res.json({ page: await serializePage(page, req.userId!, access.sysAdmin, true, pages) });
    } catch (error) { sendWikiRepositoryError(res, error); }
    return;
  }
  let parentId: number | null = null;
  if (req.body?.parent_id !== undefined && req.body?.parent_id !== null && req.body?.parent_id !== '') {
    const pid = Number(req.body.parent_id);
    const parent = Number.isInteger(pid) ? pagesById.get(pid) : undefined;
    if (!parent || parent.workspace_id !== access.wsId) {
      res.status(400).json({ detail: 'Родительская страница не найдена в этом пространстве' }); return;
    }
    parentId = pid;
  }
  const linkedChatIds = await filterAuthorizedChatIds(normalizeIdList(req.body?.linked_chat_ids), req.userId!, access.sysAdmin);
  const linkedTaskIds = await filterAuthorizedTaskIds(normalizeIdList(req.body?.linked_task_ids), req.userId!, access.sysAdmin);
  const now = nowIso();
  const id = ++wikiPageSeq;
  const page: WikiPageRecord = {
    id, workspace_id: access.wsId, parent_id: parentId, title, content,
    linked_chat_ids: linkedChatIds, linked_task_ids: linkedTaskIds, version: 1,
    created_by: req.userId!, updated_by: req.userId!, created_at: now, updated_at: now,
  };
  pagesById.set(id, page);
  let set = pageIdsByWorkspace.get(access.wsId);
  if (!set) { set = new Set<number>(); pageIdsByWorkspace.set(access.wsId, set); }
  set.add(id);
  appendRevision(page, req.userId!);
  logAction(req.userId!, 'wiki_page_created', `workspace_id=${access.wsId} page_id=${id}`, getClientIp(req));
  res.json({ page: await serializePage(page, req.userId!, access.sysAdmin, true) });
});

wikiRouter.put('/:workspace_id/wiki/:page_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const access = await resolveWorkspaceAccess(req, res);
  if (!access) return;
  const pageId = Number(req.params.page_id);
  if (!Number.isSafeInteger(pageId) || pageId <= 0) {
    res.status(404).json({ detail: 'Страница Wiki не найдена' });
    return;
  }
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const current = await getWikiPageFromPostgres(access.wsId, pageId);
      if (!current) { res.status(404).json({ detail: 'Страница Wiki не найдена' }); return; }
      const title = req.body?.title !== undefined
        ? sanitizeText(String(req.body.title || '').trim()).slice(0, MAX_TITLE_LEN) : current.title;
      if (!title) { res.status(400).json({ detail: 'Заголовок не может быть пустым' }); return; }
      const content = req.body?.content !== undefined
        ? sanitizeText(String(req.body.content || '')).slice(0, MAX_CONTENT_LEN) : current.content;
      let parentId = current.parent_id;
      if (req.body?.parent_id !== undefined) {
        parentId = req.body.parent_id === null || req.body.parent_id === '' ? null : Number(req.body.parent_id);
      }
      const linkedChatIds = req.body?.linked_chat_ids !== undefined
        ? await filterAuthorizedChatIds(normalizeIdList(req.body.linked_chat_ids), req.userId!, access.sysAdmin)
        : current.linked_chat_ids;
      const linkedTaskIds = req.body?.linked_task_ids !== undefined
        ? await filterAuthorizedTaskIds(normalizeIdList(req.body.linked_task_ids), req.userId!, access.sysAdmin)
        : current.linked_task_ids;
      const page = await updateWikiPageInPostgres({
        workspaceId: access.wsId, pageId, actorUserId: req.userId!, title, content,
        parentId, linkedChatIds, linkedTaskIds, now: nowIso(),
      });
      if (!page) { res.status(404).json({ detail: 'Страница Wiki не найдена' }); return; }
      logAction(req.userId!, 'wiki_page_updated', `workspace_id=${access.wsId} page_id=${page.id} v=${page.version}`, getClientIp(req));
      const pages = await listWikiPagesFromPostgres(access.wsId);
      res.json({ page: await serializePage(page, req.userId!, access.sysAdmin, true, pages) });
    } catch (error) { sendWikiRepositoryError(res, error); }
    return;
  }
  const page = pagesById.get(pageId);
  if (!page || page.workspace_id !== access.wsId) {
    res.status(404).json({ detail: 'Страница Wiki не найдена' }); return;
  }
  if (req.body?.title !== undefined) {
    const nextTitle = sanitizeText(String(req.body.title || '').trim()).slice(0, MAX_TITLE_LEN);
    if (!nextTitle) { res.status(400).json({ detail: 'Заголовок не может быть пустым' }); return; }
    page.title = nextTitle;
  }
  if (req.body?.content !== undefined) page.content = sanitizeText(String(req.body.content || '')).slice(0, MAX_CONTENT_LEN);
  if (req.body?.parent_id !== undefined) {
    if (req.body.parent_id === null || req.body.parent_id === '') page.parent_id = null;
    else {
      const pid = Number(req.body.parent_id);
      const parent = Number.isInteger(pid) ? pagesById.get(pid) : undefined;
      if (!parent || parent.workspace_id !== access.wsId) {
        res.status(400).json({ detail: 'Родительская страница не найдена в этом пространстве' }); return;
      }
      if (createsCycle(page.id, pid, access.wsId)) {
        res.status(400).json({ detail: 'Нельзя сделать страницу дочерней по отношению к самой себе' }); return;
      }
      page.parent_id = pid;
    }
  }
  if (req.body?.linked_chat_ids !== undefined) page.linked_chat_ids =
    await filterAuthorizedChatIds(normalizeIdList(req.body.linked_chat_ids), req.userId!, access.sysAdmin);
  if (req.body?.linked_task_ids !== undefined) page.linked_task_ids =
    await filterAuthorizedTaskIds(normalizeIdList(req.body.linked_task_ids), req.userId!, access.sysAdmin);
  page.version += 1;
  page.updated_by = req.userId!;
  page.updated_at = nowIso();
  appendRevision(page, req.userId!);
  logAction(req.userId!, 'wiki_page_updated', `workspace_id=${access.wsId} page_id=${page.id} v=${page.version}`, getClientIp(req));
  res.json({ page: await serializePage(page, req.userId!, access.sysAdmin, true) });
});

wikiRouter.delete('/:workspace_id/wiki/:page_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const access = await resolveWorkspaceAccess(req, res);
  if (!access) return;
  const pageId = Number(req.params.page_id);
  if (!Number.isSafeInteger(pageId) || pageId <= 0) {
    res.status(404).json({ detail: 'Страница Wiki не найдена' });
    return;
  }
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const page = await getWikiPageFromPostgres(access.wsId, pageId);
      if (!page) { res.status(404).json({ detail: 'Страница Wiki не найдена' }); return; }
      const canDelete = access.sysAdmin || access.role === 'owner' || access.role === 'admin' || page.created_by === req.userId!;
      if (!canDelete) {
        res.status(403).json({ detail: 'Удалить страницу может автор или администратор пространства' }); return;
      }
      if (!await deleteWikiPageFromPostgres(access.wsId, pageId)) {
        res.status(404).json({ detail: 'Страница Wiki не найдена' }); return;
      }
      logAction(req.userId!, 'wiki_page_deleted', `workspace_id=${access.wsId} page_id=${page.id}`, getClientIp(req));
      res.json({ message: 'Страница удалена' });
    } catch (error) { sendWikiRepositoryError(res, error); }
    return;
  }
  const page = pagesById.get(pageId);
  if (!page || page.workspace_id !== access.wsId) {
    res.status(404).json({ detail: 'Страница Wiki не найдена' }); return;
  }
  const canDelete = access.sysAdmin || access.role === 'owner' || access.role === 'admin' || page.created_by === req.userId!;
  if (!canDelete) {
    res.status(403).json({ detail: 'Удалить страницу может автор или администратор пространства' }); return;
  }
  const wsSet = pageIdsByWorkspace.get(access.wsId);
  if (wsSet) {
    for (const id of wsSet) {
      const candidate = pagesById.get(id);
      if (candidate && candidate.parent_id === page.id) candidate.parent_id = page.parent_id;
    }
    wsSet.delete(page.id);
  }
  pagesById.delete(page.id);
  revisionsByPage.delete(page.id);
  logAction(req.userId!, 'wiki_page_deleted', `workspace_id=${access.wsId} page_id=${page.id}`, getClientIp(req));
  res.json({ message: 'Страница удалена' });
});

wikiRouter.get('/:workspace_id/wiki/:page_id/revisions', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const access = await resolveWorkspaceAccess(req, res);
  if (!access) return;
  const pageId = Number(req.params.page_id);
  if (!Number.isSafeInteger(pageId) || pageId <= 0) {
    res.status(404).json({ detail: 'Страница Wiki не найдена' });
    return;
  }
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const revisions = await listWikiRevisionsFromPostgres(access.wsId, pageId);
      if (!revisions) { res.status(404).json({ detail: 'Страница Wiki не найдена' }); return; }
      res.json({ revisions: revisions.map((r) => ({
        id: r.id, version: r.version, title: r.title, excerpt: r.content.slice(0, 120),
        editor_id: r.editor_id, editor_name: getUserDisplay(r.editor_id), created_at: r.created_at,
      })) });
    } catch (error) { sendWikiRepositoryError(res, error); }
    return;
  }
  const page = pagesById.get(pageId);
  if (!page || page.workspace_id !== access.wsId) {
    res.status(404).json({ detail: 'Страница Wiki не найдена' }); return;
  }
  const list = (revisionsByPage.get(pageId) || []).slice().reverse().map((r) => ({
    id: r.id, version: r.version, title: r.title, excerpt: r.content.slice(0, 120),
    editor_id: r.editor_id, editor_name: getUserDisplay(r.editor_id), created_at: r.created_at,
  }));
  res.json({ revisions: list });
});

wikiRouter.post('/:workspace_id/wiki/:page_id/revisions/:rev_id/restore', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const access = await resolveWorkspaceAccess(req, res);
  if (!access) return;
  const pageId = Number(req.params.page_id);
  if (!Number.isSafeInteger(pageId) || pageId <= 0) {
    res.status(404).json({ detail: 'Страница Wiki не найдена' });
    return;
  }
  const revId = Number(req.params.rev_id);
  if (!Number.isSafeInteger(revId) || revId <= 0) {
    res.status(404).json({ detail: 'Ревизия не найдена' });
    return;
  }
  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const page = await restoreWikiRevisionInPostgres({
        workspaceId: access.wsId, pageId, revisionId: revId, actorUserId: req.userId!, now: nowIso(),
      });
      if (!page) { res.status(404).json({ detail: 'Ревизия не найдена' }); return; }
      logAction(req.userId!, 'wiki_revision_restored',
        `workspace_id=${access.wsId} page_id=${pageId} from_revision_id=${revId}`, getClientIp(req));
      const pages = await listWikiPagesFromPostgres(access.wsId);
      res.json({ page: await serializePage(page, req.userId!, access.sysAdmin, true, pages) });
    } catch (error) { sendWikiRepositoryError(res, error); }
    return;
  }
  const page = pagesById.get(pageId);
  if (!page || page.workspace_id !== access.wsId) {
    res.status(404).json({ detail: 'Страница Wiki не найдена' }); return;
  }
  const rev = (revisionsByPage.get(pageId) || []).find((r) => r.id === revId);
  if (!rev) { res.status(404).json({ detail: 'Ревизия не найдена' }); return; }
  page.title = rev.title;
  page.content = rev.content;
  page.version += 1;
  page.updated_by = req.userId!;
  page.updated_at = nowIso();
  appendRevision(page, req.userId!);
  logAction(req.userId!, 'wiki_revision_restored',
    `workspace_id=${access.wsId} page_id=${pageId} from_v=${rev.version}`, getClientIp(req));
  res.json({ page: await serializePage(page, req.userId!, access.sysAdmin, true) });
});
