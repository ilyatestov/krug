import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import http from 'node:http';
import type { PoolClient } from 'pg';
import { db } from '../src/store.ts';
import { deleteFileRecordByAvatarPathAsync } from '../src/files.ts';
import { fetchChatAndMembersFromDb, persistChatAsync } from '../src/db/repository.ts';
import { indexFileRecord, unindexFileRecord } from '../src/storeIndexes.ts';

let server: http.Server;
let baseUrl = '';
let pool: (typeof import('../src/db/index.ts'))['pool'];
let userId = 0;
let lockClient: PoolClient | null = null;
let staleFileId: number | null = null;
let aclChatId: number | null = null;
const aclFileIds: number[] = [];
const aclStorageKeys: string[] = [];
const previousStatementTimeout = process.env.KRUG_PG_STATEMENT_TIMEOUT_MS;
const enabled = process.env.KRUG_RUN_POSTGRES_INTEGRATION_TESTS === '1' && Boolean(
  process.env.SQL_HOST && process.env.SQL_USER && process.env.SQL_PASSWORD && process.env.SQL_DB_NAME
);

async function request(path: string, token: string): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const raw = await response.text();
  let json: any = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    json = { raw };
  }
  return { status: response.status, json };
}

async function assertChatFileReadDeniedAfterRevocation(path: string, token: string): Promise<void> {
  assert.ok(aclChatId !== null, 'the chat ACL fixture must exist');
  await pool.query(
    "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT (chat_id, user_id) DO NOTHING",
    [aclChatId, userId]
  );

  const revoker = await pool.connect();
  let pending: Promise<{ status: number; json: any }> | null = null;
  try {
    await revoker.query('BEGIN');
    await revoker.query(
      'SELECT id FROM public.chat_members WHERE chat_id = $1 AND user_id = $2 FOR UPDATE',
      [aclChatId, userId]
    );
    pending = request(path, token);
    const deadline = Date.now() + 5000;
    let observed: Array<{ wait_event_type: string | null; query: string }> = [];
    while (Date.now() < deadline) {
      const activity = await pool.query(
        `SELECT wait_event_type, query FROM pg_stat_activity
         WHERE datname = current_database()
           AND query LIKE '%chat-file-read-acl-lock%'
           AND wait_event_type = 'Lock'`
      );
      observed = activity.rows;
      if (observed.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(observed.length > 0, `chat file read did not wait for the membership lock: ${JSON.stringify(observed)}`);
    await revoker.query(
      'DELETE FROM public.chat_members WHERE chat_id = $1 AND user_id = $2',
      [aclChatId, userId]
    );
    await revoker.query('COMMIT');
    const denied = await pending;
    assert.equal(denied.status, 403, JSON.stringify(denied.json));
  } catch (error) {
    await revoker.query('ROLLBACK').catch(() => {});
    if (pending) await pending.catch(() => {});
    throw error;
  } finally {
    revoker.release();
  }
}


describe('PostgreSQL file routes fail closed on database read failures', { skip: !enabled }, () => {
  let token = '';

  before(async () => {
    process.env.KRUG_ENABLE_DB_TESTS = '1';
    process.env.KRUG_SKIP_AUTO_LISTEN = '1';
    process.env.KRUG_PG_STATEMENT_TIMEOUT_MS = '3000';
    process.env.KRUG_DEBUG_FILE_ACL = '1';

    const serverModule = await import('../server.ts');
    ({ pool } = await import('../src/db/index.ts'));
    const app = serverModule.createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (address && typeof address === 'object') baseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });

    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const password = 'StrongPassword123!';
    const registered = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: `file_fail_closed_${suffix}`, password }),
    });
    const registration = await registered.json() as any;
    assert.equal(registered.status, 200, JSON.stringify(registration));
    userId = Number(registration.user?.id || registration.id);
    assert.ok(userId > 0);

    const login = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: `file_fail_closed_${suffix}`, password }),
    });
    const loginResult = await login.json() as any;
    assert.equal(login.status, 200, JSON.stringify(loginResult));
    token = loginResult.token || loginResult.access_token;
    assert.ok(token);
  });

  after(async () => {
    if (lockClient) {
      await lockClient.query('ROLLBACK').catch(() => {});
      lockClient.release();
      lockClient = null;
    }
    if (staleFileId !== null) {
      const stale = db.files.get(staleFileId);
      if (stale) unindexFileRecord(stale);
      db.files.delete(staleFileId);
    }
    if (aclFileIds.length > 0) await pool.query('DELETE FROM public.files WHERE id = ANY($1::int[])', [aclFileIds]);
    if (aclStorageKeys.length > 0) await pool.query('DELETE FROM public.file_storage_gc WHERE storage_key = ANY($1::text[])', [aclStorageKeys]);
    if (aclChatId !== null) await pool.query('DELETE FROM public.chats WHERE id = $1', [aclChatId]);
    if (userId > 0) await pool.query('DELETE FROM public.users WHERE id = $1', [userId]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
    delete process.env.KRUG_ENABLE_DB_TESTS;
    delete process.env.KRUG_SKIP_AUTO_LISTEN;
    delete process.env.KRUG_DEBUG_FILE_ACL;
    if (previousStatementTimeout === undefined) delete process.env.KRUG_PG_STATEMENT_TIMEOUT_MS;
    else process.env.KRUG_PG_STATEMENT_TIMEOUT_MS = previousStatementTimeout;
  });

  it('keeps deleted file metadata invisible when a replica still has a stale local copy', async () => {
    const upload = await fetch(`${baseUrl}/files/upload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        filename: 'cross-replica-delete.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('deleted on another replica').toString('base64'),
      }),
    });
    const uploaded = await upload.json() as any;
    assert.equal(upload.status, 200, JSON.stringify(uploaded));
    const fileId = Number(uploaded.id);
    assert.ok(fileId > 0);
    const staleRecord = db.files.get(fileId);
    assert.ok(staleRecord);

    const deleted = await fetch(`${baseUrl}/files/${fileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(deleted.status, 200, await deleted.text());

    // Restore only the process-local record/indexes to simulate another replica
    // that has not yet observed the durable PostgreSQL deletion.
    db.files.set(fileId, staleRecord);
    indexFileRecord(staleRecord);
    staleFileId = fileId;

    const [download, listing, quota] = await Promise.all([
      request(`/files/${fileId}`, token),
      request('/files?limit=10', token),
      request('/files/quota', token),
    ]);
    assert.equal(download.status, 404, JSON.stringify(download.json));
    assert.equal(listing.status, 200, JSON.stringify(listing.json));
    assert.equal(listing.json.some((item: any) => item.id === fileId), false);
    assert.equal(quota.status, 200, JSON.stringify(quota.json));
    assert.equal(quota.json.user_used_bytes, 0);

    unindexFileRecord(staleRecord);
    db.files.delete(fileId);
    staleFileId = null;
  });

  it('requires live chat membership to delete chat-scoped uploads and blocks generic chat-avatar deletion', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const chatResult = await pool.query(
      "INSERT INTO public.chats (kind, title, created_by) VALUES ('group', $1, $2) RETURNING id",
      [`file_delete_acl_${suffix}`, userId]
    );
    aclChatId = Number(chatResult.rows[0].id);
    await pool.query(
      "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'owner')",
      [aclChatId, userId]
    );

    const insertFile = async (filename: string, chatId: number | null): Promise<number> => {
      const storageKey = `file-delete-acl-${suffix}-${filename}.enc`;
      aclStorageKeys.push(storageKey);
      const inserted = await pool.query(
        `INSERT INTO public.files
          (uploader_id, chat_id, filename, mime_type, size, stored_size, compressed, encrypted,
           key_id, iv_b64, auth_tag_b64, checksum, scan_status, storage_key, data_b64, created_at)
         VALUES ($1, $2, $3, 'text/plain', 1, 1, false, true, 'v1', $4, $5, $6, 'clean', $7, $8, NOW())
         RETURNING id`,
        [userId, chatId, filename, Buffer.alloc(12, 8).toString('base64'),
          Buffer.alloc(16, 9).toString('base64'), randomUUID().replace(/-/g, '').padEnd(64, '0').slice(0, 64),
          storageKey, Buffer.from('x').toString('base64')]
      );
      const id = Number(inserted.rows[0].id);
      aclFileIds.push(id);
      return id;
    };

    const chatFileId = await insertFile(`shared_${suffix}.txt`, aclChatId);
    await pool.query('DELETE FROM public.chat_members WHERE chat_id = $1 AND user_id = $2', [aclChatId, userId]);

    const revokedDelete = await fetch(`${baseUrl}/files/${chatFileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(revokedDelete.status, 403, await revokedDelete.text());
    const stillPresent = await pool.query('SELECT id FROM public.files WHERE id = $1', [chatFileId]);
    assert.equal(stillPresent.rowCount, 1, 'revoked uploader must not delete the shared file');

    await pool.query(
      "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'owner')",
      [aclChatId, userId]
    );
    const activeDelete = await fetch(`${baseUrl}/files/${chatFileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(activeDelete.status, 200, await activeDelete.text());

    const messageFileId = await insertFile(`message_attachment_${suffix}.txt`, null);
    await pool.query(
      "INSERT INTO public.messages (chat_id, sender_id, body, file_id) VALUES ($1, $2, 'shared attachment', $3)",
      [aclChatId, userId, messageFileId]
    );
    await pool.query('DELETE FROM public.chat_members WHERE chat_id = $1 AND user_id = $2', [aclChatId, userId]);
    const revokedAttachmentDelete = await fetch(`${baseUrl}/files/${messageFileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(revokedAttachmentDelete.status, 403, await revokedAttachmentDelete.text());
    const attachmentStillPresent = await pool.query('SELECT id FROM public.files WHERE id = $1', [messageFileId]);
    assert.equal(attachmentStillPresent.rowCount, 1, 'a former member must not delete a file referenced by a chat message');

    const avatarFileId = await insertFile(`chat_avatar_${suffix}.txt`, null);
    await pool.query('UPDATE public.chats SET avatar_path = $2 WHERE id = $1', [aclChatId, `/files/${avatarFileId}`]);
    const avatarDelete = await fetch(`${baseUrl}/files/${avatarFileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(avatarDelete.status, 403, await avatarDelete.text());
    const avatarStillPresent = await pool.query('SELECT id FROM public.files WHERE id = $1', [avatarFileId]);
    assert.equal(avatarStillPresent.rowCount, 1, 'generic file deletion must not bypass chat-avatar controls');

    await pool.query('UPDATE public.chats SET avatar_path = NULL WHERE id = $1', [aclChatId]);
    const personalDelete = await fetch(`${baseUrl}/files/${avatarFileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(personalDelete.status, 200, await personalDelete.text());
  });

  it('allows a current system admin to delete another uploader’s standalone file', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const password = 'StrongPassword123!';
    const registered = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: `file_admin_owner_${suffix}`, password }),
    });
    const registration = await registered.json() as any;
    assert.equal(registered.status, 200, JSON.stringify(registration));
    const otherUserId = Number(registration.user?.id || registration.id);
    assert.ok(otherUserId > 0);

    const storageKey = `file-delete-admin-${suffix}.enc`;
    aclStorageKeys.push(storageKey);
    const inserted = await pool.query(
      `INSERT INTO public.files
        (uploader_id, filename, mime_type, size, stored_size, compressed, encrypted,
         key_id, iv_b64, auth_tag_b64, checksum, scan_status, storage_key, data_b64, created_at)
       VALUES ($1, $2, 'text/plain', 1, 1, false, true, 'v1', $3, $4, $5, 'clean', $6, $7, NOW())
       RETURNING id`,
      [otherUserId, `admin_delete_${suffix}.txt`, Buffer.alloc(12, 16).toString('base64'),
        Buffer.alloc(16, 17).toString('base64'), randomUUID().replace(/-/g, '').padEnd(64, '0').slice(0, 64),
        storageKey, Buffer.from('admin').toString('base64')]
    );
    const fileId = Number(inserted.rows[0].id);
    aclFileIds.push(fileId);

    try {
      await pool.query("UPDATE public.users SET role = 'admin' WHERE id = $1", [userId]);
      const deleted = await fetch(`${baseUrl}/files/${fileId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(deleted.status, 200, await deleted.text());
      const stillPresent = await pool.query('SELECT id FROM public.files WHERE id = $1', [fileId]);
      assert.equal(stillPresent.rowCount, 0, 'a current system admin may delete a file owned by another user');
    } finally {
      await pool.query("UPDATE public.users SET role = 'user' WHERE id = $1", [userId]);
      await pool.query('DELETE FROM public.files WHERE id = $1', [fileId]);
      await pool.query('DELETE FROM public.users WHERE id = $1', [otherUserId]);
    }
  });

  it('rechecks chat membership after a concurrent revocation before deleting a chat-scoped file', async () => {
    assert.ok(aclChatId);
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const storageKey = `file-delete-membership-race-${suffix}.enc`;
    aclStorageKeys.push(storageKey);
    const inserted = await pool.query(
      `INSERT INTO public.files
        (uploader_id, chat_id, filename, mime_type, size, stored_size, compressed, encrypted,
         key_id, iv_b64, auth_tag_b64, checksum, scan_status, storage_key, data_b64, created_at)
       VALUES ($1, $2, $3, 'text/plain', 1, 1, false, true, 'v1', $4, $5, $6, 'clean', $7, $8, NOW())
       RETURNING id`,
      [userId, aclChatId, `membership_race_${suffix}.txt`, Buffer.alloc(12, 12).toString('base64'),
        Buffer.alloc(16, 13).toString('base64'), randomUUID().replace(/-/g, '').padEnd(64, '0').slice(0, 64),
        storageKey, Buffer.from('x').toString('base64')]
    );
    const fileId = Number(inserted.rows[0].id);
    aclFileIds.push(fileId);
    await pool.query(
      "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT (chat_id, user_id) DO NOTHING",
      [aclChatId, userId]
    );

    lockClient = await pool.connect();
    await lockClient.query('BEGIN');
    await lockClient.query(
      'SELECT id FROM public.chat_members WHERE chat_id = $1 AND user_id = $2 FOR UPDATE',
      [aclChatId, userId]
    );

    const deletePromise = fetch(`${baseUrl}/files/${fileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    await new Promise((resolve) => setTimeout(resolve, 75));
    await lockClient.query(
      'DELETE FROM public.chat_members WHERE chat_id = $1 AND user_id = $2',
      [aclChatId, userId]
    );
    await lockClient.query('COMMIT');
    lockClient.release();
    lockClient = null;

    const deleted = await deletePromise;
    assert.equal(deleted.status, 403, await deleted.text());
    const stillPresent = await pool.query('SELECT id FROM public.files WHERE id = $1', [fileId]);
    assert.equal(stillPresent.rowCount, 1, 'membership revoked before the transactional ACL lock must prevent deletion');

    await pool.query(
      "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT (chat_id, user_id) DO NOTHING",
      [aclChatId, userId]
    );
  });

  it('serializes a concurrent message attachment insert with generic file deletion', async () => {
    assert.ok(aclChatId);
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const storageKey = `file-delete-attachment-race-${suffix}.enc`;
    aclStorageKeys.push(storageKey);
    const inserted = await pool.query(
      `INSERT INTO public.files
        (uploader_id, filename, mime_type, size, stored_size, compressed, encrypted,
         key_id, iv_b64, auth_tag_b64, checksum, scan_status, storage_key, data_b64, created_at)
       VALUES ($1, $2, 'text/plain', 1, 1, false, true, 'v1', $3, $4, $5, 'clean', $6, $7, NOW())
       RETURNING id`,
      [userId, `attachment_race_${suffix}.txt`, Buffer.alloc(12, 14).toString('base64'),
        Buffer.alloc(16, 15).toString('base64'), randomUUID().replace(/-/g, '').padEnd(64, '0').slice(0, 64),
        storageKey, Buffer.from('x').toString('base64')]
    );
    const fileId = Number(inserted.rows[0].id);
    aclFileIds.push(fileId);
    await pool.query(
      "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT (chat_id, user_id) DO NOTHING",
      [aclChatId, userId]
    );

    lockClient = await pool.connect();
    await lockClient.query('BEGIN');
    await lockClient.query('SELECT id FROM public.files WHERE id = $1 FOR KEY SHARE', [fileId]);

    const deletePromise = fetch(`${baseUrl}/files/${fileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    await new Promise((resolve) => setTimeout(resolve, 75));
    const message = await lockClient.query(
      "INSERT INTO public.messages (chat_id, sender_id, body, file_id) VALUES ($1, $2, 'concurrent attachment', $3) RETURNING id",
      [aclChatId, userId, fileId]
    );
    const messageId = Number(message.rows[0].id);
    await lockClient.query('COMMIT');
    lockClient.release();
    lockClient = null;

    const deleted = await deletePromise;
    assert.equal(deleted.status, 200, await deleted.text());
    const attachment = await pool.query('SELECT file_id FROM public.messages WHERE id = $1', [messageId]);
    assert.equal(attachment.rows[0]?.file_id ?? null, null,
      'the FK must serialize deletion and clear the concurrent attachment reference rather than leave a dangling file id');
  });

  it('cleans avatar files from PostgreSQL references, not stale local owner indexes', async () => {
    assert.ok(aclChatId, 'the previous ACL test creates a chat for avatar-reference checks');
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const upload = await fetch(baseUrl + '/files/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: 'avatar_reference_' + suffix + '.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('avatar reference cleanup').toString('base64'),
      }),
    });
    const uploaded = await upload.json() as any;
    assert.equal(upload.status, 200, JSON.stringify(uploaded));
    const fileId = Number(uploaded.id);
    assert.ok(fileId > 0);
    aclFileIds.push(fileId);
    const stored = await pool.query('SELECT storage_key, checksum FROM public.files WHERE id = $1', [fileId]);
    const expectedStorageKey = stored.rows[0]?.storage_key || 'file_' + fileId + '_' + String(stored.rows[0]?.checksum || '').slice(0, 12) + '.enc';
    if (expectedStorageKey) aclStorageKeys.push(expectedStorageKey);
    const avatarPath = '/files/' + fileId + '?preview=1';

    // Write references directly to PostgreSQL, leaving this process's avatar
    // owner indexes stale (they still report that no avatar references exist).
    await pool.query('UPDATE public.users SET avatar_path = $2 WHERE id = $1', [userId, avatarPath]);
    await pool.query('UPDATE public.chats SET avatar_path = $2 WHERE id = $1', [aclChatId, '/files/' + fileId]);

    await pool.query('UPDATE public.chats SET avatar_path = NULL WHERE id = $1', [aclChatId]);
    const userAvatar = await deleteFileRecordByAvatarPathAsync(avatarPath);
    assert.equal(userAvatar, false, 'a user avatar reference must preserve the file');
    await pool.query('UPDATE public.chats SET avatar_path = $2 WHERE id = $1', [aclChatId, '/files/' + fileId]);
    await pool.query('UPDATE public.users SET avatar_path = NULL WHERE id = $1', [userId]);
    const sharedAvatar = await deleteFileRecordByAvatarPathAsync(avatarPath);
    assert.equal(sharedAvatar, false, 'a chat avatar reference must preserve the shared file');
    let present = await pool.query('SELECT id FROM public.files WHERE id = $1', [fileId]);
    assert.equal(present.rowCount, 1);

    await pool.query('UPDATE public.chats SET avatar_path = NULL WHERE id = $1', [aclChatId]);
    const message = await pool.query(
      "INSERT INTO public.messages (chat_id, sender_id, body, file_id) VALUES ($1, $2, 'avatar reused as attachment', $3) RETURNING id",
      [aclChatId, userId, fileId]
    );
    const messageId = Number(message.rows[0].id);
    const attachmentReference = await deleteFileRecordByAvatarPathAsync(avatarPath);
    assert.equal(attachmentReference, false, 'message attachments must not be deleted by avatar cleanup');
    present = await pool.query('SELECT id FROM public.files WHERE id = $1', [fileId]);
    assert.equal(present.rowCount, 1);

    await pool.query('DELETE FROM public.messages WHERE id = $1', [messageId]);
    const staleLocal = db.files.get(fileId);
    if (staleLocal) unindexFileRecord(staleLocal);
    db.files.delete(fileId);
    const orphanDeleted = await deleteFileRecordByAvatarPathAsync(avatarPath);
    assert.equal(orphanDeleted, true, 'a cold replica should delete an actually orphaned avatar');
    present = await pool.query('SELECT id FROM public.files WHERE id = $1', [fileId]);
    assert.equal(present.rowCount, 0);
    const queued = await pool.query('SELECT storage_key FROM public.file_storage_gc WHERE storage_key = ANY($1::text[])', [aclStorageKeys]);
    assert.ok(queued.rows.some((row) => row.storage_key === expectedStorageKey),
      'metadata deletion must enqueue durable object cleanup');
  });

  it('serializes avatar reference creation against orphan cleanup', async () => {
    assert.ok(aclChatId);
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const upload = await fetch(baseUrl + '/files/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: 'avatar_race_' + suffix + '.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('avatar race').toString('base64'),
      }),
    });
    const uploaded = await upload.json() as any;
    assert.equal(upload.status, 200, JSON.stringify(uploaded));
    const fileId = Number(uploaded.id);
    aclFileIds.push(fileId);
    const stored = await pool.query('SELECT storage_key FROM public.files WHERE id = $1', [fileId]);
    if (stored.rows[0]?.storage_key) aclStorageKeys.push(String(stored.rows[0].storage_key));
    const avatarPath = '/files/' + fileId;
    const current = await fetchChatAndMembersFromDb(aclChatId!);
    assert.ok(current);

    const [cleanup, referenceWrite] = await Promise.allSettled([
      deleteFileRecordByAvatarPathAsync(avatarPath),
      persistChatAsync({ ...current.chat, avatar_path: avatarPath, updated_at: new Date().toISOString() }),
    ]);
    const state = await pool.query(
      'SELECT f.id, c.avatar_path FROM public.files f CROSS JOIN public.chats c WHERE f.id = $1 AND c.id = $2',
      [fileId, aclChatId]
    );
    const fileExists = state.rowCount === 1;
    const chatReferencesFile = state.rows[0]?.avatar_path === avatarPath;
    assert.equal(chatReferencesFile && !fileExists, false,
      'a committed avatar reference must never point to a deleted file');
    if (referenceWrite.status === 'rejected') {
      assert.equal(fileExists, false, 'if cleanup wins, the later avatar reference must fail because the file is gone');
      assert.equal(cleanup.status, 'fulfilled');
    } else {
      assert.equal(fileExists, true, 'if avatar assignment wins, cleanup must preserve the file');
      assert.equal(chatReferencesFile, true);
      await persistChatAsync({ ...current.chat, avatar_path: null, updated_at: new Date().toISOString() });
      await deleteFileRecordByAvatarPathAsync(avatarPath);
    }
    await pool.query('UPDATE public.chats SET avatar_path = NULL WHERE id = $1', [aclChatId]);
  });

  it('does not fall back to local avatar indexes when PostgreSQL reference checks fail', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const upload = await fetch(baseUrl + '/files/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: 'avatar_db_failure_' + suffix + '.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('avatar db failure').toString('base64'),
      }),
    });
    const uploaded = await upload.json() as any;
    assert.equal(upload.status, 200, JSON.stringify(uploaded));
    const fileId = Number(uploaded.id);
    aclFileIds.push(fileId);
    const avatarPath = '/files/' + fileId;

    lockClient = await pool.connect();
    await lockClient.query('BEGIN');
    await lockClient.query('LOCK TABLE public.users IN ACCESS EXCLUSIVE MODE');
    await assert.rejects(() => deleteFileRecordByAvatarPathAsync(avatarPath));
    await lockClient.query('ROLLBACK');
    lockClient.release();
    lockClient = null;

    const stillPresent = await pool.query('SELECT id FROM public.files WHERE id = $1', [fileId]);
    assert.equal(stillPresent.rowCount, 1, 'a failed reference check must retain the file');
  });

  it('returns 503 when authoritative attachment-reference checks fail during deletion', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const storageKey = `file-delete-acl-db-failure-${suffix}.enc`;
    aclStorageKeys.push(storageKey);
    const inserted = await pool.query(
      `INSERT INTO public.files
        (uploader_id, filename, mime_type, size, stored_size, compressed, encrypted,
         key_id, iv_b64, auth_tag_b64, checksum, scan_status, storage_key, data_b64, created_at)
       VALUES ($1, $2, 'text/plain', 1, 1, false, true, 'v1', $3, $4, $5, 'clean', $6, $7, NOW())
       RETURNING id`,
      [userId, `acl_db_failure_${suffix}.txt`, Buffer.alloc(12, 10).toString('base64'),
        Buffer.alloc(16, 11).toString('base64'), randomUUID().replace(/-/g, '').padEnd(64, '0').slice(0, 64),
        storageKey, Buffer.from('x').toString('base64')]
    );
    const fileId = Number(inserted.rows[0].id);
    aclFileIds.push(fileId);

    lockClient = await pool.connect();
    await lockClient.query('BEGIN');
    await lockClient.query('LOCK TABLE public.messages IN ACCESS EXCLUSIVE MODE');

    const response = await fetch(`${baseUrl}/files/${fileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 503, await response.text());

    await lockClient.query('ROLLBACK');
    lockClient.release();
    lockClient = null;
    const stillPresent = await pool.query('SELECT id FROM public.files WHERE id = $1', [fileId]);
    assert.equal(stillPresent.rowCount, 1, 'a failed ACL lookup must not delete the file');
  });

  it('returns 503 instead of consulting stale local file state after PostgreSQL becomes unavailable', async () => {
    // Hold an ACCESS EXCLUSIVE lock from a separate connection. Repository reads
    // hit PostgreSQL, time out, and must return 503 instead of falling back to cache.
    lockClient = await pool.connect();
    await lockClient.query('BEGIN');
    await lockClient.query('LOCK TABLE public.files IN ACCESS EXCLUSIVE MODE');

    const [download, listing, quota] = await Promise.all([
      request('/files/2147483000', token),
      request('/files?limit=10', token),
      request('/files/quota', token),
    ]);
    assert.equal(download.status, 503, JSON.stringify(download.json));
    assert.equal(listing.status, 503, JSON.stringify(listing.json));
    assert.equal(quota.status, 503, JSON.stringify(quota.json));

    // Do not leak the deliberate table lock into subsequent race tests.
    await lockClient.query('ROLLBACK');
    lockClient.release();
    lockClient = null;
  });
  it('linearizes chat file listing with current membership and rejects a concurrent revocation', async () => {
    await assertChatFileReadDeniedAfterRevocation(`/files?chat_id=${aclChatId}&limit=10`, token);
  });

  it('linearizes chat storage quota reads with current membership and rejects a concurrent revocation', async () => {
    await assertChatFileReadDeniedAfterRevocation(`/files/quota?chat_id=${aclChatId}`, token);
  });

  it('linearizes file downloads with membership and rejects a concurrent revocation before exposing bytes', async () => {
    assert.ok(aclChatId);
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    await pool.query(
      "INSERT INTO public.chat_members (chat_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT (chat_id, user_id) DO NOTHING",
      [aclChatId, userId]
    );
    const storageKey = `file-download-membership-race-${suffix}.enc`;
    aclStorageKeys.push(storageKey);
    const inserted = await pool.query(
      `INSERT INTO public.files
        (uploader_id, chat_id, filename, mime_type, size, stored_size, compressed, encrypted,
         key_id, iv_b64, auth_tag_b64, checksum, scan_status, storage_key, data_b64, created_at)
       VALUES ($1, $2, $3, 'text/plain', 1, 1, false, true, 'v1', $4, $5, $6, 'clean', $7, $8, NOW())
       RETURNING id`,
      [userId, aclChatId, `download_race_${suffix}.txt`, Buffer.alloc(12, 21).toString('base64'),
        Buffer.alloc(16, 22).toString('base64'), randomUUID().replace(/-/g, '').padEnd(64, '0').slice(0, 64),
        storageKey, Buffer.from('must not be exposed').toString('base64')]
    );
    const fileId = Number(inserted.rows[0].id);
    aclFileIds.push(fileId);

    const revoker = await pool.connect();
    let pending: Promise<{ status: number; json: any }> | null = null;
    try {
      await revoker.query('BEGIN');
      await revoker.query(
        'DELETE FROM public.chat_members WHERE chat_id = $1 AND user_id = $2',
        [aclChatId, userId]
      );
      // The uncommitted DELETE holds the row lock. The download's FOR SHARE
      // must wait; committing now makes the revocation visible atomically.
      pending = request(`/files/${fileId}`, token);
      const deadline = Date.now() + 5000;
      let observed: Array<{ wait_event_type: string | null; query: string }> = [];
      while (Date.now() < deadline) {
        const activity = await pool.query(
          `SELECT pid, query_start, state, wait_event_type, wait_event, xact_start, query
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND query LIKE '%file-download-membership-acl-lock:${fileId}%'
             AND wait_event_type = 'Lock'`
        );
        observed = activity.rows;
        if (observed.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(observed.length > 0,
        `download did not wait for the membership lock: ${JSON.stringify(observed)}`);
      await revoker.query('COMMIT');
      const denied = await pending;
      assert.equal(denied.status, 403, JSON.stringify(denied.json));
      assert.equal(denied.json?.detail, 'Доступ запрещен');
    } catch (error) {
      await revoker.query('ROLLBACK').catch(() => {});
      if (pending) await pending.catch(() => {});
      throw error;
    } finally {
      revoker.release();
    }
  });

  it('checks expiry from the transactionally refreshed file metadata snapshot', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const storageKey = `file-download-expiry-race-${suffix}.enc`;
    aclStorageKeys.push(storageKey);
    const inserted = await pool.query(
      `INSERT INTO public.files
        (uploader_id, filename, mime_type, size, stored_size, compressed, encrypted,
         key_id, iv_b64, auth_tag_b64, checksum, scan_status, storage_key, data_b64, expires_at, created_at)
       VALUES ($1, $2, 'text/plain', 1, 1, false, true, 'v1', $3, $4, $5, 'clean', $6, $7,
               NOW() + INTERVAL '1 day', NOW())
       RETURNING id`,
      [userId, `expiry_race_${suffix}.txt`, Buffer.alloc(12, 41).toString('base64'),
        Buffer.alloc(16, 42).toString('base64'), randomUUID().replace(/-/g, '').padEnd(64, '0').slice(0, 64),
        storageKey, Buffer.from('expired before authorization snapshot').toString('base64')]
    );
    const fileId = Number(inserted.rows[0].id);
    aclFileIds.push(fileId);

    const expiryWriter = await pool.connect();
    let pending: Promise<{ status: number; json: any }> | null = null;
    try {
      await expiryWriter.query('BEGIN');
      await expiryWriter.query('SELECT id FROM public.files WHERE id = $1 FOR UPDATE', [fileId]);
      await expiryWriter.query(
        "UPDATE public.files SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1",
        [fileId]
      );
      // The preliminary non-locking lookup sees the old, future expiry.
      // Transactional authorization must wait and then return the new value.
      pending = request(`/files/${fileId}`, token);
      const deadline = Date.now() + 5000;
      let observed: Array<{ wait_event_type: string | null; query: string }> = [];
      while (Date.now() < deadline) {
        const activity = await pool.query(
          `SELECT pid, query_start, state, wait_event_type, wait_event, xact_start, query
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND query LIKE '%file-download-acl-lock:${fileId}%'
             AND wait_event_type = 'Lock'`
        );
        observed = activity.rows;
        if (observed.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(observed.length > 0,
        `download did not wait for the expiry metadata lock: ${JSON.stringify(observed)}`);
      await expiryWriter.query('COMMIT');
      const expired = await pending;
      assert.equal(expired.status, 404, JSON.stringify(expired.json));
    } catch (error) {
      await expiryWriter.query('ROLLBACK').catch(() => {});
      if (pending) await pending.catch(() => {});
      throw error;
    } finally {
      expiryWriter.release();
    }
  });

  it('does not let an uploader bypass membership when an attachment is committed during download authorization', async () => {
    assert.ok(aclChatId);
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    await pool.query('DELETE FROM public.chat_members WHERE chat_id = $1 AND user_id = $2', [aclChatId, userId]);
    const storageKey = `file-download-attachment-race-${suffix}.enc`;
    aclStorageKeys.push(storageKey);
    const inserted = await pool.query(
      `INSERT INTO public.files
        (uploader_id, filename, mime_type, size, stored_size, compressed, encrypted,
         key_id, iv_b64, auth_tag_b64, checksum, scan_status, storage_key, data_b64, created_at)
       VALUES ($1, $2, 'text/plain', 1, 1, false, true, 'v1', $3, $4, $5, 'clean', $6, $7, NOW())
       RETURNING id`,
      [userId, `attachment_race_${suffix}.txt`, Buffer.alloc(12, 31).toString('base64'),
        Buffer.alloc(16, 32).toString('base64'), randomUUID().replace(/-/g, '').padEnd(64, '0').slice(0, 64),
        storageKey, Buffer.from('private personal content').toString('base64')]
    );
    const fileId = Number(inserted.rows[0].id);
    aclFileIds.push(fileId);

    const attachmentWriter = await pool.connect();
    let pending: Promise<{ status: number; json: any }> | null = null;
    try {
      await attachmentWriter.query('BEGIN');
      await attachmentWriter.query('SELECT id FROM public.files WHERE id = $1 FOR KEY SHARE', [fileId]);
      pending = request(`/files/${fileId}`, token);
      const deadline = Date.now() + 5000;
      let observed: Array<{ wait_event_type: string | null; query: string }> = [];
      while (Date.now() < deadline) {
        const activity = await pool.query(
          `SELECT pid, query_start, state, wait_event_type, wait_event, xact_start, query
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND query LIKE '%file-download-acl-lock:${fileId}%'
             AND wait_event_type = 'Lock'`
        );
        observed = activity.rows;
        if (observed.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(observed.length > 0,
        `download did not wait for the attachment FK lock: ${JSON.stringify(observed)}`);
      await attachmentWriter.query(
        "INSERT INTO public.messages (chat_id, sender_id, body, file_id) VALUES ($1, $2, 'new attachment', $3)",
        [aclChatId, userId, fileId]
      );
      await attachmentWriter.query('COMMIT');
      const denied = await pending;
      assert.equal(denied.status, 403, JSON.stringify(denied.json));
      assert.equal(denied.json?.detail, 'Доступ запрещен');
    } catch (error) {
      await attachmentWriter.query('ROLLBACK').catch(() => {});
      if (pending) await pending.catch(() => {});
      throw error;
    } finally {
      attachmentWriter.release();
    }
  });

});
