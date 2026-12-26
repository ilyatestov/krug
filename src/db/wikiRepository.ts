import type { PoolClient } from 'pg';
import { pool } from './index.ts';
import { DatabasePersistenceError } from './repository.ts';

export interface WikiPageRow {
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

export interface WikiRevisionRow {
  id: number;
  page_id: number;
  version: number;
  title: string;
  content: string;
  editor_id: number;
  created_at: string;
}

export class WikiRepositoryActionError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'WikiRepositoryActionError';
    this.statusCode = statusCode;
  }
}

const MAX_REVISIONS_PER_PAGE = 50;

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function normalizeIdList(values: number[]): number[] {
  return [...new Set(values.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 20);
}

function parseIdList(value: unknown): number[] {
  try {
    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(parsed)) return [];
    return normalizeIdList(parsed.map(Number));
  } catch {
    return [];
  }
}

function mapPage(row: Record<string, unknown>): WikiPageRow {
  return {
    id: Number(row.id),
    workspace_id: Number(row.workspace_id),
    parent_id: row.parent_id == null ? null : Number(row.parent_id),
    title: String(row.title),
    content: String(row.content),
    linked_chat_ids: parseIdList(row.linked_chat_ids_json),
    linked_task_ids: parseIdList(row.linked_task_ids_json),
    version: Number(row.version),
    created_by: Number(row.created_by),
    updated_by: Number(row.updated_by),
    created_at: toIso(row.created_at as Date | string),
    updated_at: toIso(row.updated_at as Date | string),
  };
}

function mapRevision(row: Record<string, unknown>): WikiRevisionRow {
  return {
    id: Number(row.id),
    page_id: Number(row.page_id),
    version: Number(row.version),
    title: String(row.title),
    content: String(row.content),
    editor_id: Number(row.editor_id),
    created_at: toIso(row.created_at as Date | string),
  };
}

function persistenceError(error: unknown): DatabasePersistenceError {
  if (error instanceof DatabasePersistenceError) return error;
  return new DatabasePersistenceError('Не удалось выполнить операцию с Wiki в PostgreSQL', 503, { cause: error });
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
    if (error instanceof WikiRepositoryActionError) throw error;
    throw persistenceError(error);
  } finally {
    client?.release();
  }
}

interface LockedWikiActor { role: string | null; isSystemAdmin: boolean; }

async function lockWorkspaceActor(client: PoolClient, workspaceId: number, actorUserId: number, mode: 'share' | 'update'): Promise<LockedWikiActor> {
  const lockClause = mode === 'share' ? 'FOR SHARE' : 'FOR UPDATE';
  const workspace = await client.query(
    `SELECT id FROM public.workspaces WHERE id = $1 ${lockClause} /* wiki_acl_workspace_lock */`,
    [workspaceId]
  );
  if (!workspace.rows[0]) throw new WikiRepositoryActionError('Рабочее пространство не найдено', 404);
  const user = await client.query('SELECT role, is_active FROM public.users WHERE id = $1 FOR SHARE', [actorUserId]);
  if (!user.rows[0] || Number(user.rows[0].is_active) === 0) throw new WikiRepositoryActionError('Доступ запрещен', 403);
  const membership = await client.query(
    'SELECT role FROM public.workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE',
    [workspaceId, actorUserId]
  );
  const role = membership.rows[0]?.role == null ? null : String(membership.rows[0].role);
  const isSystemAdmin = user.rows[0].role === 'admin';
  if (!role && !isSystemAdmin) throw new WikiRepositoryActionError('Нет доступа к этому рабочему пространству', 403);
  return { role, isSystemAdmin };
}

function requireWikiDeletePermission(access: LockedWikiActor, actorUserId: number, pageAuthorId: number): void {
  if (!access.isSystemAdmin && access.role !== 'owner' && access.role !== 'admin' && pageAuthorId !== actorUserId) {
    throw new WikiRepositoryActionError('Удалить страницу может автор или администратор пространства', 403);
  }
}

async function assertParentInWorkspace(
  client: PoolClient,
  workspaceId: number,
  parentId: number | null,
  pageId?: number
): Promise<void> {
  if (parentId === null) return;
  if (!Number.isSafeInteger(parentId) || parentId <= 0 || parentId === pageId) {
    throw new WikiRepositoryActionError('Родительская страница не найдена в этом пространстве', 400);
  }
  const parent = await client.query(
    'SELECT id FROM public.wiki_pages WHERE id = $1 AND workspace_id = $2 FOR SHARE',
    [parentId, workspaceId]
  );
  if (parent.rowCount !== 1) {
    throw new WikiRepositoryActionError('Родительская страница не найдена в этом пространстве', 400);
  }
  if (pageId !== undefined) {
    const cycle = await client.query(
      `WITH RECURSIVE ancestors(id, parent_id) AS (
         SELECT id, parent_id FROM public.wiki_pages WHERE id = $1 AND workspace_id = $2
         UNION
         SELECT p.id, p.parent_id
         FROM public.wiki_pages p
         JOIN ancestors a ON p.id = a.parent_id
         WHERE p.workspace_id = $2
       )
       SELECT 1 FROM ancestors WHERE id = $3 LIMIT 1`,
      [parentId, workspaceId, pageId]
    );
    if (cycle.rowCount) {
      throw new WikiRepositoryActionError('Нельзя сделать страницу дочерней по отношению к самой себе', 400);
    }
  }
}

async function appendRevision(
  client: PoolClient,
  page: WikiPageRow,
  editorId: number
): Promise<WikiRevisionRow> {
  const result = await client.query(
    `INSERT INTO public.wiki_revisions (page_id, version, title, content, editor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [page.id, page.version, page.title, page.content, editorId, page.updated_at]
  );
  await client.query(
    `DELETE FROM public.wiki_revisions
     WHERE page_id = $1
       AND id NOT IN (
         SELECT id FROM public.wiki_revisions
         WHERE page_id = $1 ORDER BY version DESC LIMIT $2
       )`,
    [page.id, MAX_REVISIONS_PER_PAGE]
  );
  return mapRevision(result.rows[0]);
}

export async function exportWikiSnapshotFromPostgres(): Promise<{
  pages: Array<[number, WikiPageRow]>;
  revisions: Array<[number, WikiRevisionRow[]]>;
  pageSeq: number;
  revisionSeq: number;
}> {
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const pageResult = await client.query(
      `SELECT id, workspace_id, parent_id, title, content, linked_chat_ids_json, linked_task_ids_json,
              version, created_by, updated_by, created_at, updated_at
       FROM public.wiki_pages ORDER BY id ASC`
    );
    const revisionResult = await client.query(
      `SELECT id, page_id, version, title, content, editor_id, created_at
       FROM (
         SELECT id, page_id, version, title, content, editor_id, created_at,
                row_number() OVER (PARTITION BY page_id ORDER BY version DESC, id DESC) AS retention_rank
         FROM public.wiki_revisions
       ) retained
       WHERE retention_rank <= 50
       ORDER BY page_id ASC, version ASC, id ASC`
    );
    const sequenceResult = await client.query(
      `SELECT
         COALESCE(pg_sequence_last_value(pg_get_serial_sequence('public.wiki_pages', 'id')::regclass), 0) AS page_seq,
         COALESCE(pg_sequence_last_value(pg_get_serial_sequence('public.wiki_revisions', 'id')::regclass), 0) AS revision_seq`
    );
    const pages = pageResult.rows.map(mapPage);
    const revisions = revisionResult.rows.map(mapRevision);
    const revisionsByPage = new Map<number, WikiRevisionRow[]>();
    for (const revision of revisions) {
      const list = revisionsByPage.get(revision.page_id) ?? [];
      list.push(revision);
      revisionsByPage.set(revision.page_id, list);
    }
    await client.query('COMMIT');
    return {
      pages: pages.map((page) => [page.id, page]),
      revisions: Array.from(revisionsByPage.entries()),
      pageSeq: Math.max(pages.reduce((max, page) => Math.max(max, page.id), 0), Number(sequenceResult.rows[0]?.page_seq ?? 0)),
      revisionSeq: Math.max(revisions.reduce((max, revision) => Math.max(max, revision.id), 0), Number(sequenceResult.rows[0]?.revision_seq ?? 0)),
    };
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    throw persistenceError(error);
  } finally {
    client?.release();
  }
}

export async function listWikiPagesFromPostgres(workspaceId: number, actorUserId: number): Promise<WikiPageRow[]> {
  return inTransaction(async (client) => {
    await lockWorkspaceActor(client, workspaceId, actorUserId, 'share');
    const result = await client.query(
      `SELECT id, workspace_id, parent_id, title, content, linked_chat_ids_json, linked_task_ids_json, version, created_by, updated_by, created_at, updated_at
       FROM public.wiki_pages WHERE workspace_id = $1 ORDER BY title ASC, id ASC`,
      [workspaceId]
    );
    return result.rows.map(mapPage);
  });
}

export async function getWikiPageFromPostgres(workspaceId: number, pageId: number, actorUserId: number): Promise<WikiPageRow | null> {
  return inTransaction(async (client) => {
    await lockWorkspaceActor(client, workspaceId, actorUserId, 'share');
    const result = await client.query(
      `SELECT id, workspace_id, parent_id, title, content, linked_chat_ids_json, linked_task_ids_json, version, created_by, updated_by, created_at, updated_at
       FROM public.wiki_pages WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, pageId]
    );
    return result.rows[0] ? mapPage(result.rows[0]) : null;
  });
}

export async function createWikiPageInPostgres(input: {
  workspaceId: number;
  parentId: number | null;
  title: string;
  content: string;
  linkedChatIds: number[];
  linkedTaskIds: number[];
  actorUserId: number;
  now: string;
}): Promise<WikiPageRow> {
  return inTransaction(async (client) => {
    await lockWorkspaceActor(client, input.workspaceId, input.actorUserId, 'update');
    await assertParentInWorkspace(client, input.workspaceId, input.parentId);
    const inserted = await client.query(
      `INSERT INTO public.wiki_pages
       (workspace_id, parent_id, title, content, linked_chat_ids_json, linked_task_ids_json,
        version, created_by, updated_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $7, $8, $8) RETURNING *`,
      [input.workspaceId, input.parentId, input.title, input.content,
       JSON.stringify(normalizeIdList(input.linkedChatIds)), JSON.stringify(normalizeIdList(input.linkedTaskIds)),
       input.actorUserId, input.now]
    );
    const page = mapPage(inserted.rows[0]);
    await appendRevision(client, page, input.actorUserId);
    return page;
  });
}

export async function updateWikiPageInPostgres(input: {
  workspaceId: number;
  pageId: number;
  actorUserId: number;
  title: string;
  content: string;
  parentId: number | null;
  linkedChatIds: number[];
  linkedTaskIds: number[];
  now: string;
}): Promise<WikiPageRow | null> {
  return inTransaction(async (client) => {
    await lockWorkspaceActor(client, input.workspaceId, input.actorUserId, 'update');
    const current = await client.query(
      'SELECT * FROM public.wiki_pages WHERE id = $1 AND workspace_id = $2 FOR UPDATE',
      [input.pageId, input.workspaceId]
    );
    if (!current.rows[0]) return null;
    await assertParentInWorkspace(client, input.workspaceId, input.parentId, input.pageId);
    const updated = await client.query(
      `UPDATE public.wiki_pages
       SET title = $3, content = $4, parent_id = $5, linked_chat_ids_json = $6,
           linked_task_ids_json = $7, version = version + 1, updated_by = $8, updated_at = $9
       WHERE id = $1 AND workspace_id = $2 RETURNING *`,
      [input.pageId, input.workspaceId, input.title, input.content, input.parentId,
       JSON.stringify(normalizeIdList(input.linkedChatIds)), JSON.stringify(normalizeIdList(input.linkedTaskIds)),
       input.actorUserId, input.now]
    );
    const page = mapPage(updated.rows[0]);
    await appendRevision(client, page, input.actorUserId);
    return page;
  });
}

export async function deleteWikiPageFromPostgres(workspaceId: number, pageId: number, actorUserId: number): Promise<boolean> {
  return inTransaction(async (client) => {
    const access = await lockWorkspaceActor(client, workspaceId, actorUserId, 'update');
    const page = await client.query('SELECT parent_id, created_by FROM public.wiki_pages WHERE id = $1 AND workspace_id = $2 FOR UPDATE',
      [pageId, workspaceId]);
    if (!page.rows[0]) return false;
    requireWikiDeletePermission(access, actorUserId, Number(page.rows[0].created_by));
    await client.query('UPDATE public.wiki_pages SET parent_id = $3 WHERE workspace_id = $1 AND parent_id = $2',
      [workspaceId, pageId, page.rows[0].parent_id ?? null]);
    const deleted = await client.query('DELETE FROM public.wiki_pages WHERE id = $1 AND workspace_id = $2 RETURNING id',
      [pageId, workspaceId]);
    return deleted.rowCount === 1;
  });
}

export async function listWikiRevisionsFromPostgres(workspaceId: number, pageId: number, actorUserId: number): Promise<WikiRevisionRow[] | null> {
  return inTransaction(async (client) => {
    await lockWorkspaceActor(client, workspaceId, actorUserId, 'share');
    const page = await client.query('SELECT id FROM public.wiki_pages WHERE id = $1 AND workspace_id = $2', [pageId, workspaceId]);
    if (!page.rowCount) return null;
    const revisions = await client.query(
      `SELECT id, page_id, version, title, content, editor_id, created_at
       FROM public.wiki_revisions WHERE page_id = $1 ORDER BY version DESC, id DESC LIMIT $2`,
      [pageId, MAX_REVISIONS_PER_PAGE]
    );
    return revisions.rows.map(mapRevision);
  });
}

export async function restoreWikiRevisionInPostgres(input: {
  workspaceId: number;
  pageId: number;
  revisionId: number;
  actorUserId: number;
  now: string;
}): Promise<WikiPageRow | null> {
  return inTransaction(async (client) => {
    await lockWorkspaceActor(client, input.workspaceId, input.actorUserId, 'update');
    const pageResult = await client.query(
      'SELECT * FROM public.wiki_pages WHERE id = $1 AND workspace_id = $2 FOR UPDATE',
      [input.pageId, input.workspaceId]
    );
    if (!pageResult.rows[0]) return null;
    const revision = await client.query(
      'SELECT * FROM public.wiki_revisions WHERE id = $1 AND page_id = $2',
      [input.revisionId, input.pageId]
    );
    if (!revision.rows[0]) return null;
    const updated = await client.query(
      `UPDATE public.wiki_pages
       SET title = $3, content = $4, version = version + 1, updated_by = $5, updated_at = $6
       WHERE id = $1 AND workspace_id = $2 RETURNING *`,
      [input.pageId, input.workspaceId, revision.rows[0].title, revision.rows[0].content,
       input.actorUserId, input.now]
    );
    const page = mapPage(updated.rows[0]);
    await appendRevision(client, page, input.actorUserId);
    return page;
  });
}
