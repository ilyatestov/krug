import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { isDatabaseConfigured, pool } from '../src/db/index.ts';
import { runPendingMigrations } from '../src/db/migrate.ts';
import {
  createChatTaskInPostgres,
  deleteChatTaskFromPostgres,
  TaskRepositoryActionError,
  exportChatTasksSnapshotFromPostgres,
  listChatTasksFromPostgres,
  updateChatTaskInPostgres,
} from '../src/db/taskRepository.ts';

const enabled = process.env['KRUG_RUN_POSTGRES_INTEGRATION_TESTS'] === '1' && isDatabaseConfigured();
const createdChatIds: number[] = [];
const createdUserIds: number[] = [];

describe('PostgreSQL chat task persistence', { skip: !enabled }, () => {
  after(async () => {
    for (const chatId of createdChatIds) {
      await pool.query('DELETE FROM public.chats WHERE id = $1', [chatId]);
    }
    for (const userId of createdUserIds) {
      await pool.query('DELETE FROM public.users WHERE id = $1', [userId]);
    }
    await pool.end();
  });

  it('persists concurrent creates, updates, deletes, and chat cascades', async () => {
    await runPendingMigrations();

    const suffix = randomUUID().replace(/-/g, '');
    const user = await pool.query(
      'INSERT INTO public.users (username, password_hash, salt) VALUES ($1, $2, $3) RETURNING id',
      [`task_it_${suffix}`, 'integration-test-hash', 'integration-test-salt']
    );
    const userId = Number(user.rows[0].id);
    createdUserIds.push(userId);

    const chat = await pool.query(
      'INSERT INTO public.chats (created_by, title) VALUES ($1, $2) RETURNING id',
      [userId, 'Task persistence integration test']
    );
    const chatId = Number(chat.rows[0].id);
    createdChatIds.push(chatId);
    await pool.query(
      'INSERT INTO public.chat_members (chat_id, user_id) VALUES ($1, $2)',
      [chatId, userId]
    );

    const outsider = await pool.query(
      'INSERT INTO public.users (username, password_hash, salt) VALUES ($1, $2, $3) RETURNING id',
      [`task_outsider_${suffix}`, 'integration-test-hash', 'integration-test-salt']
    );
    const outsiderId = Number(outsider.rows[0].id);
    createdUserIds.push(outsiderId);

    const now = new Date().toISOString();
    await assert.rejects(
      createChatTaskInPostgres({
        chatId, title: 'Invalid assignee', createdBy: userId, assigneeId: outsiderId, dueDate: null, now,
      }),
      (error: unknown) => error instanceof TaskRepositoryActionError && error.statusCode === 400
    );

    const [first, second] = await Promise.all([
      createChatTaskInPostgres({
        chatId, title: 'Concurrent A', createdBy: userId, assigneeId: null, dueDate: '2028-02-29', now,
      }),
      createChatTaskInPostgres({
        chatId, title: 'Concurrent B', createdBy: userId, assigneeId: userId, dueDate: null, now,
      }),
    ]);
    assert.notEqual(first.id, second.id);

    let listing = await listChatTasksFromPostgres(chatId);
    assert.equal(listing.stats.total, 2);
    assert.equal(listing.stats.open, 2);
    assert.equal(listing.tasks.length, 2);
    const backupTasks = await exportChatTasksSnapshotFromPostgres();
    assert.deepEqual(new Set(backupTasks.filter(([id]) => id === first.id || id === second.id).map(([id]) => id)), new Set([first.id, second.id]));

    const updated = await updateChatTaskInPostgres({
      chatId, taskId: first.id, actorUserId: userId, title: 'Updated task', isDone: 1, completedBy: userId, now,
    });
    assert.equal(updated?.title, 'Updated task');
    assert.equal(updated?.is_done, 1);
    assert.equal(updated?.completed_by, userId);

    listing = await listChatTasksFromPostgres(chatId);
    assert.equal(listing.stats.done, 1);
    assert.equal(listing.stats.open, 1);

    assert.equal(await deleteChatTaskFromPostgres(chatId, second.id, userId), true);
    assert.equal(await deleteChatTaskFromPostgres(chatId, second.id, userId), false);

    // Authorization is rechecked while holding the membership row lock, not only in the route preflight.
    const channel = await pool.query(
      "INSERT INTO public.chats (created_by, title, kind) VALUES ($1, $2, 'channel') RETURNING id",
      [userId, 'Task channel authorization test']
    );
    const channelId = Number(channel.rows[0].id);
    createdChatIds.push(channelId);
    await pool.query('INSERT INTO public.chat_members (chat_id, user_id) VALUES ($1, $2)', [channelId, userId]);
    await assert.rejects(
      createChatTaskInPostgres({ chatId: channelId, title: 'Member cannot create', createdBy: userId, assigneeId: null, dueDate: null, now }),
      (error: unknown) => error instanceof TaskRepositoryActionError && error.statusCode === 403
    );
    await pool.query(
      "UPDATE public.chat_members SET role = 'owner' WHERE chat_id = $1 AND user_id = $2",
      [channelId, userId]
    );
    const channelTask = await createChatTaskInPostgres({
      chatId: channelId, title: 'Owner can create', createdBy: userId, assigneeId: null, dueDate: null, now,
    });
    assert.equal(channelTask.chat_id, channelId);

    await pool.query('DELETE FROM public.chat_members WHERE chat_id = $1 AND user_id = $2', [chatId, userId]);
    await assert.rejects(
      updateChatTaskInPostgres({ chatId, taskId: first.id, actorUserId: userId, title: 'Must not update', now }),
      (error: unknown) => error instanceof TaskRepositoryActionError && error.statusCode === 403
    );
    await assert.rejects(
      deleteChatTaskFromPostgres(chatId, first.id, userId),
      (error: unknown) => error instanceof TaskRepositoryActionError && error.statusCode === 403
    );
    await assert.rejects(
      createChatTaskInPostgres({ chatId, title: 'Must not create', createdBy: userId, assigneeId: null, dueDate: null, now }),
      (error: unknown) => error instanceof TaskRepositoryActionError && error.statusCode === 403
    );

    const cascadeChat = await pool.query(
      'INSERT INTO public.chats (created_by, title) VALUES ($1, $2) RETURNING id',
      [userId, 'Task cascade integration test']
    );
    const cascadeChatId = Number(cascadeChat.rows[0].id);
    createdChatIds.push(cascadeChatId);
    await pool.query('INSERT INTO public.chat_members (chat_id, user_id) VALUES ($1, $2)', [cascadeChatId, userId]);
    const cascadeTask = await createChatTaskInPostgres({
      chatId: cascadeChatId, title: 'Cascade me', createdBy: userId, assigneeId: null, dueDate: null, now,
    });
    await pool.query('DELETE FROM public.chats WHERE id = $1', [cascadeChatId]);
    const remaining = await pool.query('SELECT id FROM public.chat_tasks WHERE id = $1', [cascadeTask.id]);
    assert.equal(remaining.rowCount, 0);
  });
});
