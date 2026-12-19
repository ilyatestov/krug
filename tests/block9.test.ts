import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DEFAULT_MESSAGE_WINDOW, computeMessageWindow } from '../frontend/format.js';
import { createApp } from '../server.ts';
import { cacheClear } from '../src/cache.ts';
import { queryAuditLogFromDb, queryChatMessagesFromDb } from '../src/db/repository.ts';
import { chatMembers, chats, files, messages } from '../src/db/schema.ts';
import { clearMemoryObjects } from '../src/storage.ts';
import { db, resetStore } from '../src/store.ts';
import { attachWebSocket } from '../src/ws.ts';

describe('Block 9: Streaming File Encryption/Rotation, Direct SQL Helpers, ES API Split, Windowing & CI', () => {
  let server: http.Server;
  let baseUrl = '';
  let tmpDir = '';

  const savedEnv: Record<string, string | undefined> = {
    KRUG_BACKUP_DIR: process.env.KRUG_BACKUP_DIR,
    KRUG_ADMIN_PASSWORD: process.env.KRUG_ADMIN_PASSWORD,
    KRUG_STORAGE_DRIVER: process.env.KRUG_STORAGE_DRIVER,
    KRUG_STORAGE_DIR: process.env.KRUG_STORAGE_DIR,
    KRUG_FILE_ENCRYPTION_KEYS: process.env.KRUG_FILE_ENCRYPTION_KEYS,
    KRUG_FILE_ENCRYPTION_KEY_ID: process.env.KRUG_FILE_ENCRYPTION_KEY_ID,
  };

  before(async () => {
    resetStore();
    cacheClear();
    clearMemoryObjects();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-block9-'));
    process.env.KRUG_BACKUP_DIR = path.join(tmpDir, 'backups');
    process.env.KRUG_STORAGE_DIR = path.join(tmpDir, 'objects');
    process.env.KRUG_STORAGE_DRIVER = 'fs';
    process.env.KRUG_ADMIN_PASSWORD = 'block9-admin-pass';
    process.env.KRUG_FILE_ENCRYPTION_KEYS = 'v1:first-secret-key-material,v2:second-rotated-key-material';
    process.env.KRUG_FILE_ENCRYPTION_KEY_ID = 'v1';

    const app = createApp();
    server = http.createServer(app);
    attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as net.AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetStore();
    cacheClear();
    clearMemoryObjects();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(route: string, options: { method?: string; token?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = {};
    if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
    if (options.body !== undefined && !(options.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(`${baseUrl}${route}`, {
      method: options.method || 'GET',
      headers,
      body:
        options.body === undefined
          ? undefined
          : options.body instanceof FormData
            ? options.body
            : JSON.stringify(options.body),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, headers: res.headers, json, text };
  }

  it('streams large (>512KB) multipart uploads to encrypted fs objects, cleans temp files, and stream-decrypts on download', async () => {
    const reg = await api('/auth/register', {
      method: 'POST',
      body: { username: 'b9_stream_user', password: 'Password123!' },
    });
    assert.equal(reg.status, 200);
    const login = await api('/auth/login', {
      method: 'POST',
      body: { username: 'b9_stream_user', password: 'Password123!' },
    });
    const token = String(login.json.token);
    await api('/auth/claim-admin', { method: 'POST', token, body: { passcode: 'block9-admin-pass' } });

    const largeBytes = Buffer.alloc(650 * 1024, 'K');
    // Vary end bytes slightly so padding/auth tag covers entire stream
    largeBytes.write('TAIL-SIGNATURE-BLOCK9', largeBytes.length - 32, 'utf-8');

    const fd = new FormData();
    fd.append('upload', new Blob([largeBytes], { type: 'text/plain' }), 'large_stream.txt');
    const up = await api('/files/upload', { method: 'POST', token, body: fd });
    assert.equal(up.status, 200);
    assert.equal(up.json.key_id, 'v1');
    assert.equal(up.json.storage_driver, 'fs');
    assert.equal(up.json.size, largeBytes.length);

    const fileId = up.json.id as number;
    const storedRec = db.files.get(fileId)!;
    assert.equal(storedRec.data.length, 0);

    // Ensure temp upload directory has no leftover files
    const tempUploadDir = path.join(os.tmpdir(), 'krug-uploads');
    if (fs.existsSync(tempUploadDir)) {
      const remainingTemp = fs.readdirSync(tempUploadDir);
      assert.equal(remainingTemp.length, 0);
    }

    // Download streams straight from .enc object and reconstructs exact 650 KB payload
    const dlRes = await fetch(`${baseUrl}/files/${fileId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(dlRes.status, 200);
    const downloaded = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(downloaded.length, largeBytes.length);
    assert.ok(downloaded.equals(largeBytes));

    // Also verify multi-file disk upload cleans up temp files
    const fdMulti = new FormData();
    fdMulti.append('uploads', new Blob([Buffer.from('first file content')]), 'multi1.txt');
    fdMulti.append('uploads', new Blob([Buffer.from('second file content')]), 'multi2.txt');
    const upMulti = await api('/files/upload/multiple', { method: 'POST', token, body: fdMulti });
    assert.equal(upMulti.status, 200);
    assert.equal(upMulti.json.files.length, 2);
    if (fs.existsSync(tempUploadDir)) {
      assert.equal(fs.readdirSync(tempUploadDir).length, 0);
    }
  });

  it('supports key ring decryption across versions and admin key rotation via POST /files/rotate-keys', async () => {
    const login = await api('/auth/login', {
      method: 'POST',
      body: { username: 'b9_stream_user', password: 'Password123!' },
    });
    const token = String(login.json.token);

    const payloadV1 = Buffer.from('Secret payload encrypted under key v1');
    const fd1 = new FormData();
    fd1.append('upload', new Blob([payloadV1]), 'secret_v1.txt');
    const up1 = await api('/files/upload', { method: 'POST', token, body: fd1 });
    assert.equal(up1.status, 200);
    assert.equal(up1.json.key_id, 'v1');
    const fileId1 = up1.json.id as number;

    // Switch active encryption key to v2
    process.env.KRUG_FILE_ENCRYPTION_KEY_ID = 'v2';

    // New upload uses v2
    const payloadV2 = Buffer.from('Secret payload encrypted under key v2');
    const fd2 = new FormData();
    fd2.append('upload', new Blob([payloadV2]), 'secret_v2.txt');
    const up2 = await api('/files/upload', { method: 'POST', token, body: fd2 });
    assert.equal(up2.status, 200);
    assert.equal(up2.json.key_id, 'v2');

    // Old v1 file remains readable after switching active key to v2 (even after cache clear)
    cacheClear();
    const dlOld = await fetch(`${baseUrl}/files/${fileId1}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(dlOld.status, 200);
    assert.equal(Buffer.from(await dlOld.arrayBuffer()).toString('utf-8'), payloadV1.toString('utf-8'));

    // Rotate existing v1 files to v2
    const rot = await api('/files/rotate-keys', {
      method: 'POST',
      token,
      body: { target_key_id: 'v2' },
    });
    assert.equal(rot.status, 200);
    assert.equal(rot.json.target_key_id, 'v2');
    assert.ok(rot.json.rotated >= 2);
    assert.equal(db.files.get(fileId1)?.key_id, 'v2');

    // Rotated file still decrypts accurately after cache clear
    cacheClear();
    const dlAfterRotate = await fetch(`${baseUrl}/files/${fileId1}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(dlAfterRotate.status, 200);
    assert.equal(Buffer.from(await dlAfterRotate.arrayBuffer()).toString('utf-8'), payloadV1.toString('utf-8'));
  });

  it('computes windowed message ranges accurately, serves /api.js ES module, and keeps sw.js updated', async () => {
    assert.deepEqual(computeMessageWindow(0), {
      start: 0,
      end: 0,
      total: 0,
      hiddenBefore: 0,
      hiddenAfter: 0,
    });
    assert.deepEqual(computeMessageWindow(45, null, DEFAULT_MESSAGE_WINDOW), {
      start: 0,
      end: 45,
      total: 45,
      hiddenBefore: 0,
      hiddenAfter: 0,
    });
    assert.deepEqual(computeMessageWindow(250, null, 80), {
      start: 170,
      end: 250,
      total: 250,
      hiddenBefore: 170,
      hiddenAfter: 0,
    });
    assert.deepEqual(computeMessageWindow(250, 120, 80), {
      start: 40,
      end: 120,
      total: 250,
      hiddenBefore: 40,
      hiddenAfter: 130,
    });

    const apiJsRes = await api('/api.js');
    assert.equal(apiJsRes.status, 200);
    assert.ok((apiJsRes.headers.get('content-type') || '').includes('javascript'));
    assert.ok(apiJsRes.text.includes('createApiClient'));

    const swContent = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'frontend/sw.js'), 'utf-8');
    assert.ok(swContent.includes("'/api.js'"));
    assert.ok(swContent.includes("'/styles.css'"));
    assert.ok(swContent.includes("'/modals.js'"));
    assert.match(swContent, /krug-shell-v(?:[1-9]\d+|[4-9])/);
  });

  it('exposes optional direct SQL query helpers, aligned Drizzle schema columns, and Playwright + Docker CI jobs', async () => {
    const msgs = await queryChatMessagesFromDb({ chatId: 1, limit: 20, order: 'desc' });
    assert.equal(msgs, null);
    const audit = await queryAuditLogFromDb({ limit: 20 });
    assert.equal(audit, null);

    assert.ok('pinnedMessageId' in chats);
    assert.ok('muted' in chatMembers);
    assert.ok('keyId' in files);
    assert.ok('forwardedFrom' in messages);

    const migrateSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src/db/migrate.ts'), 'utf-8');
    assert.ok(migrateSrc.includes('0003_schema_block7_9_cols'));

    const ciYaml = fs.readFileSync(path.resolve(import.meta.dirname, '..', '.github/workflows/ci.yml'), 'utf-8');
    assert.ok(ciYaml.includes('@playwright/test'));
    assert.ok(ciYaml.includes('npx playwright test'));
    assert.ok(ciYaml.includes('docker build'));
  });
});
