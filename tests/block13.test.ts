import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  buildSearchSnippet,
  computeMessageGroupRoles,
  extractInviteTokenFromSearch,
  getCompactModePreference,
  isGroupedMessage,
  setCompactModePreference,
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

describe('Block 13: Saved Messages, Global Search, Invite Links, Grouping & Compact Mode', () => {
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-block13-'));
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

  it('supports Saved Messages idempotency, global search with strict membership isolation, and invite links lifecycle', async () => {
    const regA = await api(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'owner_alice', password: 'Password123!' },
    });
    assert.equal(regA.status, 200);
    const loginA = await api(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'owner_alice', password: 'Password123!' },
    });
    const tokenA = loginA.json.token as string;
    const userAId = regA.json.user.id as number;

    const regB = await api(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'member_bob', password: 'Password123!' },
    });
    assert.equal(regB.status, 200);
    const loginB = await api(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'member_bob', password: 'Password123!' },
    });
    const tokenB = loginB.json.token as string;
    const userBId = regB.json.user.id as number;

    const regC = await api(baseUrl, '/auth/register', {
      method: 'POST',
      body: { username: 'outsider_carol', password: 'Password123!' },
    });
    assert.equal(regC.status, 200);
    const loginC = await api(baseUrl, '/auth/login', {
      method: 'POST',
      body: { username: 'outsider_carol', password: 'Password123!' },
    });
    const tokenC = loginC.json.token as string;

    // 1. Saved Messages idempotency & messaging
    const saved1 = await api(baseUrl, '/chats/saved', { method: 'POST', token: tokenA, body: {} });
    assert.equal(saved1.status, 200);
    assert.equal(saved1.json.is_saved, true);
    assert.equal(saved1.json.title, 'Избранное');

    const saved2 = await api(baseUrl, '/chats/direct', {
      method: 'POST',
      token: tokenA,
      body: { user_id: userAId },
    });
    assert.equal(saved2.status, 200);
    assert.equal(saved2.json.id, saved1.json.id);

    const savedMsg = await api(baseUrl, `/chats/${saved1.json.id}/messages`, {
      method: 'POST',
      token: tokenA,
      body: { body: 'Личная заметка: купить молоко и пароль' },
    });
    assert.equal(savedMsg.status, 200);

    const listA = await api(baseUrl, '/chats/', { token: tokenA });
    const savedItem = listA.json.items.find((x: any) => x.chat.id === saved1.json.id);
    assert.equal(savedItem?.is_saved, true);

    // Saved chat rejects invite generation
    const savedInvErr = await api(baseUrl, `/chats/${saved1.json.id}/invite`, {
      method: 'POST',
      token: tokenA,
      body: {},
    });
    assert.equal(savedInvErr.status, 400);

    // 2. Group chat creation + secret message for search isolation test
    const grp = await api(baseUrl, '/chats/', {
      method: 'POST',
      token: tokenA,
      body: { kind: 'group', title: 'Секретный штаб', topic: 'Планирование релиза', member_ids: [userBId] },
    });
    assert.equal(grp.status, 200);
    const groupId = grp.json.id as number;

    const secretMsg = await api(baseUrl, `/chats/${groupId}/messages`, {
      method: 'POST',
      token: tokenA,
      body: { body: 'Секретный код запуска: квантовый-маяк-42' },
    });
    assert.equal(secretMsg.status, 200);

    // 3. Global search: Alice finds chat, message, and user Bob
    const searchMsg = await api(baseUrl, '/search?q=' + encodeURIComponent('квантовый'), { token: tokenA });
    assert.equal(searchMsg.status, 200);
    assert.equal(searchMsg.json.messages.length, 1);
    assert.equal(searchMsg.json.messages[0].id, secretMsg.json.id);
    assert.equal(searchMsg.json.messages[0].chat_title, 'Секретный штаб');

    const searchUser = await api(baseUrl, '/search?q=' + encodeURIComponent('member_bob'), { token: tokenA });
    assert.equal(searchUser.status, 200);
    assert.ok(searchUser.json.users.some((u: any) => u.username === 'member_bob'));

    // Carol (non-member) MUST NOT see Alice's Saved Messages or the secret group chat/messages
    const searchOutsider = await api(baseUrl, '/search?q=' + encodeURIComponent('квантовый'), { token: tokenC });
    assert.equal(searchOutsider.status, 200);
    assert.equal(searchOutsider.json.messages.length, 0);
    assert.equal(searchOutsider.json.chats.length, 0);

    const searchSavedLeak = await api(baseUrl, '/search?q=' + encodeURIComponent('молоко'), { token: tokenC });
    assert.equal(searchSavedLeak.status, 200);
    assert.equal(searchSavedLeak.json.messages.length, 0);

    // 4. Invite links: member cannot create, owner creates, non-admin cannot read token from GET /chats/:id
    const memberDenied = await api(baseUrl, `/chats/${groupId}/invite`, {
      method: 'POST',
      token: tokenB,
      body: {},
    });
    assert.equal(memberDenied.status, 403);

    const invCreated = await api(baseUrl, `/chats/${groupId}/invite`, {
      method: 'POST',
      token: tokenA,
      body: {},
    });
    assert.equal(invCreated.status, 200);
    const inviteToken1 = invCreated.json.invite_token as string;
    assert.match(inviteToken1, /^[A-Za-z0-9_-]{16,64}$/);

    // Owner sees invite_token in GET /chats/:id, regular member Bob does not, and list never leaks invite_token
    const ownerInfo = await api(baseUrl, `/chats/${groupId}`, { token: tokenA });
    assert.equal(ownerInfo.json.invite_token, inviteToken1);

    const bobInfo = await api(baseUrl, `/chats/${groupId}`, { token: tokenB });
    assert.equal(bobInfo.json.invite_token, undefined);

    const bobList = await api(baseUrl, '/chats/', { token: tokenB });
    const bobGrpItem = bobList.json.items.find((x: any) => x.chat.id === groupId);
    assert.equal(bobGrpItem.chat.invite_token, undefined);

    // Carol previews invite & joins idempotently
    const invPreview = await api(baseUrl, `/invites/${inviteToken1}`, { token: tokenC });
    assert.equal(invPreview.status, 200);
    assert.equal(invPreview.json.chat.id, groupId);
    assert.equal(invPreview.json.already_member, false);
    assert.equal(invPreview.json.member_count, 2);

    const joinRes1 = await api(baseUrl, `/invites/${inviteToken1}/join`, {
      method: 'POST',
      token: tokenC,
      body: {},
    });
    assert.equal(joinRes1.status, 200);
    assert.equal(joinRes1.json.joined, true);
    assert.equal(joinRes1.json.chat.id, groupId);

    const joinRes2 = await api(baseUrl, `/invites/${inviteToken1}/join`, {
      method: 'POST',
      token: tokenC,
      body: {},
    });
    assert.equal(joinRes2.status, 200);
    assert.equal(joinRes2.json.already_member, true);

    // Now Carol can search inside the joined group
    const searchAfterJoin = await api(baseUrl, '/search?q=' + encodeURIComponent('квантовый'), { token: tokenC });
    assert.equal(searchAfterJoin.json.messages.length, 1);

    // Rotate invalidates previous token, Delete revokes active token
    const invRotated = await api(baseUrl, `/chats/${groupId}/invite`, {
      method: 'POST',
      token: tokenA,
      body: { rotate: true },
    });
    assert.equal(invRotated.status, 200);
    const inviteToken2 = invRotated.json.invite_token as string;
    assert.notEqual(inviteToken2, inviteToken1);

    const oldLookup = await api(baseUrl, `/invites/${inviteToken1}`, { token: tokenC });
    assert.equal(oldLookup.status, 404);

    const newLookup = await api(baseUrl, `/invites/${inviteToken2}`, { token: tokenC });
    assert.equal(newLookup.status, 200);

    const revRes = await api(baseUrl, `/chats/${groupId}/invite`, { method: 'DELETE', token: tokenA });
    assert.equal(revRes.status, 200);
    assert.equal(revRes.json.revoked, true);

    const revokedLookup = await api(baseUrl, `/invites/${inviteToken2}`, { token: tokenC });
    assert.equal(revokedLookup.status, 404);

    // OpenAPI contract check
    const openapi = fs.readFileSync(path.resolve('docs/openapi.yaml'), 'utf8');
    assert.match(openapi, /\/chats\/saved:/);
    assert.match(openapi, /\/search:/);
    assert.match(openapi, /\/invites\/\{token\}:/);
    assert.match(openapi, /\/chats\/\{chat_id\}\/invite:/);
  });

  it('computes message group roles, invite token extraction, search snippets, and compact preference cleanly', () => {
    const msgs = [
      { id: 1, sender_id: 10, created_at: '2026-06-01T10:00:00.000Z' },
      { id: 2, sender_id: 10, created_at: '2026-06-01T10:01:30.000Z' },
      { id: 3, sender_id: 10, created_at: '2026-06-01T10:02:30.000Z' },
      { id: 4, sender_id: 20, created_at: '2026-06-01T10:03:00.000Z' },
      { id: 5, sender_id: 20, created_at: '2026-06-01T10:03:40.000Z' },
      { id: 6, sender_id: 20, created_at: '2026-06-01T10:10:00.000Z' },
    ];
    assert.deepEqual(computeMessageGroupRoles(msgs, null), ['start', 'mid', 'end', 'start', 'end', 'single']);
    // Unread divider right before id=3 splits the first sender's group
    assert.deepEqual(computeMessageGroupRoles(msgs, 3), ['start', 'end', 'single', 'start', 'end', 'single']);
    assert.equal(isGroupedMessage(msgs[0], { ...msgs[1], msg_type: 'system' }), false);
    assert.equal(isGroupedMessage(msgs[0], { ...msgs[1], is_deleted: 1 }), false);

    assert.equal(extractInviteTokenFromSearch('?invite=abcDEF123456_xyz'), 'abcDEF123456_xyz');
    assert.equal(extractInviteTokenFromSearch('?invite=short'), null);
    assert.equal(extractInviteTokenFromSearch('?invite=bad$chars!12345'), null);

    const snippet = buildSearchSnippet(
      'Очень длинное сообщение с большим вступлением, в середине которого спрятан секретный код запуска ракеты завтра утром',
      'секретный',
      45
    );
    assert.ok(snippet.includes('секретный'));
    assert.ok(snippet.length <= 47);

    const mem = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => mem.set(k, v),
    };
    assert.equal(getCompactModePreference(fakeStorage), false);
    setCompactModePreference(fakeStorage, true);
    assert.equal(getCompactModePreference(fakeStorage), true);
    setCompactModePreference(fakeStorage, false);
    assert.equal(getCompactModePreference(fakeStorage), false);
  });
});
