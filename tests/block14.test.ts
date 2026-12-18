import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import {
  EMOJI_LIST,
  countFolderUnread,
  extractUrlsFromText,
  filterChatsByFolder,
  normalizePinnedMessages,
} from '../frontend/format.js';
import { createApp } from '../server.ts';
import { cacheClear } from '../src/cache.ts';
import { clearMemoryObjects } from '../src/storage.ts';
import { resetStore } from '../src/store.ts';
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

function connectWs(wsUrl: string, token: string): Promise<{ ws: WebSocket; events: any[] }> {
  return new Promise((resolve, reject) => {
    const events: any[] = [];
    const ws = new WebSocket(`${wsUrl}/ws`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const timer = setTimeout(() => reject(new Error('WS connect timeout')), 4000);
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        events.push(msg);
        if (msg.event === 'connected') {
          clearTimeout(timer);
          resolve({ ws, events });
        }
      } catch {
        // ignore non-json
      }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function waitForEvent(events: any[], predicate: (ev: any) => boolean, timeoutMs = 2500): Promise<any> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for WS event. Seen: ${JSON.stringify(events)}`);
}

// 1x1 PNG valid binary
const VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

describe('Block 14: Folders, Channels, Shared Media, Multi-Pin, Selection, Avatars, Receipts & Voice Recording', () => {
  let server: http.Server;
  let baseUrl = '';
  let wsUrl = '';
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-block14-'));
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
    wsUrl = `ws://127.0.0.1:${addr.port}`;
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

  it('frontend helpers filter folders, count unread per folder, normalize multi-pin, extract URLs, and expose emojis', () => {
    assert.ok(Array.isArray(EMOJI_LIST) && EMOJI_LIST.length >= 20);
    assert.ok(EMOJI_LIST.includes('👍') && EMOJI_LIST.includes('🔥'));

    const chats = [
      { chat: { id: 1, kind: 'direct', is_archived: 0 }, is_saved: true, unread_count: 0 },
      { chat: { id: 2, kind: 'direct', is_archived: 0 }, is_saved: false, unread_count: 3 },
      { chat: { id: 3, kind: 'group', is_archived: 0 }, is_saved: false, unread_count: 5 },
      { chat: { id: 4, kind: 'channel', is_archived: 0 }, is_saved: false, unread_count: 2 },
      { chat: { id: 5, kind: 'topic', is_archived: 0 }, is_saved: false, unread_count: 0 },
      { chat: { id: 6, kind: 'group', is_archived: 1 }, is_saved: false, unread_count: 4 },
    ];

    assert.deepEqual(filterChatsByFolder(chats, 'all').map((c: any) => c.chat.id), [1, 2, 3, 4, 5]);
    assert.deepEqual(filterChatsByFolder(chats, 'direct').map((c: any) => c.chat.id), [1, 2]);
    assert.deepEqual(filterChatsByFolder(chats, 'group').map((c: any) => c.chat.id), [3, 5]);
    assert.deepEqual(filterChatsByFolder(chats, 'channel').map((c: any) => c.chat.id), [4]);
    assert.deepEqual(filterChatsByFolder(chats, 'unread').map((c: any) => c.chat.id), [2, 3, 4]);
    assert.deepEqual(filterChatsByFolder(chats, 'archived').map((c: any) => c.chat.id), [6]);

    assert.deepEqual(countFolderUnread(chats), {
      all: 3,
      direct: 1,
      group: 1,
      channel: 1,
      unread: 3,
    });

    const multi = normalizePinnedMessages({
      pinned_messages: [
        { id: 12, body: 'Второй закреп' },
        { id: 8, body: 'Первый закреп' },
      ],
    });
    assert.deepEqual(multi.map((m: any) => m.id), [12, 8]);

    const legacy = normalizePinnedMessages({
      pinned_message: { id: 5, body: 'Одиночный закреп' },
    });
    assert.deepEqual(legacy.map((m: any) => m.id), [5]);
    assert.deepEqual(normalizePinnedMessages(null), []);

    assert.deepEqual(
      extractUrlsFromText('См. https://krug.local/docs и http://example.org/test, не ftp://bad.local и javascript:alert(1)'),
      ['https://krug.local/docs', 'http://example.org/test']
    );

    const sw = fs.readFileSync(path.resolve('frontend/sw.js'), 'utf8');
    assert.match(sw, /krug-shell-v\d+/);
    assert.ok(sw.includes("'/message-window.js'"), 'Service Worker must precache the extracted message window module');
  });

  it('enforces broadcast channels, multi-pin, shared media, bulk-forward, avatars ACL, read receipts, and recording_voice live activity', async () => {
    const regA = await api(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'chan_owner', password: 'Password123!' },
    });
    assert.equal(regA.status, 200);
    const loginA = await api(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'chan_owner', password: 'Password123!' },
    });
    const tokenA = loginA.json.token as string;
    const userAId = regA.json.user.id as number;

    const regB = await api(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'chan_reader', password: 'Password123!' },
    });
    assert.equal(regB.status, 200);
    const loginB = await api(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'chan_reader', password: 'Password123!' },
    });
    const tokenB = loginB.json.token as string;
    const userBId = regB.json.user.id as number;

    const regC = await api(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'outsider_dan', password: 'Password123!' },
    });
    assert.equal(regC.status, 200);
    const loginC = await api(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'outsider_dan', password: 'Password123!' },
    });
    const tokenC = loginC.json.token as string;

    // Connect WebSockets for Alice & Bob
    const connA = await connectWs(wsUrl, tokenA);
    const connB = await connectWs(wsUrl, tokenB);

    try {
      // 1. Create broadcast channel & target group
      const chanRes = await api(baseUrl, '/chats/', {
        method: 'POST',
        token: tokenA,
        body: { kind: 'channel', title: 'Новости Круга', topic: 'Релизы', member_ids: [userBId] },
      });
      assert.equal(chanRes.status, 200);
      assert.equal(chanRes.json.kind, 'channel');
      const channelId = chanRes.json.id as number;

      const grpRes = await api(baseUrl, '/chats/', {
        method: 'POST',
        token: tokenA,
        body: { kind: 'group', title: 'Обсуждение', member_ids: [userBId] },
      });
      assert.equal(grpRes.status, 200);
      const groupId = grpRes.json.id as number;

      // Bob cannot publish, edit, pin, or create polls in channel
      const bobPostDenied = await api(baseUrl, `/chats/${channelId}/messages`, {
        method: 'POST',
        token: tokenB,
        body: { body: 'Попытка спама в канал' },
      });
      assert.equal(bobPostDenied.status, 403);

      const bobPollDenied = await api(baseUrl, `/chats/${channelId}/polls`, {
        method: 'POST',
        token: tokenB,
        body: { question: 'Опрос', options: ['Да', 'Нет'] },
      });
      assert.equal(bobPollDenied.status, 403);

      // Owner Alice publishes text, link, image, document, voice, and poll
      const msg1 = await api(baseUrl, `/chats/${channelId}/messages`, {
        method: 'POST',
        token: tokenA,
        body: { body: 'Первый анонс канала https://example.org/release' },
      });
      assert.equal(msg1.status, 200);

      // Upload image, txt doc, and voice into channel
      const imgFd = new FormData();
      imgFd.append('chat_id', String(channelId));
      imgFd.append('upload', new Blob([VALID_PNG], { type: 'image/png' }), 'poster.png');
      const imgUpload = await api(baseUrl, '/files/upload', { method: 'POST', token: tokenA, body: imgFd });
      assert.equal(imgUpload.status, 200);

      const msgImg = await api(baseUrl, `/chats/${channelId}/messages`, {
        method: 'POST',
        token: tokenA,
        body: { msg_type: 'media', file_id: imgUpload.json.id, body: 'Скриншот интерфейса' },
      });
      assert.equal(msgImg.status, 200);

      const docFd = new FormData();
      docFd.append('chat_id', String(channelId));
      docFd.append('upload', new Blob(['Release notes v1.4'], { type: 'text/plain' }), 'notes.txt');
      const docUpload = await api(baseUrl, '/files/upload', { method: 'POST', token: tokenA, body: docFd });
      assert.equal(docUpload.status, 200);

      const msgDoc = await api(baseUrl, `/chats/${channelId}/messages`, {
        method: 'POST',
        token: tokenA,
        body: { msg_type: 'file', file_id: docUpload.json.id, body: 'Список изменений' },
      });
      assert.equal(msgDoc.status, 200);

      const voiceFd = new FormData();
      voiceFd.append('chat_id', String(channelId));
      voiceFd.append(
        'upload',
        new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02])], { type: 'audio/webm' }),
        'announce.webm'
      );
      const voiceUpload = await api(baseUrl, '/files/upload', { method: 'POST', token: tokenA, body: voiceFd });
      assert.equal(voiceUpload.status, 200);

      const msgVoice = await api(baseUrl, `/chats/${channelId}/messages`, {
        method: 'POST',
        token: tokenA,
        body: { msg_type: 'voice', file_id: voiceUpload.json.id, voice_duration_sec: 12, body: '' },
      });
      assert.equal(msgVoice.status, 200);

      const chanPoll = await api(baseUrl, `/chats/${channelId}/polls`, {
        method: 'POST',
        token: tokenA,
        body: { question: 'Нравится канал?', options: ['Да', 'Очень'] },
      });
      assert.equal(chanPoll.status, 200);

      // Reader Bob CAN react, vote in poll, and forward from channel into a group
      const reactRes = await api(baseUrl, `/chats/${channelId}/messages/${msg1.json.id}/reactions`, {
        method: 'POST',
        token: tokenB,
        body: { emoji: '🔥' },
      });
      assert.equal(reactRes.status, 200);
      assert.equal(reactRes.json.reactions['🔥'], 1);

      const voteRes = await api(baseUrl, `/chats/${channelId}/polls/${chanPoll.json.poll.id}/vote`, {
        method: 'POST',
        token: tokenB,
        body: { option_id: 1 },
      });
      assert.equal(voteRes.status, 200);
      assert.equal(voteRes.json.poll.total_voters, 1);

      const bobForwardToChanDenied = await api(baseUrl, `/chats/${groupId}/messages/bulk-forward`, {
        method: 'POST',
        token: tokenB,
        body: { target_chat_id: channelId, message_ids: [msg1.json.id] },
      });
      // Either 403 from channel ACL check happens before finding source msgs
      assert.equal(bobForwardToChanDenied.status, 403);

      // 2. Multi-pin lifecycle (newest first, unpin individual, auto-cleanup on delete)
      const pin1 = await api(baseUrl, `/chats/${channelId}/pin`, {
        method: 'POST',
        token: tokenA,
        body: { message_id: msg1.json.id },
      });
      assert.equal(pin1.status, 200);
      assert.deepEqual(pin1.json.pinned_message_ids, [msg1.json.id]);

      const pin2 = await api(baseUrl, `/chats/${channelId}/pin`, {
        method: 'POST',
        token: tokenA,
        body: { message_id: msgImg.json.id },
      });
      assert.deepEqual(pin2.json.pinned_message_ids, [msgImg.json.id, msg1.json.id]);

      const pin3 = await api(baseUrl, `/chats/${channelId}/pin`, {
        method: 'POST',
        token: tokenA,
        body: { message_id: msgDoc.json.id },
      });
      assert.deepEqual(pin3.json.pinned_message_ids, [msgDoc.json.id, msgImg.json.id, msg1.json.id]);
      assert.equal(pin3.json.pinned_messages.length, 3);

      // Unpin middle message
      const unpinMid = await api(baseUrl, `/chats/${channelId}/pin`, {
        method: 'POST',
        token: tokenA,
        body: { message_id: msgImg.json.id, action: 'unpin' },
      });
      assert.equal(unpinMid.status, 200);
      assert.deepEqual(unpinMid.json.pinned_message_ids, [msgDoc.json.id, msg1.json.id]);

      // Delete msgDoc -> automatically disappears from pinned_message_ids
      const delPinnedMsg = await api(baseUrl, `/chats/${channelId}/messages/${msgDoc.json.id}`, {
        method: 'DELETE',
        token: tokenA,
      });
      assert.equal(delPinnedMsg.status, 200);

      const chatAfterPinDel = await api(baseUrl, `/chats/${channelId}`, { token: tokenA });
      assert.deepEqual(chatAfterPinDel.json.pinned_message_ids, [msg1.json.id]);

      // 3. Shared media endpoint tabs & counts (note: msgDoc was deleted so files count=0)
      const mediaAll = await api(baseUrl, `/chats/${channelId}/media?tab=all`, { token: tokenB });
      assert.equal(mediaAll.status, 200);
      assert.deepEqual(mediaAll.json.counts, { media: 1, files: 0, voice: 1, links: 1 });

      const mediaPhotos = await api(baseUrl, `/chats/${channelId}/media?tab=media`, { token: tokenB });
      assert.equal(mediaPhotos.json.items.length, 1);
      assert.equal(mediaPhotos.json.items[0].file.filename, 'poster.png');

      const mediaVoice = await api(baseUrl, `/chats/${channelId}/media?tab=voice`, { token: tokenB });
      assert.equal(mediaVoice.json.items.length, 1);
      assert.equal(mediaVoice.json.items[0].voice_duration_sec, 12);

      const mediaLinks = await api(baseUrl, `/chats/${channelId}/media?tab=links`, { token: tokenB });
      assert.equal(mediaLinks.json.items.length, 1);
      assert.equal(mediaLinks.json.items[0].url, 'https://example.org/release');

      const mediaDenied = await api(baseUrl, `/chats/${channelId}/media?tab=all`, { token: tokenC });
      assert.equal(mediaDenied.status, 403);

      // 4. Bulk forward in chronological order from channel -> group by Bob
      const bulkFwd = await api(baseUrl, `/chats/${channelId}/messages/bulk-forward`, {
        method: 'POST',
        token: tokenB,
        body: { target_chat_id: groupId, message_ids: [msgVoice.json.id, msg1.json.id] },
      });
      assert.equal(bulkFwd.status, 200);
      assert.equal(bulkFwd.json.count, 2);
      // Chronological order: msg1 comes before msgVoice
      assert.match(bulkFwd.json.forwarded[0].body, /Первый анонс канала/);
      assert.equal(bulkFwd.json.forwarded[1].msg_type, 'voice');
      assert.equal(bulkFwd.json.forwarded[1].voice_duration_sec, 12);

      // Cross-chat spoofing attempt rejected
      const crossChatMsg = await api(baseUrl, `/chats/${groupId}/messages`, {
        method: 'POST',
        token: tokenA,
        body: { body: 'Сообщение в группе' },
      });
      const spoofFwd = await api(baseUrl, `/chats/${channelId}/messages/bulk-forward`, {
        method: 'POST',
        token: tokenB,
        body: { target_chat_id: groupId, message_ids: [crossChatMsg.json.id] },
      });
      assert.equal(spoofFwd.status, 404);

      // 5. User & chat avatars: valid PNG, invalid magic bytes rejected, non-admin denied, /files ACL enforced
      const badAvatarFd = new FormData();
      badAvatarFd.append('avatar', new Blob(['not-an-image'], { type: 'image/png' }), 'fake.png');
      const badAvatarRes = await api(baseUrl, '/users/me/avatar', { method: 'POST', token: tokenA, body: badAvatarFd });
      assert.equal(badAvatarRes.status, 400);

      const userAvatarFd = new FormData();
      userAvatarFd.append('avatar', new Blob([VALID_PNG], { type: 'image/png' }), 'me.png');
      const userAvatarRes = await api(baseUrl, '/users/me/avatar', {
        method: 'POST',
        token: tokenA,
        body: userAvatarFd,
      });
      assert.equal(userAvatarRes.status, 200);
      assert.match(userAvatarRes.json.avatar_path, /^\/files\/\d+\?preview=1$/);

      const bobChatAvatarDenied = await api(baseUrl, `/chats/${channelId}/avatar`, {
        method: 'POST',
        token: tokenB,
        body: { filename: 'c.png', mime_type: 'image/png', content_base64: VALID_PNG.toString('base64') },
      });
      assert.equal(bobChatAvatarDenied.status, 403);

      const chatAvatarRes = await api(baseUrl, `/chats/${channelId}/avatar`, {
        method: 'POST',
        token: tokenA,
        body: { filename: 'chan.png', mime_type: 'image/png', content_base64: VALID_PNG.toString('base64') },
      });
      assert.equal(chatAvatarRes.status, 200);
      assert.match(chatAvatarRes.json.avatar_path, /^\/files\/\d+\?preview=1$/);

      // Member Bob can fetch chat avatar; outsider Carol gets 403
      const avatarFetchBob = await fetch(`${baseUrl}${chatAvatarRes.json.avatar_path}`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(avatarFetchBob.status, 200);

      const avatarFetchOutsider = await fetch(`${baseUrl}${chatAvatarRes.json.avatar_path}`, {
        headers: { Authorization: `Bearer ${tokenC}` },
      });
      assert.equal(avatarFetchOutsider.status, 403);

      const delChatAvatar = await api(baseUrl, `/chats/${channelId}/avatar`, { method: 'DELETE', token: tokenA });
      assert.equal(delChatAvatar.status, 200);
      assert.equal(delChatAvatar.json.avatar_path, null);

      const delUserAvatar = await api(baseUrl, '/users/me/avatar', { method: 'DELETE', token: tokenA });
      assert.equal(delUserAvatar.status, 200);
      assert.equal(delUserAvatar.json.avatar_path, null);

      // 6. Detailed read receipts & WS last_read_at
      const readRes = await api(baseUrl, `/chats/${channelId}/messages/read`, {
        method: 'POST',
        token: tokenB,
        body: { message_ids: [msg1.json.id, msgVoice.json.id] },
      });
      assert.equal(readRes.status, 200);

      const wsReadEv = await waitForEvent(
        connA.events,
        (ev) => ev.event === 'messages_read' && ev.chat_id === channelId && ev.reader_id === userBId
      );
      assert.ok(wsReadEv.last_read_at);

      const readersRes = await api(baseUrl, `/chats/${channelId}/messages/${msg1.json.id}/readers`, {
        token: tokenA,
      });
      assert.equal(readersRes.status, 200);
      assert.equal(readersRes.json.total_members, 2);
      assert.equal(readersRes.json.readers.length, 1);
      assert.equal(readersRes.json.readers[0].user_id, userBId);
      assert.equal(readersRes.json.readers[0].username, 'chan_reader');
      assert.ok(readersRes.json.readers[0].read_at);

      // 7. Live recording_voice indicator over POST /typing and WS
      const recHttp = await api(baseUrl, `/chats/${groupId}/typing`, {
        method: 'POST',
        token: tokenB,
        body: { activity: 'recording_voice' },
      });
      assert.equal(recHttp.status, 200);

      const wsRecEv = await waitForEvent(
        connA.events,
        (ev) =>
          ev.event === 'typing' &&
          ev.chat_id === groupId &&
          ev.user_id === userBId &&
          ev.activity === 'recording_voice'
      );
      assert.equal(wsRecEv.username, 'chan_reader');

      connB.ws.send(JSON.stringify({ event: 'typing', chat_id: groupId, activity: 'recording_voice' }));
      const wsRecDirect = await waitForEvent(
        connA.events,
        (ev) =>
          ev.event === 'typing' &&
          ev.chat_id === groupId &&
          ev.user_id === userBId &&
          ev.activity === 'recording_voice' &&
          ev !== wsRecEv
      );
      assert.equal(wsRecDirect.activity, 'recording_voice');
    } finally {
      connA.ws.close();
      connB.ws.close();
    }

    // OpenAPI contract check
    const openapi = fs.readFileSync(path.resolve('docs/openapi.yaml'), 'utf8');
    assert.match(openapi, /\/chats\/\{chat_id\}\/media:/);
    assert.match(openapi, /\/chats\/\{chat_id\}\/messages\/bulk-forward:/);
    assert.match(openapi, /\/chats\/\{chat_id\}\/messages\/\{message_id\}\/readers:/);
    assert.match(openapi, /\/users\/me\/avatar:/);
    assert.match(openapi, /\/chats\/\{chat_id\}\/avatar:/);
  });

  it('resolves peer-specific direct chat titles dynamically and ignores self-read for read_at', async () => {
    const regA = await api(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'dm_alice', password: 'Password123!' },
    });
    assert.equal(regA.status, 200);
    const loginA = await api(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'dm_alice', password: 'Password123!' },
    });
    const tokenA = loginA.json.token as string;
    const userAId = regA.json.user.id as number;

    const regB = await api(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'dm_bob', password: 'Password123!' },
    });
    assert.equal(regB.status, 200);
    const loginB = await api(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'dm_bob', password: 'Password123!' },
    });
    const tokenB = loginB.json.token as string;
    const userBId = regB.json.user.id as number;

    // Alice opens direct chat with Bob -> Alice sees Bob, Bob sees Alice
    const dmA = await api(baseUrl, '/chats/direct', {
      method: 'POST',
      token: tokenA,
      body: { user_id: userBId },
    });
    assert.equal(dmA.status, 200);
    assert.equal(dmA.json.title, 'dm_bob');
    const dmId = dmA.json.id as number;

    const dmDetailB = await api(baseUrl, `/chats/${dmId}`, { token: tokenB });
    assert.equal(dmDetailB.status, 200);
    assert.equal(dmDetailB.json.title, 'dm_alice');

    const dmListB = await api(baseUrl, '/chats/', { token: tokenB });
    const entryB = dmListB.json.items.find((x: any) => x.chat.id === dmId);
    assert.equal(entryB?.chat?.title, 'dm_alice');

    // Alice updates display_name -> Bob immediately sees the updated title (cache invalidated)
    const profRes = await api(baseUrl, '/users/me/profile', {
      method: 'PUT',
      token: tokenA,
      body: { display_name: 'Алиса Смирнова' },
    });
    assert.equal(profRes.status, 200);

    const dmListBAfter = await api(baseUrl, '/chats/', { token: tokenB });
    const entryBAfter = dmListBAfter.json.items.find((x: any) => x.chat.id === dmId);
    assert.equal(entryBAfter?.chat?.title, 'Алиса Смирнова');

    const searchByB = await api(baseUrl, '/search?q=' + encodeURIComponent('Алиса'), { token: tokenB });
    assert.ok(searchByB.json.chats.some((c: any) => c.id === dmId && c.title === 'Алиса Смирнова'));

    // Self-read MUST NOT mark own message's read_at; peer read marks it
    const dmMsg = await api(baseUrl, `/chats/${dmId}/messages`, {
      method: 'POST',
      token: tokenA,
      body: { body: 'Проверка статуса прочтения' },
    });
    assert.equal(dmMsg.status, 200);
    assert.equal(dmMsg.json.read_at, null);

    const selfRead = await api(baseUrl, `/chats/${dmId}/messages/read`, {
      method: 'POST',
      token: tokenA,
      body: { message_ids: [dmMsg.json.id] },
    });
    assert.equal(selfRead.status, 200);
    assert.equal(selfRead.json.marked, 0);

    const msgsAfterSelfRead = await api(baseUrl, `/chats/${dmId}/messages`, { token: tokenA });
    const targetMsg1 = msgsAfterSelfRead.json.find((m: any) => m.id === dmMsg.json.id);
    assert.equal(targetMsg1.read_at, null);

    const peerRead = await api(baseUrl, `/chats/${dmId}/messages/read`, {
      method: 'POST',
      token: tokenB,
      body: { message_ids: [dmMsg.json.id] },
    });
    assert.equal(peerRead.status, 200);
    assert.equal(peerRead.json.marked, 1);

    const msgsAfterPeerRead = await api(baseUrl, `/chats/${dmId}/messages`, { token: tokenA });
    const targetMsg2 = msgsAfterPeerRead.json.find((m: any) => m.id === dmMsg.json.id);
    assert.ok(targetMsg2.read_at);

    // Ensure Alice still sees Bob's username when calling /chats/direct with userAId vs userBId
    const dmB = await api(baseUrl, '/chats/direct', {
      method: 'POST',
      token: tokenB,
      body: { user_id: userAId },
    });
    assert.equal(dmB.json.id, dmId);
    assert.equal(dmB.json.title, 'Алиса Смирнова');
  });
});
