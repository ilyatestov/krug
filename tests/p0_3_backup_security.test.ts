import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { totpCode } from '../src/auth.ts';
import {
  encryptBackupEnvelope,
  exportStoreSnapshot,
  exportStoreSnapshotAsync,
  flushPersistenceAsync,
  flushPersistenceSync,
  isEncryptedBackupEnvelope,
  REDACTED_SECRET,
  restoreLatestBackupIfEmpty,
  restoreStoreSnapshot,
} from '../src/backup.ts';
import { clearPushSubscriptions, getUserPushSubscriptions } from '../src/push.ts';
import { db, resetStore } from '../src/store.ts';

const require = createRequire(import.meta.url);

function validTinyPngBuffer(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  );
}

describe('P0-3: encrypted backups, sealed secrets, pushSubscriptions snapshot & non-blocking persistence', () => {
  let tmpDir = '';
  let prevDataDir: string | undefined;
  let prevBackupDir: string | undefined;
  let prevSqlitePath: string | undefined;
  let prevStorageDir: string | undefined;
  let prevStorageDriver: string | undefined;
  let prevAutoPersist: string | undefined;
  let prevAutoRestore: string | undefined;
  let prevKey: string | undefined;
  let prevAdminPassword: string | undefined;

  let server: http.Server;
  let baseUrl = '';

  async function api(route: string, options: RequestInit = {}) {
    const res = await fetch(`${baseUrl}${route}`, options);
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, headers: res.headers, json, text };
  }

  async function registerAndLogin(username: string, password: string) {
    const reg = await api('/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(reg.status, 200);
    const login = await api('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(login.status, 200);
    return { token: login.json.token as string, user: login.json.user as { id: number; username: string } };
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-p03-'));
    prevDataDir = process.env['KRUG_DATA_DIR'];
    prevBackupDir = process.env['KRUG_BACKUP_DIR'];
    prevSqlitePath = process.env['KRUG_SQLITE_PATH'];
    prevStorageDir = process.env['KRUG_STORAGE_DIR'];
    prevStorageDriver = process.env['KRUG_STORAGE_DRIVER'];
    prevAutoPersist = process.env['KRUG_AUTO_PERSIST'];
    prevAutoRestore = process.env['KRUG_AUTO_RESTORE'];
    prevKey = process.env['KRUG_FILE_ENCRYPTION_KEY'];
    prevAdminPassword = process.env['KRUG_ADMIN_PASSWORD'];

    process.env['KRUG_DATA_DIR'] = tmpDir;
    process.env['KRUG_BACKUP_DIR'] = path.join(tmpDir, 'backups');
    process.env['KRUG_SQLITE_PATH'] = path.join(tmpDir, 'krug.sqlite');
    process.env['KRUG_STORAGE_DIR'] = path.join(tmpDir, 'objects');
    process.env['KRUG_STORAGE_DRIVER'] = 'fs';
    process.env['KRUG_AUTO_PERSIST'] = '1';
    process.env['KRUG_AUTO_RESTORE'] = '1';
    process.env['KRUG_FILE_ENCRYPTION_KEY'] = 'p03-master-encryption-secret-for-tests-32b';
    process.env['KRUG_ADMIN_PASSWORD'] = 'P03AdminPass!123';

    resetStore();
    clearPushSubscriptions();
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetStore();
    clearPushSubscriptions();

    if (prevDataDir === undefined) delete process.env['KRUG_DATA_DIR'];
    else process.env['KRUG_DATA_DIR'] = prevDataDir;
    if (prevBackupDir === undefined) delete process.env['KRUG_BACKUP_DIR'];
    else process.env['KRUG_BACKUP_DIR'] = prevBackupDir;
    if (prevSqlitePath === undefined) delete process.env['KRUG_SQLITE_PATH'];
    else process.env['KRUG_SQLITE_PATH'] = prevSqlitePath;
    if (prevStorageDir === undefined) delete process.env['KRUG_STORAGE_DIR'];
    else process.env['KRUG_STORAGE_DIR'] = prevStorageDir;
    if (prevStorageDriver === undefined) delete process.env['KRUG_STORAGE_DRIVER'];
    else process.env['KRUG_STORAGE_DRIVER'] = prevStorageDriver;
    if (prevAutoPersist === undefined) delete process.env['KRUG_AUTO_PERSIST'];
    else process.env['KRUG_AUTO_PERSIST'] = prevAutoPersist;
    if (prevAutoRestore === undefined) delete process.env['KRUG_AUTO_RESTORE'];
    else process.env['KRUG_AUTO_RESTORE'] = prevAutoRestore;
    if (prevKey === undefined) delete process.env['KRUG_FILE_ENCRYPTION_KEY'];
    else process.env['KRUG_FILE_ENCRYPTION_KEY'] = prevKey;
    if (prevAdminPassword === undefined) delete process.env['KRUG_ADMIN_PASSWORD'];
    else process.env['KRUG_ADMIN_PASSWORD'] = prevAdminPassword;

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('encrypts disk/SQLite/downloaded backups, scrubs plaintext secrets, and preserves pushSubscriptions & 2FA on restore', async () => {
    // 1. Register admin + claim admin, create user, enable 2FA, create chat/message/webhook/push subscription
    const adminSession = await registerAndLogin('p03_admin', 'P03AdminPass!123');
    const adminToken = adminSession.token;
    const adminHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` };

    const claim = await api('/auth/claim-admin', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ passcode: 'P03AdminPass!123' }),
    });
    assert.equal(claim.status, 200);

    const aliceSession = await registerAndLogin('p03_alice', 'AliceSecretPass!1');
    const aliceToken = aliceSession.token;
    const aliceId = aliceSession.user.id;
    const aliceHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` };

    // Enable 2FA for alice
    const setup2fa = await api('/auth/2fa/setup', { method: 'POST', headers: aliceHeaders });
    assert.equal(setup2fa.status, 200);
    const totpSecret = setup2fa.json.secret as string;
    const code = totpCode(totpSecret);
    const verify2fa = await api('/auth/2fa/enable', {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ code }),
    });
    assert.equal(verify2fa.status, 200);

    // Register a webhook with secret & Web Push subscription
    const webhookSecret = 'whsec_super_secret_value_p03';
    const hookRes = await api('/webhooks', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        url: 'https://93.184.216.34/webhook-p03',
        event: 'new_message',
        secret: webhookSecret,
      }),
    });
    assert.equal(hookRes.status, 200);

    const p256dh = Buffer.concat([Buffer.from([0x04]), crypto.randomBytes(64)]).toString('base64url');
    const pushAuth = crypto.randomBytes(16).toString('base64url');
    const pushEndpoint = 'https://push.example.invalid/ep/p03-sub-1';
    const pushSubRes = await api('/users/me/push-subscribe', {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ endpoint: pushEndpoint, keys: { p256dh, auth: pushAuth } }),
    });
    assert.equal(pushSubRes.status, 200);

    // Verify push-subscriptions.json is encrypted at rest
    const pushFilePath = path.join(tmpDir, 'push-subscriptions.json');
    assert.ok(fs.existsSync(pushFilePath));
    const pushDiskRaw = fs.readFileSync(pushFilePath, 'utf-8');
    assert.equal(JSON.parse(pushDiskRaw).format, 'krug-encrypted-push-v1');
    assert.ok(!pushDiskRaw.includes(pushEndpoint));
    assert.ok(!pushDiskRaw.includes(p256dh));
    assert.ok(!pushDiskRaw.includes(pushAuth));

    // Create a group chat + secret message
    const chatRes = await api('/chats', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ kind: 'group', title: 'P03 Vault', member_ids: [aliceId] }),
    });
    assert.equal(chatRes.status, 200);
    const chatId = chatRes.json.id as number;
    const secretMarkerText = 'CONFIDENTIAL_P03_MESSAGE_MARKER_9812';
    const msgRes = await api(`/chats/${chatId}/messages`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ body: secretMarkerText }),
    });
    assert.equal(msgRes.status, 200);

    // Inspect in-memory snapshot scrubbing (SEC-04)
    const liveAlice = db.users.get(aliceId)!;
    const liveSessionHashes = Array.from(db.sessions.values()).map((s) => s.token_hash);
    const scrubbedSnap = exportStoreSnapshot();
    assert.equal(scrubbedSnap.version, 2);
    assert.ok(scrubbedSnap.sealed_secrets);
    assert.equal(scrubbedSnap.sessions?.length, 0);

    const exportedAlice = scrubbedSnap.users.find(([id]) => id === aliceId)?.[1];
    assert.ok(exportedAlice);
    assert.equal(exportedAlice.password_hash, REDACTED_SECRET);
    assert.equal(exportedAlice.salt, REDACTED_SECRET);
    assert.equal(exportedAlice.two_factor_secret, REDACTED_SECRET);

    const exportedHook = scrubbedSnap.webhooks[0]?.[1];
    assert.equal(exportedHook?.secret, REDACTED_SECRET);
    const exportedPush = scrubbedSnap.pushSubscriptions?.[0];
    assert.equal(exportedPush?.p256dh, REDACTED_SECRET);
    assert.equal(exportedPush?.auth, REDACTED_SECRET);

    const scrubbedWithoutSeal = JSON.stringify({ ...scrubbedSnap, sealed_secrets: undefined });
    assert.ok(!scrubbedWithoutSeal.includes(liveAlice.password_hash));
    assert.ok(!scrubbedWithoutSeal.includes(totpSecret));
    assert.ok(!scrubbedWithoutSeal.includes(webhookSecret));
    assert.ok(!scrubbedWithoutSeal.includes(p256dh));
    assert.ok(!scrubbedWithoutSeal.includes(pushAuth));
    for (const h of liveSessionHashes) {
      assert.ok(!scrubbedWithoutSeal.includes(h));
    }

    // 2. GET /admin/backup returns AES-256-GCM encrypted envelope
    const downloaded = await api('/admin/backup', { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(downloaded.status, 200);
    assert.ok(downloaded.headers.get('cache-control')?.includes('no-store'));
    assert.ok(isEncryptedBackupEnvelope(downloaded.json));
    assert.ok(!downloaded.text.includes(secretMarkerText));
    assert.ok(!downloaded.text.includes(totpSecret));
    assert.ok(!downloaded.text.includes(webhookSecret));
    assert.ok(!downloaded.text.includes(liveAlice.password_hash));

    // 3. POST /admin/backup saves encrypted file to KRUG_BACKUP_DIR
    const saved = await api('/admin/backup', { method: 'POST', headers: adminHeaders });
    assert.equal(saved.status, 200);
    const backupFilePath = path.join(tmpDir, 'backups', saved.json.filename);
    assert.ok(fs.existsSync(backupFilePath));
    const diskText = fs.readFileSync(backupFilePath, 'utf-8');
    assert.equal(JSON.parse(diskText).format, 'krug-encrypted-backup-v1');
    assert.ok(!diskText.includes(secretMarkerText));
    assert.ok(!diskText.includes(totpSecret));

    // 4. flushPersistenceAsync stores encrypted payload in SQLite and krug-auto-latest.json
    await flushPersistenceAsync();
    const autoFile = path.join(tmpDir, 'backups', 'krug-auto-latest.json');
    assert.ok(fs.existsSync(autoFile));
    assert.equal(JSON.parse(fs.readFileSync(autoFile, 'utf-8')).format, 'krug-encrypted-backup-v1');

    const sqlite = require('node:sqlite') as typeof import('node:sqlite');
    const conn = new sqlite.DatabaseSync(path.join(tmpDir, 'krug.sqlite'));
    const sqliteRow = conn.prepare('SELECT payload FROM krug_state WHERE id = 1').get() as { payload: string };
    conn.close();
    assert.equal(JSON.parse(sqliteRow.payload).format, 'krug-encrypted-backup-v1');
    assert.ok(!sqliteRow.payload.includes(secretMarkerText));
    assert.ok(!sqliteRow.payload.includes(totpSecret));

    // 5. Tampered ciphertext & wrong key fail closed without wiping live store
    const tampered = {
      ...downloaded.json,
      ciphertext_b64: Buffer.from('corrupted-bytes').toString('base64'),
    };
    const tamperRes = await api('/admin/backup/restore', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ snapshot: tampered }),
    });
    assert.equal(tamperRes.status, 400);
    assert.ok(db.users.has(aliceId), 'live store must stay intact when restore fails');

    process.env['KRUG_FILE_ENCRYPTION_KEY'] = 'completely-wrong-key-value-for-test';
    assert.throws(() => restoreStoreSnapshot(downloaded.json));
    process.env['KRUG_FILE_ENCRYPTION_KEY'] = 'p03-master-encryption-secret-for-tests-32b';

    // 6. Wipe memory & push subscriptions -> auto-restore from encrypted SQLite/disk
    resetStore();
    clearPushSubscriptions();
    assert.equal(db.users.size, 0);
    assert.equal(getUserPushSubscriptions(aliceId).length, 0);

    const autoRestore = restoreLatestBackupIfEmpty();
    assert.equal(autoRestore.restored, true);
    assert.ok(autoRestore.restored_users >= 2);
    assert.ok(autoRestore.restored_messages >= 1);

    // Restored alice keeps 2FA requirement and can log in with password + TOTP
    const loginStep1 = await api('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'p03_alice', password: 'AliceSecretPass!1' }),
    });
    assert.equal(loginStep1.status, 401);
    assert.equal(loginStep1.json.two_factor_required, true);

    const loginStep2 = await api('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'p03_alice',
        password: 'AliceSecretPass!1',
        totp_code: totpCode(totpSecret),
      }),
    });
    assert.equal(loginStep2.status, 200);
    assert.ok(loginStep2.json.token);

    // Restored active session bearer token still works
    const meWithOldToken = await api('/auth/me', {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    assert.equal(meWithOldToken.status, 200);
    assert.equal(meWithOldToken.json.username, 'p03_alice');

    // Restored webhook secret & Web Push subscription keys (DEF-04)
    const restoredHook = Array.from(db.webhooks.values()).find((w) => w.url.includes('webhook-p03'));
    assert.equal(restoredHook?.secret, webhookSecret);
    const restoredSubs = getUserPushSubscriptions(aliceId);
    assert.equal(restoredSubs.length, 1);
    assert.equal(restoredSubs[0].endpoint, pushEndpoint);
    assert.equal(restoredSubs[0].p256dh, p256dh);
    assert.equal(restoredSubs[0].auth, pushAuth);

    // Legacy v1 unencrypted snapshot converter still restores cleanly
    const legacySnapshot = {
      version: 1,
      created_at: new Date().toISOString(),
      users: [[aliceId, { ...db.users.get(aliceId)! }]],
      sessions: [],
      chats: Array.from(db.chats.entries()),
      chatMembers: [...db.chatMembers],
      messages: Array.from(db.messages.entries()),
      messageEdits: [...db.messageEdits],
      reactions: [...db.reactions],
      files: [],
      notifications: [],
      userGroups: [],
      groupMembers: [],
      webhooks: Array.from(db.webhooks.entries()),
      pushSubscriptions: [{ ...restoredSubs[0] }],
      auditLog: [],
      seq: { ...db.seq },
    };
    const legacyRestore = restoreStoreSnapshot(legacySnapshot);
    assert.equal(legacyRestore.restored_users, 1);
    assert.equal(getUserPushSubscriptions(aliceId).length, 1);

    // Re-wrap encrypted envelope restore check
    const rewrapped = encryptBackupEnvelope(scrubbedSnap);
    const envelopeRestore = restoreStoreSnapshot(rewrapped);
    assert.ok(envelopeRestore.restored_users >= 2);
  });

  it('ARCH-02: never calls fs.readFileSync on .enc object files during flushPersistenceSync / flushPersistenceAsync while keeping downloadable files intact', async () => {
    const fileUser = await registerAndLogin('p03_files_user', 'FilesPass!123');
    const token = fileUser.token;
    const pngBytes = validTinyPngBuffer();

    const upload = await api('/files/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        filename: 'arch02.png',
        mime_type: 'image/png',
        content_base64: pngBytes.toString('base64'),
      }),
    });
    assert.equal(upload.status, 200);
    const fileId = upload.json.id as number;
    const fileRec = db.files.get(fileId)!;
    assert.equal(fileRec.data.length, 0);

    const encReads: string[] = [];
    const origReadFileSync = fs.readFileSync;
    (fs as any).readFileSync = function patchedReadFileSync(filePath: fs.PathOrFileDescriptor, ...rest: any[]) {
      if (typeof filePath === 'string' && filePath.endsWith('.enc')) {
        encReads.push(filePath);
      }
      return origReadFileSync.call(fs, filePath, ...rest);
    };

    try {
      flushPersistenceSync();
      await flushPersistenceAsync();
      assert.equal(encReads.length, 0, 'persistence flush must not synchronously read .enc object files');

      const asyncFullSnapshot = await exportStoreSnapshotAsync({ includeExternalFileData: true });
      assert.equal(encReads.length, 0, 'async full snapshot export must use non-blocking external-object reads');
      const asyncFileEntry = asyncFullSnapshot.files.find(([id]) => id === fileId)?.[1];
      assert.ok(asyncFileEntry && asyncFileEntry.data_b64.length > 0);
    } finally {
      (fs as any).readFileSync = origReadFileSync;
    }

    // Even after auto-restore from external_storage flush, file download works from objects/*.enc
    resetStore();
    clearPushSubscriptions();
    const restored = restoreLatestBackupIfEmpty();
    assert.equal(restored.restored, true);

    const dl = await fetch(`${baseUrl}/files/${fileId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(dl.status, 200);
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    assert.ok(dlBuf.equals(pngBytes));
  });
});
