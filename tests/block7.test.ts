import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { after, before, describe, it } from 'node:test';
import {
  QUICK_REACTIONS,
  applyMarkdownFormat,
  filterChatsLocally,
  formatBytes,
  formatDayLabel,
  getAvatarInitials,
  getAvatarTone,
  getDraftStorageKey,
  getFilePreviewKind,
  getMessageDateKey,
  isSafeHttpUrl,
  readChatDraft,
  renderSafeMarkdownHtml,
  writeChatDraft,
} from '../frontend/format.js';
import { createApp } from '../server.ts';
import { cacheClear } from '../src/cache.ts';
import { resetStore } from '../src/store.ts';

async function apiJson(
  baseUrl: string,
  pathname: string,
  options: { method?: string; token?: string; body?: unknown } = {}
) {
  const headers: Record<string, string> = {};
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, body: json };
}

describe('Block 7: Frontend Modules, Safe Markdown, Drafts, Pin/Mute/Forward', () => {
  let server: http.Server;
  let baseUrl = '';

  before(async () => {
    resetStore();
    cacheClear();
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as net.AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('renders Markdown safely and neutralizes XSS tags and unsafe links', () => {
    const md = [
      'Привет **мир** и *курсив* с `inline_code`',
      '- пункт 1',
      '- пункт 2',
      'Ссылка https://krug.example/docs?a=1&b=2',
      '<img src=x onerror=alert(1)> [bad](javascript:alert(2))',
      '```ts',
      'const x = "<tag>";',
      '```',
    ].join('\n');

    const html = renderSafeMarkdownHtml(md);
    assert.ok(html.includes('<strong>мир</strong>'));
    assert.ok(html.includes('<em>курсив</em>'));
    assert.ok(html.includes('<code>inline_code</code>'));
    assert.ok(html.includes('<ul class="md-list"><li>пункт 1</li><li>пункт 2</li></ul>'));
    assert.ok(html.includes('href="https://krug.example/docs?a=1&amp;b=2"'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(!html.includes('<img '));
    assert.ok(!html.includes('href="javascript:'));
    assert.ok(html.includes('<pre class="md-pre"><code>const x = &quot;&lt;tag&gt;&quot;;</code></pre>'));

    assert.equal(isSafeHttpUrl('https://krug.chat'), true);
    assert.equal(isSafeHttpUrl('http://localhost:3000'), true);
    assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
    assert.equal(isSafeHttpUrl('data:text/html,<script>'), false);
  });

  it('detects file preview kinds, formats bytes, and manages per-chat drafts', () => {
    assert.equal(getFilePreviewKind('image/png', 'photo.png'), 'image');
    assert.equal(getFilePreviewKind('audio/mpeg', 'voice.mp3'), 'audio');
    assert.equal(getFilePreviewKind('video/mp4', 'clip.mp4'), 'video');
    assert.equal(getFilePreviewKind('application/pdf', 'spec.pdf'), 'pdf');
    assert.equal(getFilePreviewKind('text/plain', 'readme.txt'), 'text');
    assert.equal(getFilePreviewKind('application/zip', 'archive.zip'), 'binary');
    assert.equal(formatBytes(2048), '2 КБ');

    const mem = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
      setItem: (k: string, v: string) => {
        mem.set(k, v);
      },
      removeItem: (k: string) => {
        mem.delete(k);
      },
    };

    assert.equal(getDraftStorageKey(1, 42), 'krug_draft_1_42');
    writeChatDraft(fakeStorage, 1, 42, 'неотправленный текст');
    assert.equal(readChatDraft(fakeStorage, 1, 42), 'неотправленный текст');
    writeChatDraft(fakeStorage, 1, 42, '   ');
    assert.equal(readChatDraft(fakeStorage, 1, 42), '');
  });

  it('supports pinning/unpinning messages, per-chat mute, and forwarding with attachments', async () => {
    const regA = await apiJson(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'b7_alice', password: 'Password123!' },
    });
    assert.equal(regA.status, 200);
    const regB = await apiJson(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'b7_bob', password: 'Password123!' },
    });
    assert.equal(regB.status, 200);

    const loginA = await apiJson(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'b7_alice', password: 'Password123!' },
    });
    const loginB = await apiJson(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'b7_bob', password: 'Password123!' },
    });
    const tokenA = (loginA.body as { token: string }).token;
    const tokenB = (loginB.body as { token: string }).token;
    const bobId = (regB.body as { user: { id: number } }).user.id;

    // Create source chat with Alice & Bob, plus target chat with Alice & Bob
    const srcChatRes = await apiJson(baseUrl, '/chats/', {
      method: 'POST',
      token: tokenA,
      body: { kind: 'group', title: 'Источник', member_ids: [bobId] },
    });
    const srcChatId = (srcChatRes.body as { id: number }).id;

    const dstChatRes = await apiJson(baseUrl, '/chats/', {
      method: 'POST',
      token: tokenA,
      body: { kind: 'group', title: 'Приемник', member_ids: [bobId] },
    });
    const dstChatId = (dstChatRes.body as { id: number }).id;

    // Upload attachment in source chat
    const uploadRes = await apiJson(baseUrl, `/files/upload?chat_id=${srcChatId}`, {
      method: 'POST',
      token: tokenA,
      body: {
        filename: 'report.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('krug-block7-attachment').toString('base64'),
      },
    });
    assert.equal(uploadRes.status, 200);
    const fileId = (uploadRes.body as { id: number }).id;

    const msgRes = await apiJson(baseUrl, `/chats/${srcChatId}/messages`, {
      method: 'POST',
      token: tokenA,
      body: { body: 'Важный отчет', msg_type: 'file', file_id: fileId },
    });
    assert.equal(msgRes.status, 200);
    const msgId = (msgRes.body as { id: number }).id;

    // Bob (regular member) cannot pin in group chat; Alice (owner) can pin and unpin
    const pinDeny = await apiJson(baseUrl, `/chats/${srcChatId}/pin`, {
      method: 'POST',
      token: tokenB,
      body: { message_id: msgId },
    });
    assert.equal(pinDeny.status, 403);

    const pinOk = await apiJson(baseUrl, `/chats/${srcChatId}/pin`, {
      method: 'POST',
      token: tokenA,
      body: { message_id: msgId },
    });
    assert.equal(pinOk.status, 200);
    assert.equal((pinOk.body as { pinned_message_id: number }).pinned_message_id, msgId);

    const chatInfo = await apiJson(baseUrl, `/chats/${srcChatId}`, { token: tokenB });
    assert.equal((chatInfo.body as { pinned_message: { id: number } }).pinned_message.id, msgId);

    // Unpin
    const unpinOk = await apiJson(baseUrl, `/chats/${srcChatId}/pin`, {
      method: 'POST',
      token: tokenA,
      body: { message_id: null },
    });
    assert.equal((unpinOk.body as { pinned_message_id: number | null }).pinned_message_id, null);

    // Bob mutes srcChat and checks notifications aren't created for muted chat
    const notifBeforeRes = await apiJson(baseUrl, '/users/me/notifications?unread_only=0&limit=50', { token: tokenB });
    const countBefore = ((notifBeforeRes.body as { notifications: unknown[] }).notifications || []).length;

    const muteRes = await apiJson(baseUrl, `/chats/${srcChatId}/mute`, {
      method: 'POST',
      token: tokenB,
      body: { muted: true },
    });
    assert.equal(muteRes.status, 200);
    assert.equal((muteRes.body as { muted: number }).muted, 1);

    await apiJson(baseUrl, `/chats/${srcChatId}/messages`, {
      method: 'POST',
      token: tokenA,
      body: { body: 'Тихое сообщение' },
    });
    const notifAfterMuted = await apiJson(baseUrl, '/users/me/notifications?unread_only=0&limit=50', { token: tokenB });
    assert.equal(((notifAfterMuted.body as { notifications: unknown[] }).notifications || []).length, countBefore);

    // Forward message with attachment to dstChat
    const fwdRes = await apiJson(baseUrl, `/chats/${srcChatId}/messages/${msgId}/forward`, {
      method: 'POST',
      token: tokenA,
      body: { target_chat_id: dstChatId },
    });
    assert.equal(fwdRes.status, 200);
    const fwdBody = fwdRes.body as { chat_id: number; body: string; file: { id: number } | null };
    assert.equal(fwdBody.chat_id, dstChatId);
    assert.ok(fwdBody.body.includes('Переслано от b7_alice'));
    assert.equal(fwdBody.file?.id, fileId);

    // Bob downloads forwarded attachment via ?preview=1
    const dlRes = await fetch(`${baseUrl}/files/${fileId}?preview=1`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), 'krug-block7-attachment');
  });

  it('provides pure helpers for initials avatars, day dividers, markdown toolbar, and quick chat filter', () => {
    assert.ok(Array.isArray(QUICK_REACTIONS) && QUICK_REACTIONS.length >= 6);
    assert.equal(getAvatarInitials('Иван Петров'), 'ИП');
    assert.equal(getAvatarInitials('@krug_team'), 'KT');
    assert.equal(getAvatarInitials(''), 'К');
    const tone = getAvatarTone('general');
    assert.ok(tone >= 0 && tone < 6);
    assert.equal(getAvatarTone('general'), tone);

    const now = new Date('2026-12-13T12:00:00');
    assert.equal(getMessageDateKey(now.toISOString()), '2026-12-13');
    assert.equal(formatDayLabel(now.toISOString(), now), 'Сегодня');
    const yest = new Date('2026-12-12T10:30:00');
    assert.equal(formatDayLabel(yest.toISOString(), now), 'Вчера');
    const older = new Date('2025-05-09T09:00:00');
    assert.ok(formatDayLabel(older.toISOString(), now).includes('2025'));

    const boldSel = applyMarkdownFormat('Привет мир', 7, 10, 'bold');
    assert.equal(boldSel.value, 'Привет **мир**');
    const codeEmpty = applyMarkdownFormat('abc ', 4, 4, 'code');
    assert.equal(codeEmpty.value, 'abc `код`');
    const blockFmt = applyMarkdownFormat('x = 1', 0, 5, 'codeblock');
    assert.equal(blockFmt.value, '```\nx = 1\n```');
    const listFmt = applyMarkdownFormat('первый\nвторой', 0, 13, 'list');
    assert.equal(listFmt.value, '- первый\n- второй');

    const sampleChats = [
      { chat: { id: 1, title: 'Разработка', topic: 'API', kind: 'group' } },
      { chat: { id: 2, title: 'Дизайн', topic: 'UI/UX', kind: 'topic' } },
    ];
    assert.equal(filterChatsLocally(sampleChats, 'api').length, 1);
    assert.equal(filterChatsLocally(sampleChats, 'дизайн')[0].chat.id, 2);
    assert.equal(filterChatsLocally(sampleChats, '').length, 2);
  });

  it('serves modular frontend scripts and styles cleanly', async () => {
    for (const p of ['/format.js', '/ui.js', '/icons.js', '/modals.js', '/app.js']) {
      const res = await fetch(`${baseUrl}${p}`);
      assert.equal(res.status, 200, `Expected 200 for ${p}`);
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      assert.ok(ctype.includes('javascript'), `Expected JS mime for ${p}, got ${ctype}`);
    }
    const cssRes = await fetch(`${baseUrl}/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.ok((cssRes.headers.get('content-type') || '').toLowerCase().includes('text/css'));
  });
});
