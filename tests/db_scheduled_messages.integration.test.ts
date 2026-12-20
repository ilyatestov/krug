import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { isDatabaseConfigured, pool } from '../src/db/index.ts';
import { runPendingMigrations } from '../src/db/migrate.ts';
import { createMessageTx, DatabasePersistenceError } from '../src/db/repository.ts';
import { canAccessChannelPost } from '../src/scheduledMessages.ts';
import {
  claimDueScheduledMessagesFromPostgres,
  claimScheduledMessageForSendNowFromPostgres,
  createScheduledMessageInPostgres,
  deleteScheduledMessageFromPostgres,
  exportScheduledMessagesSnapshotFromPostgres,
  getScheduledChatPostAccessFromPostgres,
  listPendingScheduledForUserChatFromPostgres,
  restoreScheduledMessageInPostgres,
  updateScheduledMessageInPostgres,
} from '../src/db/scheduledRepository.ts';

const enabled = process.env['KRUG_RUN_POSTGRES_INTEGRATION_TESTS'] === '1' && isDatabaseConfigured();
const createdChatIds: number[] = [];
const createdUserIds: number[] = [];

describe('PostgreSQL scheduled messages persistence', { skip: !enabled }, () => {
  after(async () => {
    for (const chatId of createdChatIds) {
      await pool.query('DELETE FROM public.chats WHERE id = $1', [chatId]);
    }
    for (const userId of createdUserIds) {
      await pool.query('DELETE FROM public.users WHERE id = $1', [userId]);
    }
    await pool.end();
  });

  it('persists CRUD, atomic per-user limits, single-claim SKIP LOCKED dispatch, snapshot export, and cascades', async () => {
    await runPendingMigrations();
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const userRes = await pool.query(
      'INSERT INTO public.users (username, password_hash, salt) VALUES ($1, $2, $3) RETURNING id',
      [`sched_it_${suffix}`, 'hash', 'salt']
    );
    const userId = Number(userRes.rows[0].id);
    createdUserIds.push(userId);

    const chatRes = await pool.query(
      'INSERT INTO public.chats (created_by, title, kind) VALUES ($1, $2, $3) RETURNING id',
      [userId, 'Scheduled persistence integration test', 'channel']
    );
    const chatId = Number(chatRes.rows[0].id);
    createdChatIds.push(chatId);
    await pool.query(
      'INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, $3)',
      [chatId, userId, 'owner']
    );

    const initialAccess = await getScheduledChatPostAccessFromPostgres(chatId, userId);
    assert.equal(canAccessChannelPost(initialAccess), true);
    await pool.query(
      "UPDATE public.chat_members SET role = 'member' WHERE chat_id = $1 AND user_id = $2",
      [chatId, userId]
    );
    const demotedAccess = await getScheduledChatPostAccessFromPostgres(chatId, userId);
    assert.equal(canAccessChannelPost(demotedAccess), false);
    await pool.query(
      "UPDATE public.chat_members SET role = 'owner' WHERE chat_id = $1 AND user_id = $2",
      [chatId, userId]
    );

    const previousDbTestFlag = process.env['KRUG_ENABLE_DB_TESTS'];
    process.env['KRUG_ENABLE_DB_TESTS'] = '1';
    try {
      const nowForMessage = new Date().toISOString();
      await createMessageTx({
        chat: undefined,
        chatId,
        userId,
        body: 'Atomic authorization test message',
        msgType: 'text',
        fileId: null,
        replyTo: null,
        forwardedFrom: null,
        linkPreview: null,
        voiceDurationSec: null,
        now: nowForMessage,
        notifDrafts: [],
        requireCurrentPostAccess: true,
      });
      await pool.query(
        "UPDATE public.chat_members SET role = 'member' WHERE chat_id = $1 AND user_id = $2",
        [chatId, userId]
      );
      await assert.rejects(
        createMessageTx({
          chat: undefined,
          chatId,
          userId,
          body: 'This message must be rejected',
          msgType: 'text',
          fileId: null,
          replyTo: null,
          forwardedFrom: null,
          linkPreview: null,
          voiceDurationSec: null,
          now: new Date().toISOString(),
          notifDrafts: [],
          requireCurrentPostAccess: true,
        }),
        (error: unknown) => error instanceof DatabasePersistenceError && error.statusCode === 403
      );
      const createdCount = await pool.query(
        'SELECT COUNT(*)::int AS count FROM public.messages WHERE chat_id = $1 AND sender_id = $2',
        [chatId, userId]
      );
      assert.equal(Number(createdCount.rows[0]?.count), 1);
    } finally {
      if (previousDbTestFlag === undefined) delete process.env['KRUG_ENABLE_DB_TESTS'];
      else process.env['KRUG_ENABLE_DB_TESTS'] = previousDbTestFlag;
    }

    await pool.query(
      "UPDATE public.chat_members SET role = 'owner' WHERE chat_id = $1 AND user_id = $2",
      [chatId, userId]
    );

    const now = new Date().toISOString();
    const futureA = new Date(Date.now() + 60_000).toISOString();
    const futureB = new Date(Date.now() + 120_000).toISOString();

    const [a, b] = await Promise.all([
      createScheduledMessageInPostgres({
        chatId,
        senderId: userId,
        body: 'Msg A',
        replyTo: null,
        sendAt: futureA,
        now,
        maxPendingPerUserChat: 2,
      }),
      createScheduledMessageInPostgres({
        chatId,
        senderId: userId,
        body: 'Msg B',
        replyTo: null,
        sendAt: futureB,
        now,
        maxPendingPerUserChat: 2,
      }),
    ]);
    assert.equal(a.limitExceeded, false);
    assert.equal(b.limitExceeded, false);
    if (a.limitExceeded || b.limitExceeded) return;

    const overLimit = await createScheduledMessageInPostgres({
      chatId,
      senderId: userId,
      body: 'Msg C should exceed limit',
      replyTo: null,
      sendAt: futureB,
      now,
      maxPendingPerUserChat: 2,
    });
    assert.equal(overLimit.limitExceeded, true);

    const listed = await listPendingScheduledForUserChatFromPostgres(chatId, userId);
    assert.deepEqual(listed.map((r) => r.id), [a.record.id, b.record.id]);

    const snapshot = await exportScheduledMessagesSnapshotFromPostgres();
    assert.ok(snapshot.some(([id]) => id === a.record.id));
    assert.ok(snapshot.some(([id]) => id === b.record.id));

    const updated = await updateScheduledMessageInPostgres({
      id: a.record.id,
      chatId,
      senderId: userId,
      body: 'Msg A updated',
      now,
    });
    assert.equal(updated?.body, 'Msg A updated');

    // Parallel dispatchers must claim a due row exactly once via FOR UPDATE SKIP LOCKED
    const dueTime = new Date(Date.now() - 10_000).toISOString();
    await updateScheduledMessageInPostgres({
      id: a.record.id,
      chatId,
      senderId: userId,
      sendAt: dueTime,
      now,
    });
    const [claim1, claim2] = await Promise.all([
      claimDueScheduledMessagesFromPostgres(new Date().toISOString(), 10),
      claimDueScheduledMessagesFromPostgres(new Date().toISOString(), 10),
    ]);
    const claimedIds = [...claim1, ...claim2].filter((r) => r.chat_id === chatId).map((r) => r.id);
    assert.deepEqual(claimedIds, [a.record.id]);

    // Restore on simulated failure preserves failed status & error text
    await restoreScheduledMessageInPostgres({
      ...a.record,
      status: 'failed',
      error: 'Simulated send failure',
      updated_at: now,
    });
    const afterRestore = await pool.query('SELECT status, error FROM public.scheduled_messages WHERE id = $1', [a.record.id]);
    assert.equal(afterRestore.rows[0]?.status, 'failed');
    assert.equal(afterRestore.rows[0]?.error, 'Simulated send failure');

    // Send-now claim & delete
    const sendNowClaimed = await claimScheduledMessageForSendNowFromPostgres(b.record.id, chatId, userId);
    assert.equal(sendNowClaimed?.id, b.record.id);
    assert.equal(await deleteScheduledMessageFromPostgres(b.record.id, chatId, userId), false);

    // Chat delete cascade removes remaining scheduled rows
    await pool.query('DELETE FROM public.chats WHERE id = $1', [chatId]);
    const remaining = await pool.query('SELECT id FROM public.scheduled_messages WHERE chat_id = $1', [chatId]);
    assert.equal(remaining.rowCount, 0);
  });
});
