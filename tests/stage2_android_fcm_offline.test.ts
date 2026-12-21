import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

let server: http.Server;
let baseUrl = '';
let clearFcmTokensForTests: () => void;
let dispatchFcmPushToUser: (userId: number, payload: { title: string; body: string; url?: string; tag?: string; chat_id?: number }) => Promise<number>;
let getUserFcmTokens: (userId: number) => Array<{ token: string; platform: string }>;
let resetStore: () => void;

async function req(
  method: string,
  urlPath: string,
  opts: { token?: string; body?: unknown } = {}
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function registerUser(username: string): Promise<{ token: string; userId: number }> {
  const password = 'StrongPassword123!';
  const r = await req('POST', '/auth/register', { body: { username, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  if (r.json?.token) return { token: r.json.token, userId: r.json.user?.id || r.json.id };
  const login = await req('POST', '/auth/login', { body: { username, password } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  return { token: login.json.token || login.json.access_token, userId: login.json.user?.id || r.json.id };
}

describe('Stage 2 Android: Optional FCM Push, Biometrics, Offline Media Cache & Background Draft Sync', () => {
  const savedEnv: Record<string, string | undefined> = {};

  before(async () => {
    for (const k of ['KRUG_FCM_SERVER_KEY', 'KRUG_FCM_PROJECT_ID', 'KRUG_FCM_ACCESS_TOKEN', 'KRUG_FCM_ENDPOINT']) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.KRUG_SKIP_AUTO_LISTEN = '1';
    delete process.env.SQL_HOST;
    delete process.env.SQL_USER;
    delete process.env.SQL_PASSWORD;
    delete process.env.SQL_DB_NAME;
    delete process.env.KRUG_REDIS_URL;

    const serverMod = await import('../server.ts');
    ({ clearFcmTokensForTests, dispatchFcmPushToUser, getUserFcmTokens } = await import('../src/fcmPush.ts'));
    ({ resetStore } = await import('../src/store.ts'));

    resetStore();
    clearFcmTokensForTests();
    const app = serverMod.createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  after(async () => {
    clearFcmTokensForTests();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('validates, deduplicates, caps at 10, and removes FCM tokens without leaking server keys', async () => {
    const user = await registerUser('fcm_user_one');

    // Unconfigured by default
    const status0 = await req('GET', '/users/me/fcm/status', { token: user.token });
    assert.equal(status0.status, 200);
    assert.equal(status0.json.enabled, false);
    assert.equal(status0.json.tokens, 0);

    // Rejects short/invalid tokens
    const bad1 = await req('POST', '/users/me/fcm/register', { token: user.token, body: { token: 'short' } });
    assert.equal(bad1.status, 400);
    const bad2 = await req('POST', '/users/me/fcm/register', {
      token: user.token,
      body: { token: 'bad token with spaces !!! 1234567890' },
    });
    assert.equal(bad2.status, 400);

    // Register and deduplicate valid tokens
    const tok1 = 'fcm_android_token_000000000001';
    const r1 = await req('POST', '/users/me/fcm/register', { token: user.token, body: { token: tok1, platform: 'android' } });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.tokens, 1);
    const rDup = await req('POST', '/users/me/fcm/register', { token: user.token, body: { token: tok1, platform: 'android' } });
    assert.equal(rDup.status, 200);
    assert.equal(rDup.json.tokens, 1);

    // Cap at 10 tokens per user
    for (let i = 2; i <= 12; i += 1) {
      const tok = `fcm_android_token_${String(i).padStart(12, '0')}`;
      const r = await req('POST', '/users/me/fcm/register', { token: user.token, body: { token: tok } });
      assert.equal(r.status, 200);
    }
    assert.equal(getUserFcmTokens(user.userId).length, 10);
    assert.ok(!getUserFcmTokens(user.userId).some((e) => e.token === tok1));

    // Unconfigured dispatch is a safe no-op
    process.env.KRUG_FCM_SERVER_KEY = 'super-secret-fcm-key-value';
    const statusWithKey = await req('GET', '/users/me/fcm/status', { token: user.token });
    assert.equal(statusWithKey.status, 200);
    assert.equal(statusWithKey.json.enabled, true);
    assert.ok(!JSON.stringify(statusWithKey.json).includes('super-secret-fcm-key-value'));

    // Unregister single token, then all
    const targetTok = getUserFcmTokens(user.userId)[0].token;
    const delOne = await req('DELETE', '/users/me/fcm/unregister', { token: user.token, body: { token: targetTok } });
    assert.equal(delOne.status, 200);
    assert.equal(delOne.json.tokens, 9);

    const delAll = await req('DELETE', '/users/me/fcm/unregister', { token: user.token });
    assert.equal(delAll.status, 200);
    assert.equal(delAll.json.tokens, 0);

    delete process.env.KRUG_FCM_SERVER_KEY;
  });

  it('dispatches FCM pushes to configured endpoint and prunes stale 404/410 tokens', async () => {
    clearFcmTokensForTests();
    delete process.env.KRUG_FCM_SERVER_KEY;
    const user = await registerUser('fcm_dispatch_user');

    const okTok = 'fcm_live_device_token_1234567890';
    const goneTok = 'fcm_gone_device_token_1234567890';
    await req('POST', '/users/me/fcm/register', { token: user.token, body: { token: okTok } });
    await req('POST', '/users/me/fcm/register', { token: user.token, body: { token: goneTok } });

    // Without config returns 0
    assert.equal(await dispatchFcmPushToUser(user.userId, { title: 'Hi', body: 'World' }), 0);

    const received: Array<{ auth: string | undefined; body: any }> = [];
    const stub = http.createServer((reqIn, resIn) => {
      let raw = '';
      reqIn.on('data', (chunk) => { raw += chunk; });
      reqIn.on('end', () => {
        const parsed = raw ? JSON.parse(raw) : {};
        received.push({ auth: reqIn.headers.authorization, body: parsed });
        if (parsed.to === goneTok) {
          resIn.writeHead(410, { 'Content-Type': 'application/json' });
          resIn.end(JSON.stringify({ error: 'NotRegistered' }));
        } else {
          resIn.writeHead(200, { 'Content-Type': 'application/json' });
          resIn.end(JSON.stringify({ success: 1 }));
        }
      });
    });

    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()));
    const stubAddr = stub.address();
    assert.ok(stubAddr && typeof stubAddr === 'object');

    try {
      process.env.KRUG_FCM_SERVER_KEY = 'stub-test-server-key';
      process.env.KRUG_FCM_ENDPOINT = `http://127.0.0.1:${stubAddr.port}/fcm/send`;

      const sent = await dispatchFcmPushToUser(user.userId, {
        title: 'Новое сообщение',
        body: 'Проверка доставки',
        url: '/?chat=7',
        tag: 'chat-7',
        chat_id: 7,
      });

      assert.equal(sent, 1);
      assert.equal(received.length, 2);
      assert.equal(received[0].auth, 'key=stub-test-server-key');
      assert.equal(received[0].body.data.chat_id, '7');
      // 410 token must be pruned, 200 token preserved
      const remaining = getUserFcmTokens(user.userId).map((e) => e.token);
      assert.deepEqual(remaining, [okTok]);
    } finally {
      delete process.env.KRUG_FCM_SERVER_KEY;
      delete process.env.KRUG_FCM_ENDPOINT;
      await new Promise<void>((resolve) => stub.close(() => resolve()));
    }
  });

  it('includes Android biometric, FCM, WorkManager draft sync, and SW v25 offline media cache artifacts', () => {
    const root = process.cwd();
    const read = (...parts: string[]) => fs.readFileSync(path.join(root, ...parts), 'utf8');

    const biometricHelper = read('android/app/src/main/java/com/krug/chat/BiometricLockHelper.java');
    assert.match(biometricHelper, /BIOMETRIC_STRONG/);
    assert.match(biometricHelper, /biometric_lock_enabled/);

    const draftWorker = read('android/app/src/main/java/com/krug/chat/DraftSyncWorker.java');
    assert.match(draftWorker, /krug_pending_drafts/);
    assert.match(draftWorker, /\/chats\/.*\/draft|\/chats\//);
    assert.match(draftWorker, /NetworkType\.CONNECTED/);

    const fcmHelper = read('android/app/src/main/java/com/krug/chat/KrugFcmHelper.java');
    assert.match(fcmHelper, /krug_messages/);
    assert.match(fcmHelper, /EXTRA_TARGET_URL/);

    const manifest = read('android/app/src/main/AndroidManifest.xml');
    assert.match(manifest, /android\.permission\.USE_BIOMETRIC/);

    const gradle = read('android/app/build.gradle');
    assert.match(gradle, /androidx\.biometric:biometric:1\.1\.0/);
    assert.match(gradle, /androidx\.work:work-runtime:2\.9\.1/);
    assert.match(gradle, /if \(file\('google-services\.json'\)\.exists\(\)\)/);

    const proguard = read('android/app/proguard-rules.pro');
    assert.match(proguard, /com\.krug\.chat\.DraftSyncWorker/);

    const mainActivity = read('android/app/src/main/java/com/krug/chat/MainActivity.java');
    for (const method of [
      'isBiometricAvailable',
      'isBiometricLockEnabled',
      'setBiometricLockEnabled',
      'promptBiometricUnlock',
      'enqueueBackgroundDraft',
      'isFcmAvailable',
      'getFcmToken',
      'showNativeNotification',
      'updateWebViewCacheMode',
    ]) {
      assert.ok(mainActivity.includes(method), `MainActivity missing ${method}`);
    }

    const sw = read('frontend/sw.js');
    assert.match(sw, /const CACHE_NAME = 'krug-shell-v(2[5-9]|[3-9]\d)'/);
    assert.match(sw, /MEDIA_CACHE_NAME = 'krug-media-v1'/);
    assert.ok(sw.includes('/files/download/'));
    assert.ok(sw.includes('/files/thumb/'));
  });
});
