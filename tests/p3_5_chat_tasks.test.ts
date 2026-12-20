import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { exportStoreSnapshot, restoreStoreSnapshot } from '../src/backup.ts';
import { db, resetStore } from '../src/store.ts';

let server: http.Server;
let baseUrl = '';

async function req(
  urlPath: string,
  options: { method?: string; token?: string; body?: unknown } = {}
) {
  const headers: Record<string, string> = {};
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function registerAndLogin(username: string) {
  await req('/auth/register', { method: 'POST', body: { username, password: 'Password123!' } });
  const login = await req('/auth/login', { method: 'POST', body: { username, password: 'Password123!' } });
  assert.equal(login.status, 200);
  return { token: login.data.token as string, userId: (login.data.user?.id ?? login.data.user_id) as number };
}

describe('P3-5: In-Chat Tasks & Checklists', () => {
  before(async () => {
    resetStore();
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('creates, toggles, validates assignee/due date, enforces ACL, and persists tasks across backup snapshots', async () => {
    const alice = await registerAndLogin('task_alice');
    const bob = await registerAndLogin('task_bob');
    const eve = await registerAndLogin('task_eve');

    const chatRes = await req('/chats', {
      method: 'POST',
      token: alice.token,
      body: { title: 'Sprint Board', kind: 'group' },
    });
    assert.equal(chatRes.status, 200);
    const chatId = chatRes.data.id as number;
    await req(`/chats/${chatId}/members`, { method: 'POST', token: alice.token, body: { user_id: bob.userId } });

    // Non-member blocked
    assert.equal((await req(`/chats/${chatId}/tasks`, { token: eve.token })).status, 403);
    assert.equal(
      (await req(`/chats/${chatId}/tasks`, { method: 'POST', token: eve.token, body: { title: 'Nope' } })).status,
      403
    );

    // Invalid assignee (not a member) rejected
    const badAssignee = await req(`/chats/${chatId}/tasks`, {
      method: 'POST',
      token: alice.token,
      body: { title: 'Assign outsider', assignee_id: eve.userId },
    });
    assert.equal(badAssignee.status, 400);

    // Invalid due date format rejected
    const badDate = await req(`/chats/${chatId}/tasks`, {
      method: 'POST',
      token: alice.token,
      body: { title: 'Bad date', due_date: 'tomorrow' },
    });
    assert.equal(badDate.status, 400);

    // Calendar-invalid dates must be rejected, not just malformed strings.
    for (const dueDate of ['2026-02-29', '2026-04-31', '2026-13-01', '0000-01-01']) {
      const invalidCalendarDate = await req(`/chats/${chatId}/tasks`, {
        method: 'POST',
        token: alice.token,
        body: { title: 'Invalid calendar date', due_date: dueDate },
      });
      assert.equal(invalidCalendarDate.status, 400, dueDate);
    }

    // Leap-year dates are valid.
    const leapYearTask = await req(`/chats/${chatId}/tasks`, {
      method: 'POST',
      token: alice.token,
      body: { title: 'Leap day', due_date: '2028-02-29' },
    });
    assert.equal(leapYearTask.status, 200);
    assert.equal(leapYearTask.data.task.due_date, '2028-02-29');

    // Invalid date updates must also be rejected without mutating the task.
    const invalidUpdate = await req(`/chats/${chatId}/tasks/${leapYearTask.data.task.id}`, {
      method: 'PUT',
      token: alice.token,
      body: { due_date: '2027-02-29' },
    });
    assert.equal(invalidUpdate.status, 400);

    // A mixed patch with an invalid date must not partially apply its valid fields.
    const rejectedMixedUpdate = await req(`/chats/${chatId}/tasks/${leapYearTask.data.task.id}`, {
      method: 'PUT',
      token: alice.token,
      body: { title: 'Must not be applied', due_date: '2027-02-29' },
    });
    assert.equal(rejectedMixedUpdate.status, 400);
    const unchangedTask = await req(`/chats/${chatId}/tasks`, { token: alice.token });
    assert.equal(
      unchangedTask.data.tasks.find((task: { id: number }) => task.id === leapYearTask.data.task.id)?.title,
      'Leap day'
    );

    // Keep the original task-count assertions isolated from this date-validation case.
    const deleteLeapYearTask = await req(`/chats/${chatId}/tasks/${leapYearTask.data.task.id}`, {
      method: 'DELETE',
      token: alice.token,
    });
    assert.equal(deleteLeapYearTask.status, 200);

    // Valid tasks created
    const t1 = await req(`/chats/${chatId}/tasks`, {
      method: 'POST',
      token: alice.token,
      body: { title: 'Подготовить релиз', assignee_id: bob.userId, due_date: '2026-12-31' },
    });
    assert.equal(t1.status, 200);
    assert.equal(t1.data.task.assignee_name, 'task_bob');
    assert.equal(t1.data.stats.total, 1);
    assert.equal(t1.data.stats.done, 0);

    const t2 = await req(`/chats/${chatId}/tasks`, {
      method: 'POST',
      token: bob.token,
      body: { title: 'Проверить логи' },
    });
    assert.equal(t2.status, 200);
    assert.equal(t2.data.stats.total, 2);

    // Toggle done by Bob
    const doneRes = await req(`/chats/${chatId}/tasks/${t1.data.task.id}`, {
      method: 'PUT',
      token: bob.token,
      body: { is_done: 1 },
    });
    assert.equal(doneRes.status, 200);
    assert.equal(doneRes.data.task.is_done, 1);
    assert.equal(doneRes.data.task.completed_by_name, 'task_bob');
    assert.equal(doneRes.data.stats.done, 1);

    // Open tasks appear before done tasks
    const listRes = await req(`/chats/${chatId}/tasks`, { token: alice.token });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.tasks[0].id, t2.data.task.id);
    assert.equal(listRes.data.tasks[1].is_done, 1);

    // Backup export -> reset -> restore preserves tasks and tasksByChat index
    const snap = exportStoreSnapshot();
    resetStore();
    assert.equal(db.chatTasks.size, 0);
    restoreStoreSnapshot(snap);
    assert.equal(db.chatTasks.size, 2);
    assert.equal(db.tasksByChat.get(chatId)?.size, 2);

    // Alice (owner) deletes Bob's task
    const delRes = await req(`/chats/${chatId}/tasks/${t2.data.task.id}`, {
      method: 'DELETE',
      token: alice.token,
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.data.stats.total, 1);
  });

  it('formats progress labels and registers task-modals.js in sw.js v20', async () => {
    const mod = (await import('../frontend/modals/task-modals.js')) as {
      formatTaskProgress: (done: number, total: number) => string;
    };
    assert.equal(mod.formatTaskProgress(0, 0), 'Нет задач');
    assert.equal(mod.formatTaskProgress(1, 4), 'Выполнено 1 из 4 (25%)');
    assert.equal(mod.formatTaskProgress(3, 3), 'Выполнено 3 из 3 (100%)');

    const sw = fs.readFileSync(path.join(process.cwd(), 'frontend', 'sw.js'), 'utf8');
    assert.ok(sw.includes("'/modals/task-modals.js'"));
    assert.match(sw, /const CACHE_NAME = 'krug-shell-v[2-9]\d'/);

    const html = fs.readFileSync(path.join(process.cwd(), 'frontend', 'index.html'), 'utf8');
    assert.ok(html.includes('id="tasksBtn"'));
  });
});
