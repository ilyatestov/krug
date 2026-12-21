import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { isDatabaseConfigured, pool } from './index.ts';
import { runPendingMigrations } from './migrate.ts';
import { DatabasePersistenceError } from './repository.ts';
import { db as memDb, type ScheduledMessageRecord } from '../store.ts';

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapScheduledRow(row: Record<string, unknown>): ScheduledMessageRecord {
  return {
    id: Number(row.id),
    chat_id: Number(row.chat_id),
    sender_id: Number(row.sender_id),
    body: String(row.body),
    reply_to: row.reply_to === null || row.reply_to === undefined ? null : Number(row.reply_to),
    send_at: toIso(row.send_at as Date | string),
    status: String(row.status) as ScheduledMessageRecord['status'],
    error: row.error === null || row.error === undefined ? null : String(row.error),
    sent_message_id:
      row.sent_message_id === null || row.sent_message_id === undefined ? null : Number(row.sent_message_id),
    claim_token: row.claim_token === null || row.claim_token === undefined ? null : String(row.claim_token),
    lease_until: row.lease_until === null || row.lease_until === undefined ? null : toIso(row.lease_until as Date | string),
    attempts: Number(row.attempts ?? 0),
    created_at: toIso(row.created_at as Date | string),
    updated_at: toIso(row.updated_at as Date | string),
  };
}

function persistenceError(error: unknown): DatabasePersistenceError {
  if (error instanceof DatabasePersistenceError) return error;
  return new DatabasePersistenceError('Не удалось выполнить операцию с отложенными сообщениями в PostgreSQL', 503, {
    cause: error,
  });
}

let legacyScheduledImportPromise: Promise<void> | null = null;

async function ensureLegacySnapshotScheduledImported(): Promise<void> {
  if (legacyScheduledImportPromise) return legacyScheduledImportPromise;
  legacyScheduledImportPromise = (async () => {
    await runPendingMigrations();
    let client: PoolClient | undefined;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      await client.query('LOCK TABLE public.scheduled_messages IN SHARE ROW EXCLUSIVE MODE');
      const marker = await client.query(
        "SELECT 1 FROM public.schema_migrations WHERE version = 'legacy_scheduled_messages_snapshot_import_v1' LIMIT 1"
      );
      if (marker.rowCount === 0) {
        const existing = await client.query('SELECT COUNT(*)::int AS count FROM public.scheduled_messages');
        if (Number(existing.rows[0]?.count || 0) === 0 && memDb.scheduledMessages.size > 0) {
          for (const rec of memDb.scheduledMessages.values()) {
            await client.query(
              `INSERT INTO public.scheduled_messages
                (id, chat_id, sender_id, body, reply_to, send_at, status, error, sent_message_id, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
               ON CONFLICT (id) DO NOTHING`,
              [
                rec.id,
                rec.chat_id,
                rec.sender_id,
                rec.body,
                rec.reply_to ?? null,
                rec.send_at,
                rec.status,
                rec.error ?? null,
                rec.sent_message_id ?? null,
                rec.created_at,
                rec.updated_at,
              ]
            );
          }
          await client.query(
            `SELECT setval(
              pg_get_serial_sequence('public.scheduled_messages', 'id'),
              GREATEST(COALESCE((SELECT MAX(id) FROM public.scheduled_messages), 0), 1),
              EXISTS (SELECT 1 FROM public.scheduled_messages)
            )`
          );
        }
        await client.query(
          "INSERT INTO public.schema_migrations (version, description) VALUES ('legacy_scheduled_messages_snapshot_import_v1', 'One-time import of legacy snapshot scheduled messages') ON CONFLICT DO NOTHING"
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
    await legacyScheduledImportPromise;
  } catch (error) {
    legacyScheduledImportPromise = null;
    throw error;
  }
}

export function isPostgresScheduledPersistenceActive(): boolean {
  if (!isDatabaseConfigured() || process.env['KRUG_DISABLE_DB'] === '1') return false;
  if (process.env['KRUG_ENABLE_DB_TESTS'] === '1') return true;
  return !process.argv.some((arg) => arg.includes('.test.'));
}

export async function listPendingScheduledForUserChatFromPostgres(
  chatId: number,
  userId: number
): Promise<ScheduledMessageRecord[]> {
  await ensureLegacySnapshotScheduledImported();
  try {
    const result = await pool.query(
      `SELECT * FROM public.scheduled_messages
       WHERE chat_id = $1 AND sender_id = $2 AND status = 'pending'
       ORDER BY send_at ASC, id ASC`,
      [chatId, userId]
    );
    return result.rows.map(mapScheduledRow);
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function getScheduledChatPostAccessFromPostgres(
  chatId: number,
  userId: number
): Promise<{
  isActiveUser: boolean;
  isChatMember: boolean;
  chatKind: string | null;
  memberRole: string | null;
  userRole: string | null;
}> {
  try {
    const result = await pool.query(
      `SELECT u.is_active, u.role AS user_role, c.kind AS chat_kind, cm.role AS member_role
       FROM public.users u
       LEFT JOIN public.chats c ON c.id = $1
       LEFT JOIN public.chat_members cm ON cm.chat_id = $1 AND cm.user_id = u.id
       WHERE u.id = $2
       LIMIT 1`,
      [chatId, userId]
    );
    const row = result.rows[0];
    if (!row) {
      return { isActiveUser: false, isChatMember: false, chatKind: null, memberRole: null, userRole: null };
    }
    return {
      isActiveUser: Number(row.is_active) === 1,
      isChatMember: row.member_role !== null && row.member_role !== undefined,
      chatKind: row.chat_kind === null || row.chat_kind === undefined ? null : String(row.chat_kind),
      memberRole: row.member_role === null || row.member_role === undefined ? null : String(row.member_role),
      userRole: row.user_role === null || row.user_role === undefined ? null : String(row.user_role),
    };
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function createScheduledMessageInPostgres(input: {
  chatId: number;
  senderId: number;
  body: string;
  replyTo: number | null;
  sendAt: string;
  now: string;
  maxPendingPerUserChat: number;
}): Promise<{ limitExceeded: true } | { limitExceeded: false; record: ScheduledMessageRecord }> {
  await ensureLegacySnapshotScheduledImported();
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Serialize per (chat_id, sender_id) to enforce MAX_PENDING_PER_USER_CHAT atomically across replicas
    await client.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [input.chatId, input.senderId]);
    const countRes = await client.query(
      `SELECT COUNT(*)::int AS count FROM public.scheduled_messages
       WHERE chat_id = $1 AND sender_id = $2 AND status IN ('pending', 'processing')`,
      [input.chatId, input.senderId]
    );
    if (Number(countRes.rows[0]?.count || 0) >= input.maxPendingPerUserChat) {
      await client.query('COMMIT');
      return { limitExceeded: true };
    }
    const inserted = await client.query(
      `INSERT INTO public.scheduled_messages
        (chat_id, sender_id, body, reply_to, send_at, status, error, sent_message_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', NULL, NULL, $6, $6)
       RETURNING *`,
      [input.chatId, input.senderId, input.body, input.replyTo, input.sendAt, input.now]
    );
    await client.query('COMMIT');
    return { limitExceeded: false, record: mapScheduledRow(inserted.rows[0]) };
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    throw persistenceError(error);
  } finally {
    client?.release();
  }
}

export async function updateScheduledMessageInPostgres(input: {
  id: number;
  chatId: number;
  senderId: number;
  body?: string;
  sendAt?: string;
  now: string;
}): Promise<ScheduledMessageRecord | null> {
  await ensureLegacySnapshotScheduledImported();
  const sets: string[] = [];
  const values: unknown[] = [];
  const add = (col: string, val: unknown) => {
    values.push(val);
    sets.push(`${col} = $${values.length}`);
  };
  if (input.body !== undefined) add('body', input.body);
  if (input.sendAt !== undefined) add('send_at', input.sendAt);
  add('updated_at', input.now);
  values.push(input.id, input.chatId, input.senderId);
  try {
    const result = await pool.query(
      `UPDATE public.scheduled_messages
       SET ${sets.join(', ')}
       WHERE id = $${values.length - 2} AND chat_id = $${values.length - 1} AND sender_id = $${values.length} AND status = 'pending'
       RETURNING *`,
      values
    );
    return result.rows[0] ? mapScheduledRow(result.rows[0]) : null;
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function deleteScheduledMessageFromPostgres(
  id: number,
  chatId: number,
  senderId: number
): Promise<boolean> {
  await ensureLegacySnapshotScheduledImported();
  try {
    const result = await pool.query(
      'DELETE FROM public.scheduled_messages WHERE id = $1 AND chat_id = $2 AND sender_id = $3 AND status IN (\'pending\', \'processing\') RETURNING id',
      [id, chatId, senderId]
    );
    return result.rowCount === 1;
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function claimScheduledMessageForSendNowFromPostgres(
  id: number,
  chatId: number,
  senderId: number
): Promise<ScheduledMessageRecord | null> {
  await ensureLegacySnapshotScheduledImported();
  const claimToken = randomUUID();
  const now = new Date().toISOString();
  try {
    const result = await pool.query(
      `UPDATE public.scheduled_messages
       SET status = 'processing', claim_token = $4,
           lease_until = $5::timestamptz + interval '2 minutes',
           attempts = attempts + 1, updated_at = $5
       WHERE id = $1 AND chat_id = $2 AND sender_id = $3 AND status = 'pending'
       RETURNING *`,
      [id, chatId, senderId, claimToken, now]
    );
    return result.rows[0] ? mapScheduledRow(result.rows[0]) : null;
  } catch (error) {
    throw persistenceError(error);
  }
}

/**
 * Atomically claims due pending rows using FOR UPDATE SKIP LOCKED so concurrent
 * server replicas never dispatch the same scheduled message twice.
 */
export async function claimDueScheduledMessagesFromPostgres(
  nowIsoStr: string,
  limit = 25,
  leaseMs = 120_000
): Promise<ScheduledMessageRecord[]> {
  await ensureLegacySnapshotScheduledImported();
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query(
      `WITH stale_terminal AS (
         SELECT id
         FROM public.scheduled_messages
         WHERE status IN ('sent', 'failed')
           AND updated_at < $1::timestamptz - interval '30 days'
         ORDER BY updated_at ASC, id ASC
         LIMIT 500
         FOR UPDATE SKIP LOCKED
       )
       DELETE FROM public.scheduled_messages sm
       USING stale_terminal
       WHERE sm.id = stale_terminal.id`,
      [nowIsoStr]
    );
    const claimed = await client.query(
      `WITH due AS (
         SELECT id FROM public.scheduled_messages
         WHERE (status = 'pending' AND send_at <= $1)
            OR (status = 'processing' AND lease_until <= $1)
         ORDER BY send_at ASC, id ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE public.scheduled_messages sm
       SET status = 'processing',
           claim_token = gen_random_uuid()::text,
           lease_until = $1::timestamptz + ($3::int * interval '1 millisecond'),
           attempts = sm.attempts + 1,
           updated_at = $1
       FROM due
       WHERE sm.id = due.id
       RETURNING sm.*`,
      [nowIsoStr, limit, leaseMs]
    );
    await client.query('COMMIT');
    return claimed.rows.map(mapScheduledRow).sort((a, b) => a.send_at.localeCompare(b.send_at) || a.id - b.id);
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    throw persistenceError(error);
  } finally {
    client?.release();
  }
}

export async function releaseScheduledMessageClaimFromPostgres(input: {
  id: number;
  claimToken: string;
  status: 'pending' | 'failed';
  error?: string | null;
  now?: string;
}): Promise<boolean> {
  await ensureLegacySnapshotScheduledImported();
  try {
    const result = await pool.query(
      `UPDATE public.scheduled_messages
       SET status = $3, error = $4, claim_token = NULL, lease_until = NULL, updated_at = $5
       WHERE id = $1 AND status = 'processing' AND claim_token = $2
       RETURNING id`,
      [input.id, input.claimToken, input.status, input.error ?? null, input.now ?? new Date().toISOString()]
    );
    return result.rowCount === 1;
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function restoreScheduledMessageInPostgres(rec: ScheduledMessageRecord): Promise<void> {
  const restoredStatus = rec.status === 'processing' ? 'pending' : rec.status;
  try {
    await pool.query(
      `INSERT INTO public.scheduled_messages
        (id, chat_id, sender_id, body, reply_to, send_at, status, error, sent_message_id,
         claim_token, lease_until, attempts, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, NULL, $10, $11, $12)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         error = EXCLUDED.error,
         sent_message_id = EXCLUDED.sent_message_id,
         claim_token = NULL,
         lease_until = NULL,
         attempts = EXCLUDED.attempts,
         updated_at = EXCLUDED.updated_at`,
      [
        rec.id,
        rec.chat_id,
        rec.sender_id,
        rec.body,
        rec.reply_to ?? null,
        rec.send_at,
        restoredStatus,
        rec.error ?? null,
        rec.sent_message_id ?? null,
        rec.attempts ?? 0,
        rec.created_at,
        rec.updated_at,
      ]
    );
  } catch (error) {
    throw persistenceError(error);
  }
}

export async function exportScheduledMessagesSnapshotFromPostgres(): Promise<Array<[number, ScheduledMessageRecord]>> {
  await ensureLegacySnapshotScheduledImported();
  try {
    const result = await pool.query('SELECT * FROM public.scheduled_messages ORDER BY id ASC');
    return result.rows.map((row) => {
      const rec = mapScheduledRow(row);
      return [rec.id, rec];
    });
  } catch (error) {
    throw persistenceError(error);
  }
}
