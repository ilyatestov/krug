import { and, asc, count, desc, eq, gt, gte, ilike, inArray, isNull, like, lt, lte, or, sql } from 'drizzle-orm';
import { db as pgDb } from './index.ts';
import { mapChatRow, mapMessageRow, mergeMessageIntoMemDb, toIso } from './repoMappers.ts';
import { DatabasePersistenceError, getCustomDbBackendForTests, isDbPersistenceActive, type DbMessagesQueryOptions } from './repoTypes.ts';
import { auditLog, chatMembers, chatTasks, chats, files, messages, pushSubscriptions, users } from './schema.ts';
import type { AuditLogRecord, ChatRecord, FileRecord, MessageRecord } from '../store.ts';


function mapDbFileRow(row: typeof files.$inferSelect): FileRecord {
  return {
    id: row.id, uploader_id: row.uploaderId, chat_id: row.chatId,
    filename: row.filename, mime_type: row.mimeType, size: row.size,
    stored_size: row.storedSize, compressed: row.compressed, encrypted: row.encrypted,
    key_id: row.keyId || 'v1', storage_key: row.storageKey ?? null,
    iv: Buffer.from(row.ivB64, 'base64'), auth_tag: Buffer.from(row.authTagB64, 'base64'),
    checksum: row.checksum, scan_status: row.scanStatus,
    data: Buffer.from(row.dataB64 || '', 'base64'), created_at: toIso(row.createdAt),
    expires_at: row.expiresAt ? row.expiresAt.getTime() : null,
  };
}

export async function fetchFileFromDb(fileId: number): Promise<FileRecord | null | undefined> {
  if (!useAuthoritativePostgresReads()) return undefined;
  try {
    const rows = await pgDb.select().from(files).where(eq(files.id, fileId)).limit(1);
    return rows[0] ? mapDbFileRow(rows[0]) : null;
  } catch (error) {
    throw new DatabasePersistenceError('Не удалось получить файл из базы данных', 503, { cause: error });
  }
}

export async function fetchFilesByIdsFromDb(fileIds: number[]): Promise<FileRecord[] | undefined> {
  if (!useAuthoritativePostgresReads()) return undefined;
  const ids = Array.from(new Set(fileIds.filter((id) => Number.isInteger(id) && id > 0)));
  if (ids.length === 0) return [];
  try {
    const rows = await pgDb.select().from(files).where(inArray(files.id, ids));
    return rows.map(mapDbFileRow);
  } catch (error) {
    throw new DatabasePersistenceError('Не удалось получить метаданные вложений из базы данных', 503, { cause: error });
  }
}

export async function deleteExpiredFilesFromDb(now = new Date()): Promise<FileRecord[] | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    const rows = await pgDb.transaction(async (tx) => {
      const deleted = await tx.delete(files).where(lte(files.expiresAt, now)).returning();
      if (deleted.length > 0) {
        const notBefore = new Date(Date.now() + 10 * 60 * 1000);
        const values = deleted.map((row) => {
          const storageKey = row.storageKey || `file_${row.id}_${row.checksum.slice(0, 12)}.enc`;
          return sql`(${storageKey}, ${notBefore}, now())`;
        });
        // Chunk the VALUES list to stay comfortably below PostgreSQL's bind limit.
        for (let offset = 0; offset < values.length; offset += 500) {
          await tx.execute(sql`
            INSERT INTO public.file_storage_gc (storage_key, not_before, next_attempt_at)
            VALUES ${sql.join(values.slice(offset, offset + 500), sql`, `)}
            ON CONFLICT (storage_key) DO UPDATE
            SET not_before = GREATEST(file_storage_gc.not_before, EXCLUDED.not_before),
                next_attempt_at = LEAST(file_storage_gc.next_attempt_at, EXCLUDED.next_attempt_at)
          `);
        }
      }
      return deleted;
    });
    return rows.map(mapDbFileRow);
  } catch (error) {
    throw new DatabasePersistenceError('Не удалось удалить истекшие файлы из базы данных', 503, { cause: error });
  }
}

export async function listFilesFromDb(opts: { userId?: number; chatId?: number; limit: number }): Promise<FileRecord[] | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    const conditions = [or(isNull(files.expiresAt), gt(files.expiresAt, new Date()))!];
    if (opts.userId !== undefined) conditions.push(eq(files.uploaderId, opts.userId));
    if (opts.chatId !== undefined) conditions.push(eq(files.chatId, opts.chatId));
    const rows = await pgDb.select().from(files).where(and(...conditions))
      .orderBy(desc(files.id)).limit(Math.min(200, Math.max(1, opts.limit)));
    return rows.map(mapDbFileRow);
  } catch (error) {
    throw new DatabasePersistenceError('Не удалось получить список файлов из базы данных', 503, { cause: error });
  }
}

export async function getFileStorageUsageFromDb(opts: { userId?: number; chatId?: number }): Promise<number | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    const conditions = [or(isNull(files.expiresAt), gt(files.expiresAt, new Date()))!];
    if (opts.userId !== undefined) conditions.push(eq(files.uploaderId, opts.userId));
    if (opts.chatId !== undefined) conditions.push(eq(files.chatId, opts.chatId));
    const rows = await pgDb.select({ size: files.size }).from(files).where(and(...conditions));
    return rows.reduce((total, row) => total + row.size, 0);
  } catch (error) {
    throw new DatabasePersistenceError('Не удалось рассчитать использование хранилища', 503, { cause: error });
  }
}

/**
 * Authorize a download and capture its immutable file metadata under one
 * PostgreSQL transaction. The transaction is intentionally committed before
 * storage I/O or HTTP streaming begins.
 *
 * Lock order: actor user -> avatar advisory key -> file row -> sorted chat
 * membership rows. This matches file deletion and avatar-reference writers.
 * The file FOR UPDATE lock conflicts with the KEY SHARE lock taken by the
 * messages.file_id FK, so a concurrent attachment is either visible in the
 * reference snapshot or waits until this authorization has linearized.
 */
export async function authorizeFileDownloadFromDb(
  fileId: number,
  userId: number
): Promise<FileRecord | null | undefined> {
  if (!useAuthoritativePostgresReads()) return undefined;
  if (!Number.isInteger(fileId) || fileId <= 0 || !Number.isInteger(userId) || userId <= 0) {
    throw new DatabasePersistenceError('Некорректный запрос на скачивание файла', 400);
  }

  type AuthorizationResult =
    | { status: 'authorized'; file: FileRecord }
    | { status: 'missing' }
    | { status: 'denied' };

  let result: AuthorizationResult;
  try {
    result = await pgDb.transaction(async (tx): Promise<AuthorizationResult> => {
      const actorResult = await tx.execute(sql`
        SELECT role, is_active
        FROM public.users
        WHERE id = ${userId}
        FOR SHARE
      `);
      const actor = actorResult.rows?.[0] as
        | { role: string; is_active: number | boolean }
        | undefined;
      if (!actor || Number(actor.is_active) !== 1) {
        return { status: 'denied' };
      }

      // Avatar writers take this key after locking their owner row. Do not
      // acquire owner-row locks after this point.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`krug:avatar-file:${fileId}`}))`);

      const fileLock = await tx.execute(sql`
        SELECT id
        FROM public.files
        WHERE id = ${fileId}
        ${sql.raw(`/* file-download-acl-lock:${fileId} */`)}
        FOR UPDATE
      `);
      if (!fileLock.rows?.length) return { status: 'missing' };

      const fileRows = await tx.select().from(files).where(eq(files.id, fileId)).limit(1);
      const fileRow = fileRows[0];
      if (!fileRow) return { status: 'missing' };
      const file = mapDbFileRow(fileRow);

      if (actor.role === 'admin') return { status: 'authorized', file };

      const referenceResult = await tx.execute(sql`
        SELECT chat_id
        FROM public.files
        WHERE id = ${fileId} AND chat_id IS NOT NULL
        UNION
        SELECT chat_id
        FROM public.messages
        WHERE file_id = ${fileId} AND is_deleted = 0
        UNION
        SELECT id AS chat_id
        FROM public.chats
        WHERE avatar_path = ${`/files/${fileId}`}
           OR avatar_path LIKE ${`/files/${fileId}?%`}
      `);
      const associatedChatIds = Array.from(new Set(
        (referenceResult.rows ?? []).map((row) =>
          Number((row as { chat_id: number | string }).chat_id)
        ).filter((id) => Number.isInteger(id) && id > 0)
      )).sort((a, b) => a - b);

      if (associatedChatIds.length > 0) {
        // Lock all existing memberships in stable order. Access semantics
        // intentionally remain "member of at least one associated chat".
        const membershipResult = await tx.execute(sql`
          SELECT chat_id
          FROM public.chat_members
          WHERE chat_id IN (${sql.join(associatedChatIds.map((chatId) => sql`${chatId}`), sql`, `)})
            AND user_id = ${userId}
          ORDER BY chat_id
          ${sql.raw(`/* file-download-membership-acl-lock:${fileId} */`)}
          FOR SHARE
        `);
        return (membershipResult.rows?.length ?? 0) > 0
          ? { status: 'authorized', file }
          : { status: 'denied' };
      }

      const avatarResult = await tx.execute(sql`
        SELECT id
        FROM public.users
        WHERE is_active = 1
          AND (
            avatar_path = ${`/files/${fileId}`}
            OR avatar_path LIKE ${`/files/${fileId}?%`}
          )
        LIMIT 1
      `);
      if ((avatarResult.rows?.length ?? 0) > 0 || Number(file.uploader_id) === userId) {
        return { status: 'authorized', file };
      }
      return { status: 'denied' };
    });
  } catch (error) {
    // Optional allowlisted diagnostic for PostgreSQL integration runs. Never
    // emit arbitrary messages, stacks, SQL text, parameters, or file metadata.
    if (process.env.KRUG_DEBUG_FILE_ACL === '1') {
      const chain: string[] = [];
      const seen = new Set<object>();
      let current: unknown = error;
      for (let depth = 0; depth < 4 && current && typeof current === 'object' && !seen.has(current); depth += 1) {
        seen.add(current);
        const item = current as { constructor?: { name?: unknown }; code?: unknown; cause?: unknown };
        const rawName = item.constructor?.name;
        const name = typeof rawName === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(rawName)
          ? rawName
          : 'UnknownError';
        const code = typeof item.code === 'string' && /^[0-9A-Z]{2,10}$/.test(item.code)
          ? ` code=${item.code}`
          : '';
        chain.push(`${name}${code}`);
        current = item.cause;
      }
      process.stderr.write(`[file-acl] stage=authorization-transaction chain=${chain.join(' -> ') || 'UnknownError'}\n`);
    }
    // Only database/transaction failures are converted to 503. Deliberate
    // ACL denials are returned from the transaction and raised after commit,
    // so Drizzle cannot wrap them as query failures.
    throw fileAclFailure(error);
  }

  if (result.status === 'denied') {
    throw new DatabasePersistenceError('Доступ запрещен', 403);
  }
  return result.status === 'missing' ? null : result.file;
}

async function withLiveChatFileReadAccess<T>(
  chatId: number,
  userId: number,
  read: (tx: typeof pgDb) => Promise<T>
): Promise<T | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    return await pgDb.transaction(async (tx) => {
      const actorChatResult = await tx.execute(sql`
        SELECT u.is_active, u.role AS user_role
        FROM public.users u
        INNER JOIN public.chats c ON c.id = ${chatId}
        WHERE u.id = ${userId}
        FOR SHARE OF u, c
      `);
      const actorChat = actorChatResult.rows?.[0] as
        | { is_active: number | boolean; user_role: string }
        | undefined;
      if (!actorChat || Number(actorChat.is_active) !== 1) {
        throw new DatabasePersistenceError('Пользователь неактивен или чат не найден', 403);
      }

      const memberResult = await tx.execute(sql`
        SELECT user_id
        FROM public.chat_members
        WHERE chat_id = ${chatId} AND user_id = ${userId}
        /* chat-file-read-acl-lock */
        FOR SHARE
      `);
      const isSystemAdmin = actorChat.user_role === 'admin';
      if (!isSystemAdmin && (memberResult.rows?.length ?? 0) === 0) {
        throw new DatabasePersistenceError('Доступ к чату отозван', 403);
      }
      return await read(tx as unknown as typeof pgDb);
    });
  } catch (error) {
    if (error instanceof DatabasePersistenceError) throw error;
    throw fileAclFailure(error);
  }
}

export async function listChatFilesWithAccessFromDb(
  chatId: number,
  userId: number,
  limit: number
): Promise<FileRecord[] | null> {
  return withLiveChatFileReadAccess(chatId, userId, async (tx) => {
    const rows = await tx.select().from(files)
      .where(and(
        eq(files.chatId, chatId),
        or(isNull(files.expiresAt), gt(files.expiresAt, new Date()))
      ))
      .orderBy(desc(files.id))
      .limit(Math.min(200, Math.max(1, limit)));
    return rows.map(mapDbFileRow);
  });
}

export async function getChatFileStorageUsageWithAccessFromDb(
  chatId: number,
  userId: number
): Promise<number | null> {
  return withLiveChatFileReadAccess(chatId, userId, async (tx) => {
    const rows = await tx.select({ size: files.size }).from(files)
      .where(and(
        eq(files.chatId, chatId),
        or(isNull(files.expiresAt), gt(files.expiresAt, new Date()))
      ));
    return rows.reduce((total, row) => total + row.size, 0);
  });
}

export function areAuthoritativePostgresReadsEnabled(): boolean {
  return isDbPersistenceActive() && !getCustomDbBackendForTests();
}

function useAuthoritativePostgresReads(): boolean {
  return areAuthoritativePostgresReadsEnabled();
}

function fileAclFailure(error: unknown): DatabasePersistenceError {
  return new DatabasePersistenceError('Не удалось проверить права доступа к файлу', 503, { cause: error });
}

export async function isSystemAdminFromDb(userId: number): Promise<boolean | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    const rows = await pgDb.select({ role: users.role }).from(users).where(eq(users.id, userId)).limit(1);
    return rows[0]?.role === 'admin';
  } catch (error) {
    throw fileAclFailure(error);
  }
}

export async function findChatByInviteTokenFromDb(
  token: string,
  userId: number
): Promise<{ chat: ChatRecord; memberCount: number; alreadyMember: boolean } | null | undefined> {
  if (!useAuthoritativePostgresReads()) return undefined;
  try {
    const chatRows = await pgDb.select().from(chats).where(eq(chats.inviteToken, token)).limit(1);
    const row = chatRows[0];
    if (!row || row.kind === 'direct' || row.isArchived !== 0) return null;
    const [countRows, memberRows] = await Promise.all([
      pgDb.select({ value: count() }).from(chatMembers).where(eq(chatMembers.chatId, row.id)),
      pgDb.select({ userId: chatMembers.userId })
        .from(chatMembers)
        .where(and(eq(chatMembers.chatId, row.id), eq(chatMembers.userId, userId)))
        .limit(1),
    ]);
    return {
      chat: mapChatRow(row),
      memberCount: Number(countRows[0]?.value ?? 0),
      alreadyMember: memberRows.length > 0,
    };
  } catch (error) {
    throw new DatabasePersistenceError('Не удалось проверить пригласительную ссылку', 503, { cause: error });
  }
}

export async function listUserChatIdsFromDb(userId: number): Promise<number[] | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    const rows = await pgDb.select({ chatId: chatMembers.chatId })
      .from(chatMembers)
      .where(eq(chatMembers.userId, userId));
    return Array.from(new Set(rows.map((row) => row.chatId)));
  } catch (error) {
    throw new DatabasePersistenceError('Не удалось проверить доступ к чатам', 503, { cause: error });
  }
}

export async function isChatMemberOrAdminFromDb(chatId: number, userId: number): Promise<boolean | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    const [userRows, memberRows] = await Promise.all([
      pgDb.select({ role: users.role }).from(users).where(eq(users.id, userId)).limit(1),
      pgDb.select({ userId: chatMembers.userId })
        .from(chatMembers)
        .where(and(eq(chatMembers.chatId, chatId), eq(chatMembers.userId, userId)))
        .limit(1),
    ]);
    return userRows[0]?.role === 'admin' || memberRows.length > 0;
  } catch (error) {
    throw fileAclFailure(error);
  }
}

export async function isChatMemberFromDb(chatId: number, userId: number): Promise<boolean | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    const rows = await pgDb.select({ userId: chatMembers.userId })
      .from(chatMembers)
      .where(and(eq(chatMembers.chatId, chatId), eq(chatMembers.userId, userId)))
      .limit(1);
    return rows.length > 0;
  } catch (error) {
    throw fileAclFailure(error);
  }
}

export async function isChatAdminFromDb(chatId: number, userId: number): Promise<boolean | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    const [userRows, memberRows] = await Promise.all([
      pgDb.select({ role: users.role }).from(users).where(eq(users.id, userId)).limit(1),
      pgDb.select({ role: chatMembers.role })
        .from(chatMembers)
        .where(and(eq(chatMembers.chatId, chatId), eq(chatMembers.userId, userId)))
        .limit(1),
    ]);
    return userRows[0]?.role === 'admin' ||
      memberRows[0]?.role === 'owner' ||
      memberRows[0]?.role === 'admin';
  } catch (error) {
    throw fileAclFailure(error);
  }
}

export async function listChatMemberIdsFromDb(chatId: number): Promise<number[] | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    const rows = await pgDb.select({ userId: chatMembers.userId })
      .from(chatMembers)
      .innerJoin(users, eq(users.id, chatMembers.userId))
      .where(and(eq(chatMembers.chatId, chatId), eq(users.isActive, 1)));
    return Array.from(new Set(rows.map((row) => row.userId)));
  } catch (error) {
    throw new DatabasePersistenceError('Не удалось получить актуальный состав участников чата', 503, { cause: error });
  }
}

export async function getWikiTaskFromDb(
  taskId: number
): Promise<{ id: number; chat_id: number; title: string; is_done: boolean } | null | undefined> {
  if (!useAuthoritativePostgresReads()) return undefined;
  try {
    const rows = await pgDb.select({
      id: chatTasks.id,
      chat_id: chatTasks.chatId,
      title: chatTasks.title,
      is_done: chatTasks.isDone,
    }).from(chatTasks).where(eq(chatTasks.id, taskId)).limit(1);
    const task = rows[0];
    return task ? { ...task, is_done: Boolean(task.is_done) } : null;
  } catch (error) {
    throw new DatabasePersistenceError('Не удалось проверить доступ к задаче Wiki', 503, { cause: error });
  }
}

export async function listChatIdsReferencingFileFromDb(fileId: number): Promise<number[] | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    const rows = await pgDb.select({ chatId: messages.chatId })
      .from(messages)
      .where(and(eq(messages.fileId, fileId), eq(messages.isDeleted, 0)));
    return Array.from(new Set(rows.map((row) => row.chatId)));
  } catch (error) {
    throw fileAclFailure(error);
  }
}

export async function hasActiveUserAvatarFileFromDb(fileId: number): Promise<boolean | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    const rows = await pgDb.select({ id: users.id })
      .from(users)
      .where(and(
        eq(users.isActive, 1),
        or(eq(users.avatarPath, `/files/${fileId}`), like(users.avatarPath, `/files/${fileId}?%`))
      ))
      .limit(1);
    return rows.length > 0;
  } catch (error) {
    throw fileAclFailure(error);
  }
}

export async function listChatIdsWithAvatarFileFromDb(fileId: number): Promise<number[] | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    const rows = await pgDb.select({ id: chats.id })
      .from(chats)
      .where(or(eq(chats.avatarPath, `/files/${fileId}`), like(chats.avatarPath, `/files/${fileId}?%`)));
    return rows.map((row) => row.id);
  } catch (error) {
    throw fileAclFailure(error);
  }
}

export async function savePushSubscriptionInDb(
  userId: number,
  endpoint: string,
  p256dh: string,
  auth: string,
  userAgent: string
): Promise<void> {
  if (!isDbPersistenceActive() || getCustomDbBackendForTests()) return;
  try {
    await pgDb
      .insert(pushSubscriptions)
      .values({ userId, endpoint, p256dh, auth, userAgent })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: { userId, p256dh, auth, userAgent },
      });
  } catch (error) {
    console.error('Database push subscription save failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function deletePushSubscriptionInDb(userId: number, endpoint?: string): Promise<void> {
  if (!isDbPersistenceActive() || getCustomDbBackendForTests()) return;
  try {
    if (endpoint) {
      await pgDb
        .delete(pushSubscriptions)
        .where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint)));
    } else {
      await pgDb.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
    }
  } catch (error) {
    console.error('Database push subscription delete failed:', error);
  }
}

export async function loadPushSubscriptionsFromDb(): Promise<
  Array<{ user_id: number; endpoint: string; p256dh: string; auth: string; user_agent: string; created_at: string }>
> {
  if (!isDbPersistenceActive() || getCustomDbBackendForTests()) return [];
  try {
    const rows = await pgDb.select().from(pushSubscriptions);
    return rows.map((r) => ({
      user_id: r.userId,
      endpoint: r.endpoint,
      p256dh: r.p256dh,
      auth: r.auth,
      user_agent: r.userAgent,
      created_at: toIso(r.createdAt),
    }));
  } catch {
    return [];
  }
}

export async function searchChatMessagesInDb(chatId: number, query: string): Promise<MessageRecord[]> {
  if (!isDbPersistenceActive() || getCustomDbBackendForTests()) return [];
  try {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const rows = await pgDb
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.chatId, chatId),
          eq(messages.isDeleted, 0),
          sql`(to_tsvector('russian', ${messages.body}) @@ plainto_tsquery('russian', ${trimmed}) OR ${ilike(messages.body, `%${trimmed}%`)})`
        )
      )
      .orderBy(desc(messages.id))
      .limit(200);
    const mapped = rows.map(mapMessageRow);
    for (const message of mapped) mergeMessageIntoMemDb(message);
    return mapped;
  } catch (error) {
    throw new DatabasePersistenceError('Не удалось выполнить поиск по сообщениям', 503, { cause: error });
  }
}

export async function searchMessagesRussianFts(chatId: number, query: string): Promise<number[]> {
  if (!isDbPersistenceActive() || getCustomDbBackendForTests()) return [];
  try {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const rows = await pgDb
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.chatId, chatId),
          eq(messages.isDeleted, 0),
          sql`(to_tsvector('russian', ${messages.body}) @@ plainto_tsquery('russian', ${trimmed}) OR ${ilike(messages.body, `%${trimmed}%`)})`
        )
      )
      .orderBy(desc(messages.id))
      .limit(200);
    return rows.map((r) => r.id);
  } catch (error) {
    console.error('Full-text search failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function searchGlobalMessagesInDb(chatIds: number[], query: string, limit = 30): Promise<MessageRecord[]> {
  if (!isDbPersistenceActive() || getCustomDbBackendForTests() || chatIds.length === 0) return [];
  try {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const safeLimit = Math.min(100, Math.max(1, limit));
    const rows = await pgDb
      .select()
      .from(messages)
      .where(
        and(
          inArray(messages.chatId, chatIds),
          eq(messages.isDeleted, 0),
          sql`(to_tsvector('russian', ${messages.body}) @@ plainto_tsquery('russian', ${trimmed}) OR ${ilike(messages.body, `%${trimmed}%`)})`
        )
      )
      .orderBy(desc(messages.id))
      .limit(safeLimit);
    const mapped = rows.map(mapMessageRow);
    for (const message of mapped) mergeMessageIntoMemDb(message);
    return mapped;
  } catch (error) {
    throw new DatabasePersistenceError('Не удалось выполнить глобальный поиск сообщений', 503, { cause: error });
  }
}

export async function queryChatMessagesFromDb(opts: DbMessagesQueryOptions): Promise<MessageRecord[] | null> {
  if (!isDbPersistenceActive()) return null;
  const testBackend = getCustomDbBackendForTests();
  if (testBackend) {
    try {
      const mapped = await testBackend.read((ctx) =>
        ctx.queryChatMessages ? ctx.queryChatMessages(opts) : Promise.resolve(null as MessageRecord[] | null)
      );
      if (!mapped) return null;
      for (const m of mapped) {
        mergeMessageIntoMemDb(m);
      }
      return mapped;
    } catch (error) {
      console.error('Mock DB message query failed:', error);
      return null;
    }
  }
  try {
    const conditions = [eq(messages.chatId, opts.chatId), eq(messages.isDeleted, 0)];
    if (opts.beforeId !== undefined && opts.beforeId !== null) {
      conditions.push(lt(messages.id, opts.beforeId));
    }
    if (opts.afterId !== undefined && opts.afterId !== null) {
      conditions.push(gt(messages.id, opts.afterId));
    }
    if (opts.senderId !== undefined && opts.senderId !== null && Number.isFinite(opts.senderId)) {
      conditions.push(eq(messages.senderId, opts.senderId));
    }
    if (opts.dateFrom) {
      const fromDate = new Date(opts.dateFrom);
      if (!Number.isNaN(fromDate.getTime())) {
        conditions.push(gte(messages.createdAt, fromDate));
      }
    }
    if (opts.dateTo) {
      const toDate = new Date(opts.dateTo);
      if (!Number.isNaN(toDate.getTime())) {
        conditions.push(lte(messages.createdAt, toDate));
      }
    }

    const orderExpr = opts.order === 'asc' ? asc(messages.id) : desc(messages.id);
    const limit = Math.min(200, Math.max(1, Number(opts.limit || 50)));
    const offset = Math.max(0, Number(opts.offset || 0));

    const rows = await pgDb
      .select()
      .from(messages)
      .where(and(...conditions))
      .orderBy(orderExpr)
      .limit(limit)
      .offset(offset);

    const mapped = rows.map(mapMessageRow);
    for (const m of mapped) {
      mergeMessageIntoMemDb(m);
    }
    return mapped;
  } catch (error) {
    throw new DatabasePersistenceError('Не удалось получить историю сообщений из базы данных', 503, { cause: error });
  }
}

export async function queryAuditLogFromDb(opts: { limit: number; userId?: number }): Promise<AuditLogRecord[] | null> {
  if (!isDbPersistenceActive() || getCustomDbBackendForTests()) return null;
  try {
    const limit = Math.min(1000, Math.max(1, Number(opts.limit || 100)));
    const hasUser = opts.userId !== undefined && Number.isFinite(opts.userId);
    const baseQuery = pgDb.select().from(auditLog);
    const rows = hasUser
      ? await baseQuery.where(eq(auditLog.userId, opts.userId!)).orderBy(desc(auditLog.id)).limit(limit)
      : await baseQuery.orderBy(desc(auditLog.id)).limit(limit);

    return rows.map((a) => ({
      id: a.id,
      user_id: a.userId,
      action: a.action,
      details: a.details,
      ip_address: a.ipAddress,
      created_at: toIso(a.createdAt),
    }));
  } catch (error) {
    console.error('Direct SQL audit query failed:', error);
    return null;
  }
}


export interface FileStorageGcQueueStats {
  queue_depth: number;
  due: number;
  retrying: number;
  with_errors: number;
  max_attempts: number;
  oldest_age_seconds: number;
}

export async function getFileStorageGcStatsFromDb(): Promise<FileStorageGcQueueStats | null> {
  if (!useAuthoritativePostgresReads()) return null;
  try {
    const result = await pgDb.execute(sql`
      SELECT
        COUNT(*)::int AS queue_depth,
        COUNT(*) FILTER (WHERE not_before <= now() AND next_attempt_at <= now())::int AS due,
        COUNT(*) FILTER (WHERE attempts > 0)::int AS retrying,
        COUNT(*) FILTER (WHERE last_error IS NOT NULL)::int AS with_errors,
        COALESCE(MAX(attempts), 0)::int AS max_attempts,
        COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at))), 0)::int AS oldest_age_seconds
      FROM public.file_storage_gc
    `);
    const row = (result as unknown as { rows?: Array<Record<string, unknown>> }).rows?.[0];
    if (!row) throw new Error('GC queue aggregate returned no row');
    const numberField = (key: string): number => {
      const value = Number(row[key]);
      if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid GC metric: ${key}`);
      return Math.trunc(value);
    };
    return {
      queue_depth: numberField('queue_depth'),
      due: numberField('due'),
      retrying: numberField('retrying'),
      with_errors: numberField('with_errors'),
      max_attempts: numberField('max_attempts'),
      oldest_age_seconds: numberField('oldest_age_seconds'),
    };
  } catch (error) {
    throw new DatabasePersistenceError('Не удалось получить метрики очереди очистки файлов', 503, { cause: error });
  }
}
