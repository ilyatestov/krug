import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { Pool } from 'pg';
import { isDatabaseConfigured, pool } from '../src/db/index.ts';
import { runPendingMigrations } from '../src/db/migrate.ts';
import {
  createChatTaskInPostgres,
  listChatTasksFromPostgres,
} from '../src/db/taskRepository.ts';
import {
  createWorkspaceInPostgres,
  exportWorkspacesSnapshotFromPostgres,
  linkChatToWorkspaceInPostgres,
} from '../src/db/workspaceRepository.ts';

const enabled = process.env['KRUG_RUN_POSTGRES_INTEGRATION_TESTS'] === '1' && isDatabaseConfigured();
const pgConfig = {
  host: process.env['SQL_HOST'],
  user: process.env['SQL_USER'],
  password: process.env['SQL_PASSWORD'],
  database: process.env['SQL_DB_NAME'],
};
let instanceB: Pool | null = enabled ? new Pool(pgConfig) : null;
let restartedInstance: Pool | null = null;
let createdUserId: number | null = null;
let createdChatId: number | null = null;
let createdWorkspaceId: number | null = null;

describe('PostgreSQL restart and multi-instance visibility', { skip: !enabled }, () => {
  after(async () => {
    if (restartedInstance) await restartedInstance.end();
    if (instanceB) { await instanceB.end(); instanceB = null; }
    if (createdWorkspaceId !== null) {
      await pool.query('DELETE FROM public.workspaces WHERE id = $1', [createdWorkspaceId]);
    }
    if (createdChatId !== null) {
      await pool.query('DELETE FROM public.chats WHERE id = $1', [createdChatId]);
    }
    if (createdUserId !== null) {
      await pool.query('DELETE FROM public.users WHERE id = $1', [createdUserId]);
    }
    await pool.end();
  });

  it('shares committed task/workspace changes across independent pools and after reconnect', async () => {
    await runPendingMigrations();
    const suffix = randomUUID().replace(/-/g, '');
    const user = await pool.query(
      'INSERT INTO public.users (username, password_hash, salt) VALUES ($1, $2, $3) RETURNING id',
      [`multi_instance_${suffix}`, 'integration-test-hash', 'integration-test-salt']
    );
    createdUserId = Number(user.rows[0].id);

    const chat = await pool.query(
      'INSERT INTO public.chats (created_by, title) VALUES ($1, $2) RETURNING id',
      [createdUserId, 'Multi-instance persistence test']
    );
    createdChatId = Number(chat.rows[0].id);
    await pool.query(
      'INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, $3)',
      [createdChatId, createdUserId, 'owner']
    );

    const now = new Date().toISOString();
    const task = await createChatTaskInPostgres({
      chatId: createdChatId,
      title: 'Created by instance A',
      createdBy: createdUserId,
      assigneeId: null,
      dueDate: null,
      now,
    });
    const inviteCode = `multi_${suffix}`;
    createdWorkspaceId = await createWorkspaceInPostgres({
      name: 'Multi-instance workspace',
      description: 'Visibility across independent PostgreSQL pools',
      color: '#2563eb',
      ownerId: createdUserId,
      inviteCode,
      now,
    });
    assert.equal(
      await linkChatToWorkspaceInPostgres({
        workspaceId: createdWorkspaceId,
        chatId: createdChatId,
        userId: createdUserId,
        now,
      }),
      'linked'
    );

    assert.ok(instanceB);
    const fromInstanceB = await instanceB.query(
      `SELECT t.title, w.name AS workspace_name, wc.chat_id
       FROM public.chat_tasks t
       JOIN public.workspaces w ON w.id = $2
       JOIN public.workspace_chats wc ON wc.workspace_id = w.id
       WHERE t.id = $1`,
      [task.id, createdWorkspaceId]
    );
    assert.equal(fromInstanceB.rows[0]?.title, 'Created by instance A');
    assert.equal(fromInstanceB.rows[0]?.workspace_name, 'Multi-instance workspace');
    assert.equal(Number(fromInstanceB.rows[0]?.chat_id), createdChatId);

    // Simulate a committed write from a second application instance.
    await instanceB.query('UPDATE public.chat_tasks SET title = $2 WHERE id = $1', [
      task.id,
      'Updated by instance B',
    ]);
    const visibleToA = await listChatTasksFromPostgres(createdChatId);
    assert.equal(visibleToA.tasks.find((item) => item.id === task.id)?.title, 'Updated by instance B');

    await instanceB.query('UPDATE public.workspaces SET color = $2 WHERE id = $1', [
      createdWorkspaceId,
      '#dc2626',
    ]);
    const workspaceSnapshot = await exportWorkspacesSnapshotFromPostgres();
    assert.equal(
      workspaceSnapshot.workspaces.find(([id]) => id === createdWorkspaceId)?.[1].color,
      '#dc2626'
    );

    // A fresh pool models a process restart: durable state must not depend on prior process memory.
    await instanceB.end();
    instanceB = null;
    restartedInstance = new Pool(pgConfig);
    const afterRestart = await restartedInstance.query(
      `SELECT t.title, w.color, wm.role
       FROM public.chat_tasks t
       JOIN public.workspaces w ON w.id = $2
       JOIN public.workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = $3
       WHERE t.id = $1`,
      [task.id, createdWorkspaceId, createdUserId]
    );
    assert.equal(afterRestart.rows[0]?.title, 'Updated by instance B');
    assert.equal(afterRestart.rows[0]?.color, '#dc2626');
    assert.equal(afterRestart.rows[0]?.role, 'owner');
  });
});
