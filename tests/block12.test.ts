import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  extractFirstUrl,
  formatLastSeen,
  formatVoiceDuration,
  sortChatsByPinAndRecent,
} from '../frontend/format.js';
import { createApp } from '../server.ts';
import { cacheClear } from '../src/cache.ts';
import {
  extractFirstHttpUrl,
  fetchLinkPreview,
  parseHtmlPreviewMetadata,
  setCachedLinkPreview,
  validatePublicPreviewUrl,
} from '../src/linkPreview.ts';
import { clearMemoryObjects } from '../src/storage.ts';
import { db, nowIso, resetStore } from '../src/store.ts';
import { attachWebSocket } from '../src/ws.ts';

async function api(
  baseUrl: string,
  route: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
) {
  const headers: Record<string, string> = { ...(options.headers || {}) };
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

describe('Block 12: Repo Cleanup, APK Workflow Fix & Mini-Telegram Features', () => {
  let server: http.Server;
  let baseUrl = '';
  let tmpDir = '';

  const savedEnv: Record<string, string | undefined> = {
    KRUG_BACKUP_DIR: process.env.KRUG_BACKUP_DIR,
    KRUG_STORAGE_DIR: process.env.KRUG_STORAGE_DIR,
    KRUG_STORAGE_DRIVER: process.env.KRUG_STORAGE_DRIVER,
    KRUG_DISABLE_LINK_PREVIEW: process.env.KRUG_DISABLE_LINK_PREVIEW,
  };

  before(async () => {
    resetStore();
    cacheClear();
    clearMemoryObjects();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-block12-'));
    process.env.KRUG_BACKUP_DIR = path.join(tmpDir, 'backups');
    process.env.KRUG_STORAGE_DIR = path.join(tmpDir, 'objects');
    process.env.KRUG_STORAGE_DRIVER = 'memory';
    process.env.KRUG_DISABLE_LINK_PREVIEW = '1';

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
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('removes redundant technical files and fixes release-apk.yml SDK setup & lint flags', () => {
    for (const removed of [
      '.clinerules',
      '.devcontainer',
      'docs/for_cline/README.md',
      'docs/api_documentation.md',
      'docs/examples.md',
      'docs/faq_and_troubleshooting.md',
      'docs/project_documentation.md',
      'docs/testing_and_performance.md',
      'tasks/README.md',
      'tasks/task_01_api_endpoints.md',
      'walkthrough.md',
      'favicon.ico',
      'public/favicon.ico',
    ]) {
      assert.equal(fs.existsSync(path.resolve(removed)), false, `${removed} should be removed`);
    }
    for (const kept of [
      'frontend/favicon.ico',
      'tasks/REPORT.md',
      'docs/for_users/README.md',
      'docs/for_admins/README.md',
      'docs/INSTALL.md',
      'docs/ARCHITECTURE_AND_RECOMMENDATIONS.md',
      'docs/openapi.yaml',
    ]) {
      assert.equal(fs.existsSync(path.resolve(kept)), true, `${kept} should exist`);
    }

    const gitignore = fs.readFileSync(path.resolve('.gitignore'), 'utf8');
    assert.match(gitignore, /^bun\.lock$/m);
    assert.match(gitignore, /^android\/local\.properties$/m);

    const workflow = fs.readFileSync(path.resolve('.github/workflows/release-apk.yml'), 'utf8');
    assert.match(workflow, /ANDROID_HOME/);
    assert.match(workflow, /sdkmanager/);
    assert.match(workflow, /platforms;android-35/);
    assert.match(workflow, /build-tools;35\.0\.0/);
    assert.match(workflow, /\$\{\{\s*env\.RELEASE_TAG\s*\}\}/);
    assert.doesNotMatch(workflow, /android-actions\/setup-android/);

    const gradle = fs.readFileSync(path.resolve('android/app/build.gradle'), 'utf8');
    assert.match(gradle, /buildToolsVersion\s+"35\.0\.0"/);
    assert.match(gradle, /checkReleaseBuilds\s+false/);
    assert.match(gradle, /abortOnError\s+false/);

    const sw = fs.readFileSync(path.resolve('frontend/sw.js'), 'utf8');
    assert.match(sw, /krug-shell-v\d+/);
    assert.match(sw, /\/voice\.js/);

    const openapi = fs.readFileSync(path.resolve('docs/openapi.yaml'), 'utf8');
    assert.match(openapi, /\/chats\/direct:/);
    assert.match(openapi, /\/chats\/\{chat_id\}\/pin-chat:/);
    assert.match(openapi, /\/users\/\{user_id\}:/);
  });

  it('blocks SSRF targets, sanitizes HTML metadata, and caches safe link previews', async () => {
    assert.equal(extractFirstHttpUrl('Привет https://example.org/post?a=1.'), 'https://example.org/post?a=1');
    assert.equal(extractFirstHttpUrl('ftp://example.org/file'), null);

    for (const bad of [
      'http://127.0.0.1:3000/health',
      'http://localhost/admin',
      'http://169.254.169.254/latest/meta-data',
      'http://10.0.0.5/secret',
      'http://[::1]:8080/',
      'https://user:pass@example.com/',
      'javascript:alert(1)',
    ]) {
      assert.throws(() => validatePublicPreviewUrl(bad), /./, `Expected SSRF block for ${bad}`);
    }

    const parsed = parseHtmlPreviewMetadata(
      `<html><head>
        <meta property="og:title" content="<b>Заголовок &amp; тест</b>" />
        <meta property="og:description" content="Описание <script>alert(1)</script> страницы" />
        <meta property="og:site_name" content="ExampleNews" />
        <meta property="og:image" content="/cover.png" />
      </head></html>`,
      'https://news.example.org/article'
    );
    assert.ok(parsed);
    assert.equal(parsed.title, 'Заголовок & тест');
    assert.equal(parsed.description, 'Описание alert(1) страницы');
    assert.equal(parsed.image, 'https://news.example.org/cover.png');

    const unsafeImg = parseHtmlPreviewMetadata(
      `<html><head><title>Safe</title><meta property="og:image" content="http://127.0.0.1/x.png" /></head></html>`,
      'https://news.example.org/article2'
    );
    assert.equal(unsafeImg?.image, null);

    // Private DNS resolution blocked
    const dnsBlocked = await fetchLinkPreview('https://rebind.example.org/', {
      lookupImpl: async () => ['10.20.30.40'],
      fetchImpl: async () => {
        throw new Error('should not fetch private IP');
      },
    });
    assert.equal(dnsBlocked, null);

    // Redirect blocked (redirect: 'error')
    const redirectBlocked = await fetchLinkPreview('https://redir.example.org/', {
      lookupImpl: async () => ['93.184.216.34'],
      fetchImpl: async (_url, init) => {
        assert.equal(init?.redirect, 'error');
        throw new TypeError('redirect blocked');
      },
    });
    assert.equal(redirectBlocked, null);

    // Valid HTML cached
    let fetchCalls = 0;
    const okPreview1 = await fetchLinkPreview('https://docs.example.org/guide', {
      lookupImpl: async () => ['93.184.216.34'],
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(
          '<html><head><meta property="og:title" content="Krug Guide" /><meta name="description" content="Self-hosted messenger" /></head></html>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
        );
      },
    });
    const okPreview2 = await fetchLinkPreview('https://docs.example.org/guide', {
      lookupImpl: async () => ['93.184.216.34'],
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response('', { status: 500 });
      },
    });
    assert.equal(fetchCalls, 1);
    assert.equal(okPreview1?.title, 'Krug Guide');
    assert.equal(okPreview2?.title, 'Krug Guide');
  });

  it('supports per-user pinned chats, direct chats, profile privacy/last seen, cached link previews, and voice messages', async () => {
    const regA = await api(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'alice_tg', password: 'Password123!', email: 'alice@example.com' },
    });
    assert.equal(regA.status, 200);
    const loginA = await api(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'alice_tg', password: 'Password123!' },
    });
    assert.equal(loginA.status, 200);
    const tokenA = loginA.json.token as string;
    const userAId = regA.json.user.id as number;

    const regB = await api(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'bob_tg', password: 'Password123!', email: 'bob@example.com' },
    });
    assert.equal(regB.status, 200);
    const loginB = await api(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'bob_tg', password: 'Password123!' },
    });
    assert.equal(loginB.status, 200);
    const tokenB = loginB.json.token as string;
    const userBId = regB.json.user.id as number;

    // Update Alice's profile & verify privacy flags for email/online visibility
    const updA = await api(baseUrl, '/users/me/profile', {
      method: 'PUT',
      token: tokenA,
      body: { display_name: 'Алиса Смирнова', bio: 'Разработчик Круга', phone: '+79990001122' },
    });
    assert.equal(updA.status, 200);
    assert.equal(updA.json.display_name, 'Алиса Смирнова');

    // Bob can see Alice's last_seen_at by default, but not email/phone until enabled
    const lastSeenTime = new Date(Date.now() - 5 * 60_000).toISOString();
    db.presence.set(userAId, {
      user_id: userAId,
      is_online: 0,
      last_seen_at: lastSeenTime,
      active_connections: 0,
    });
    const profHiddenContacts = await api(baseUrl, `/users/${userAId}`, { token: tokenB });
    assert.equal(profHiddenContacts.status, 200);
    assert.equal(profHiddenContacts.json.display_name, 'Алиса Смирнова');
    assert.equal(profHiddenContacts.json.is_online, false);
    assert.equal(profHiddenContacts.json.last_seen_at, lastSeenTime);
    assert.equal(profHiddenContacts.json.email, undefined);
    assert.equal(profHiddenContacts.json.phone, undefined);

    // Alice enables show_email and hides online visibility
    const privRes = await api(baseUrl, '/users/me/privacy', {
      method: 'PUT',
      token: tokenA,
      body: { online_visible: false, show_email: true, show_phone: false },
    });
    assert.equal(privRes.status, 200);

    const profMasked = await api(baseUrl, `/users/${userAId}`, { token: tokenB });
    assert.equal(profMasked.json.is_online, null);
    assert.equal(profMasked.json.last_seen_at, null);
    assert.equal(profMasked.json.presence_hidden, true);
    assert.equal(profMasked.json.email, 'alice@example.com');
    assert.equal(profMasked.json.phone, undefined);

    const presEndpoint = await api(baseUrl, `/users/${userAId}/presence`, { token: tokenB });
    assert.equal(presEndpoint.json.hidden, true);
    assert.equal(presEndpoint.json.last_seen_at, null);

    // Direct 1-on-1 chat creation and reuse
    const direct1 = await api(baseUrl, '/chats/direct', {
      method: 'POST',
      token: tokenA,
      body: { user_id: userBId },
    });
    assert.equal(direct1.status, 200);
    assert.equal(direct1.json.kind, 'direct');
    const directChatId = direct1.json.id as number;

    const direct2 = await api(baseUrl, '/chats/direct', {
      method: 'POST',
      token: tokenB,
      body: { user_id: userAId },
    });
    assert.equal(direct2.status, 200);
    assert.equal(direct2.json.id, directChatId);

    // Create group chat and verify per-user chat pinning sorts pinned chat first
    const groupRes = await api(baseUrl, '/chats/', {
      method: 'POST',
      token: tokenA,
      body: { title: 'Команда', chat_type: 'group', member_ids: [userBId] },
    });
    assert.equal(groupRes.status, 200);
    const groupChatId = groupRes.json.id as number;

    // Send a newer message in group chat so without pinning it would be first
    await api(baseUrl, `/chats/${groupChatId}/messages`, {
      method: 'POST',
      token: tokenA,
      body: { body: 'Новое групповое сообщение' },
    });

    const pinResA = await api(baseUrl, `/chats/${directChatId}/pin-chat`, {
      method: 'POST',
      token: tokenA,
      body: { pinned: true },
    });
    assert.equal(pinResA.status, 200);
    assert.equal(pinResA.json.is_pinned, 1);

    const listA = await api(baseUrl, '/chats/', { token: tokenA });
    assert.equal(listA.json.items[0].chat.id, directChatId);
    assert.equal(listA.json.items[0].is_pinned, 1);
    assert.equal(listA.json.items[1].chat.id, groupChatId);
    assert.equal(listA.json.items[1].is_pinned, 0);

    // Bob's list stays unpinned
    const listB = await api(baseUrl, '/chats/', { token: tokenB });
    const directForB = listB.json.items.find((c: any) => c.chat.id === directChatId);
    assert.equal(directForB.is_pinned, 0);

    // Cached link preview attaches synchronously during createChatMessage
    setCachedLinkPreview('https://cached.example.org/hello', {
      url: 'https://cached.example.org/hello',
      title: 'Cached Preview Title',
      description: 'Cached Description',
      image: null,
      site_name: 'cached.example.org',
      fetched_at: nowIso(),
    });
    const linkMsg = await api(baseUrl, `/chats/${directChatId}/messages`, {
      method: 'POST',
      token: tokenA,
      body: { body: 'Посмотри https://cached.example.org/hello' },
    });
    assert.equal(linkMsg.status, 200);
    assert.equal(linkMsg.json.link_preview?.title, 'Cached Preview Title');

    // Voice message upload & forwarding preserve voice_duration_sec and default body
    const fd = new FormData();
    fd.append('chat_id', String(directChatId));
    fd.append('upload', new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02])], { type: 'audio/webm' }), 'voice.webm');
    const uploadRes = await api(baseUrl, '/files/upload', { method: 'POST', token: tokenA, body: fd });
    assert.equal(uploadRes.status, 200);
    const voiceFileId = uploadRes.json.id as number;

    const voiceMsg = await api(baseUrl, `/chats/${directChatId}/messages`, {
      method: 'POST',
      token: tokenA,
      body: { msg_type: 'voice', file_id: voiceFileId, voice_duration_sec: 17, body: '' },
    });
    assert.equal(voiceMsg.status, 200);
    assert.equal(voiceMsg.json.msg_type, 'voice');
    assert.equal(voiceMsg.json.voice_duration_sec, 17);
    assert.equal(voiceMsg.json.body, '🎤 Голосовое сообщение');

    const fwdVoice = await api(baseUrl, `/chats/${directChatId}/messages/${voiceMsg.json.id}/forward`, {
      method: 'POST',
      token: tokenA,
      body: { target_chat_id: groupChatId },
    });
    assert.equal(fwdVoice.status, 200);
    assert.equal(fwdVoice.json.msg_type, 'voice');
    assert.equal(fwdVoice.json.voice_duration_sec, 17);
  });

  it('frontend helpers format duration, last seen, pinned sorting, and URLs accurately', () => {
    assert.equal(formatVoiceDuration(0), '0:00');
    assert.equal(formatVoiceDuration(65), '1:05');

    assert.equal(formatLastSeen(true, null), 'в сети');
    assert.equal(formatLastSeen(false, null, new Date(), true), 'статус скрыт');
    assert.equal(formatLastSeen(false, new Date(Date.now() - 20_000).toISOString()), 'был(а) в сети только что');
    assert.match(
      formatLastSeen(false, new Date(Date.now() - 12 * 60_000).toISOString()),
      /^был\(а\) в сети 12 мин назад$/
    );

    assert.equal(extractFirstUrl('Ссылка https://krug-studio.ai.studio/app!'), 'https://krug-studio.ai.studio/app');

    const sorted = sortChatsByPinAndRecent([
      { chat: { id: 1, updated_at: '2026-01-03T00:00:00Z' }, is_pinned: false, pinned_at: null },
      { chat: { id: 2, updated_at: '2026-01-01T00:00:00Z' }, is_pinned: true, pinned_at: '2026-01-02T00:00:00Z' },
      { chat: { id: 3, updated_at: '2026-01-01T00:00:00Z' }, is_pinned: true, pinned_at: '2026-01-05T00:00:00Z' },
    ]);
    assert.deepEqual(
      sorted.map((x: any) => x.chat.id),
      [3, 2, 1]
    );
  });
});
