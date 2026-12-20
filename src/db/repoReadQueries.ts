import { and, asc, desc, eq, gt, gte, ilike, inArray, lt, lte, sql } from 'drizzle-orm';
import { db as pgDb } from './index.ts';
import { mapMessageRow, mergeMessageIntoMemDb, toIso } from './repoMappers.ts';
import { getCustomDbBackendForTests, isDbPersistenceActive, type DbMessagesQueryOptions } from './repoTypes.ts';
import { auditLog, messages, pushSubscriptions } from './schema.ts';
import type { AuditLogRecord, MessageRecord } from '../store.ts';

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

export async function searchGlobalMessagesInDb(chatIds: number[], query: string, limit = 30): Promise<number[]> {
  if (!isDbPersistenceActive() || getCustomDbBackendForTests() || chatIds.length === 0) return [];
  try {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const safeLimit = Math.min(100, Math.max(1, limit));
    const rows = await pgDb
      .select({ id: messages.id })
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
    return rows.map((r) => r.id);
  } catch (error) {
    console.error('Global message search failed:', error);
    return [];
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
    console.error('Direct SQL message query failed:', error);
    return null;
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
