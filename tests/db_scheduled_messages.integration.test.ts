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
  releaseScheduledMessageClaimFromPostgres,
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

    // Terminal rows remain available briefly for diagnostics, then bounded cleanup prunes them.
    const oldTerminalTime = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    const recentTerminalTime = new Date().toISOString();
    const staleSent = await pool.query(
      `INSERT INTO public.scheduled_messages
        (chat_id, sender_id, body, send_at, status, created_at, updated_at)
       VALUES ($1, $2, 'old sent', $3, 'sent', $3, $3) RETURNING id`,
      [chatId, userId, oldTerminalTime]
    );
    const staleFailed = await pool.query(
      `INSERT INTO public.scheduled_messages
        (chat_id, sender_id, body, send_at, status, created_at, updated_at)
       VALUES ($1, $2, 'old failed', $3, 'failed', $3, $3) RETURNING id`,
      [chatId, userId, oldTerminalTime]
    );
    const recentTerminal = await pool.query(
      `INSERT INTO public.scheduled_messages
        (chat_id, sender_id, body, send_at, status, created_at, updated_at)
       VALUES ($1, $2, 'recent sent', $3, 'sent', $3, $3) RETURNING id`,
      [chatId, userId, recentTerminalTime]
    );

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
    const staleTerminalRows = await pool.query(
      'SELECT id FROM public.scheduled_messages WHERE id = ANY($1::int[])',
      [[Number(staleSent.rows[0].id), Number(staleFailed.rows[0].id)]]
    );
    assert.equal(staleTerminalRows.rowCount, 0);
    const recentTerminalRow = await pool.query(
      'SELECT status FROM public.scheduled_messages WHERE id = $1',
      [Number(recentTerminal.rows[0].id)]
    );
    assert.equal(recentTerminalRow.rows[0]?.status, 'sent');
    assert.equal(await deleteScheduledMessageFromPostgres(Number(recentTerminal.rows[0].id), chatId, userId), true);
    const claimedRows = [...claim1, ...claim2].filter((r) => r.chat_id === chatId);
    assert.deepEqual(claimedRows.map((r) => r.id), [a.record.id]);
    const dueClaim = claimedRows[0];
    assert.equal(dueClaim.status, 'processing');
    assert.ok(dueClaim.claim_token);

    const dispatchDbTestFlag = process.env['KRUG_ENABLE_DB_TESTS'];
    process.env['KRUG_ENABLE_DB_TESTS'] = '1';
    try {
      await createMessageTx({
        chat: undefined,
        chatId,
        userId,
        body: 'Scheduled message committed with its sent marker',
        msgType: 'text',
        fileId: null,
        replyTo: null,
        forwardedFrom: null,
        linkPreview: null,
        voiceDurationSec: null,
        now: new Date().toISOString(),
        notifDrafts: [],
        requireCurrentPostAccess: true,
        scheduledMessageClaim: { id: dueClaim.id, token: dueClaim.claim_token! },
      });
    } finally {
      if (dispatchDbTestFlag === undefined) delete process.env['KRUG_ENABLE_DB_TESTS'];
      else process.env['KRUG_ENABLE_DB_TESTS'] = dispatchDbTestFlag;
    }
    const sentRow = await pool.query(
      'SELECT status, sent_message_id, claim_token, lease_until FROM public.scheduled_messages WHERE id = $1',
      [a.record.id]
    );
    assert.equal(sentRow.rows[0]?.status, 'sent');
    assert.ok(Number(sentRow.rows[0]?.sent_message_id) > 0);
    assert.equal(sentRow.rows[0]?.claim_token, null);
    assert.equal(sentRow.rows[0]?.lease_until, null);

    // Send-now uses a lease; an expired claim is recoverable and an old token cannot release it.
    const sendNowClaimed = await claimScheduledMessageForSendNowFromPostgres(b.record.id, chatId, userId);
    assert.equal(sendNowClaimed?.id, b.record.id);
    assert.equal(sendNowClaimed?.status, 'processing');
    assert.ok(sendNowClaimed?.claim_token);
    await pool.query('UPDATE public.scheduled_messages SET lease_until = $2 WHERE id = $1', [
      b.record.id,
      new Date(Date.now() - 1_000).toISOString(),
    ]);
    const reclaimed = await claimDueScheduledMessagesFromPostgres(new Date().toISOString(), 10);
    const reclaimedB = reclaimed.find((r) => r.id === b.record.id);
    assert.ok(reclaimedB?.claim_token);
    assert.notEqual(reclaimedB?.claim_token, sendNowClaimed?.claim_token);

    const previousDbTestFlagForStaleClaim = process.env['KRUG_ENABLE_DB_TESTS'];
    process.env['KRUG_ENABLE_DB_TESTS'] = '1';
    try {
      await assert.rejects(
        createMessageTx({
          chat: undefined,
          chatId,
          userId,
          body: 'A stale claim must not create a duplicate message',
          msgType: 'text',
          fileId: null,
          replyTo: null,
          forwardedFrom: null,
          linkPreview: null,
          voiceDurationSec: null,
          now: new Date().toISOString(),
          notifDrafts: [],
          requireCurrentPostAccess: true,
          scheduledMessageClaim: { id: b.record.id, token: sendNowClaimed!.claim_token! },
        }),
        (error: unknown) => error instanceof DatabasePersistenceError && error.statusCode === 409
      );
      const messageCount = await pool.query(
        'SELECT COUNT(*)::int AS count FROM public.messages WHERE chat_id = $1 AND sender_id = $2',
        [chatId, userId]
      );
      assert.equal(Number(messageCount.rows[0]?.count), 2);
    } finally {
      if (previousDbTestFlagForStaleClaim === undefined) delete process.env['KRUG_ENABLE_DB_TESTS'];
      else process.env['KRUG_ENABLE_DB_TESTS'] = previousDbTestFlagForStaleClaim;
    }

    assert.equal(
      await releaseScheduledMessageClaimFromPostgres({
        id: b.record.id,
        claimToken: sendNowClaimed!.claim_token!,
        status: 'pending',
      }),
      false
    );
    assert.equal(
      await releaseScheduledMessageClaimFromPostgres({
        id: b.record.id,
        claimToken: reclaimedB!.claim_token!,
        status: 'pending',
      }),
      true
    );
    assert.equal(await deleteScheduledMessageFromPostgres(b.record.id, chatId, userId), true);

    // Chat delete cascade removes remaining scheduled rows
    await pool.query('DELETE FROM public.chats WHERE id = $1', [chatId]);
    const remaining = await pool.query('SELECT id FROM public.scheduled_messages WHERE chat_id = $1', [chatId]);
    assert.equal(remaining.rowCount, 0);
  });
});
