import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { hashPassword } from '../src/auth.ts';
import { cacheClear } from '../src/cache.ts';
import {
  buildUserUpsertConflictSet,
  persistUserAsync,
  setDbBackendForTests,
  syncAuditLog,
  type DbBackend,
  type DbMessagesQueryOptions,
  type DbTxContext,
  type SeqTableName,
  type UserSyncExtra,
} from '../src/db/repository.ts';
import {
  db,
  nowIso,
  resetStore,
  type ChatMemberRecord,
  type ChatRecord,
  type FileRecord,
  type GroupMemberRecord,
  type MessageEditRecord,
  type MessageRecord,
  type NotificationRecord,
  type PollRecord,
  type PollVoteRecord,
  type SessionRecord,
  type UserGroupRecord,
  type UserRecord,
  type WebhookRecord,
} from '../src/store.ts';

interface FakePgState {
  seq: Record<SeqTableName, number>;
  users: Map<number, UserRecord>;
  sessions: Map<number, SessionRecord>;
  chats: Map<number, ChatRecord>;
  chatMembers: Map<string, ChatMemberRecord>;
  messages: Map<number, MessageRecord>;
  messageEdits: MessageEditRecord[];
  reactions: Array<{ message_id: number; user_id: number; emoji: string }>;
  polls: Map<number, PollRecord>;
  pollVotes: PollVoteRecord[];
  files: Map<number, { record: Omit<FileRecord, 'data' | 'iv' | 'auth_tag'> & { storageKey: string | null } }>;
  notifications: Map<number, NotificationRecord>;
  userGroups: Map<number, UserGroupRecord>;
  groupMembers: GroupMemberRecord[];
  webhooks: Map<number, WebhookRecord>;
}

function cloneState(state: FakePgState): FakePgState {
  return {
    seq: { ...state.seq },
    users: new Map(Array.from(state.users.entries(), ([k, v]) => [k, { ...v }])),
    sessions: new Map(Array.from(state.sessions.entries(), ([k, v]) => [k, { ...v }])),
    chats: new Map(
      Array.from(state.chats.entries(), ([k, v]) => [
        k,
        { ...v, pinned_message_ids: v.pinned_message_ids ? [...v.pinned_message_ids] : undefined },
      ])
    ),
    chatMembers: new Map(Array.from(state.chatMembers.entries(), ([k, v]) => [k, { ...v }])),
    messages: new Map(
      Array.from(state.messages.entries(), ([k, v]) => [
        k,
        { ...v, link_preview: v.link_preview ? { ...v.link_preview } : null },
      ])
    ),
    messageEdits: state.messageEdits.map((e) => ({ ...e })),
    reactions: state.reactions.map((r) => ({ ...r })),
    polls: new Map(
      Array.from(state.polls.entries(), ([k, v]) => [
        k,
        { ...v, options: v.options.map((o) => ({ ...o })) },
      ])
    ),
    pollVotes: state.pollVotes.map((v) => ({ ...v })),
    files: new Map(Array.from(state.files.entries(), ([k, v]) => [k, { record: { ...v.record } }])),
    notifications: new Map(Array.from(state.notifications.entries(), ([k, v]) => [k, { ...v }])),
    userGroups: new Map(Array.from(state.userGroups.entries(), ([k, v]) => [k, { ...v }])),
    groupMembers: state.groupMembers.map((gm) => ({ ...gm })),
    webhooks: new Map(Array.from(state.webhooks.entries(), ([k, v]) => [k, { ...v }])),
  };
}

function createTransactionalFakePgBackend(opts?: { failOnOp?: string | null }) {
  let failOnOp = opts?.failOnOp || null;
  let state: FakePgState = {
    seq: {
      users: 0,
      sessions: 0,
      chats: 0,
      chat_members: 0,
      messages: 0,
      message_edits: 0,
      files: 0,
      polls: 0,
      notifications: 0,
      user_groups: 0,
      webhooks: 0,
      webhook_deliveries: 0,
      audit_log: 0,
    },
    users: new Map(),
    sessions: new Map(),
    chats: new Map(),
    chatMembers: new Map(),
    messages: new Map(),
    messageEdits: [],
    reactions: [],
    polls: new Map(),
    pollVotes: [],
    files: new Map(),
    notifications: new Map(),
    userGroups: new Map(),
    groupMembers: [],
    webhooks: new Map(),
  };

  function maybeFail(op: string): void {
    if (failOnOp === op) {
      throw new Error(`Simulated PostgreSQL error on ${op}`);
    }
  }

  function makeCtx(s: FakePgState): DbTxContext {
    return {
      async nextId(table: SeqTableName): Promise<number> {
        maybeFail(`nextId:${table}`);
        s.seq[table] = (s.seq[table] || 0) + 1;
        return s.seq[table];
      },
      async findUserByUsername(username: string): Promise<UserRecord | null> {
        for (const u of s.users.values()) {
          if (u.username === username) return { ...u };
        }
        return null;
      },
      async findUserById(userId: number): Promise<UserRecord | null> {
        const u = s.users.get(userId);
        return u ? { ...u } : null;
      },
      async upsertUser(user: UserRecord, extra?: UserSyncExtra): Promise<void> {
        maybeFail('upsertUser');
        const conflictUpdate = buildUserUpsertConflictSet(user, extra);
        const existing = s.users.get(user.id);
        if (!existing) {
          s.users.set(user.id, { ...user });
        } else {
          // Simulate Drizzle onConflictDoUpdate(target: users.id, set: buildUserUpsertConflictSet(...))
          s.users.set(user.id, {
            ...existing,
            username: conflictUpdate.username,
            password_hash: conflictUpdate.passwordHash,
            salt: conflictUpdate.salt,
            role: conflictUpdate.role,
            display_name: conflictUpdate.displayName,
            avatar_path: conflictUpdate.avatarPath,
            bio: conflictUpdate.bio,
            email: conflictUpdate.email,
            phone: conflictUpdate.phone,
            privacy_show_email: conflictUpdate.privacyShowEmail,
            privacy_show_phone: conflictUpdate.privacyShowPhone,
            privacy_online_visible: conflictUpdate.privacyOnlineVisible,
            theme: conflictUpdate.theme,
            notify_enabled: conflictUpdate.notifyEnabled,
            notify_push: conflictUpdate.notifyPush,
            notify_email: conflictUpdate.notifyEmail,
            two_factor_secret: conflictUpdate.twoFactorSecret,
            two_factor_enabled: conflictUpdate.twoFactorEnabled,
            last_login_at: conflictUpdate.lastLoginAt ? conflictUpdate.lastLoginAt.toISOString() : null,
            is_active: conflictUpdate.isActive,
          });
        }
      },
      async insertSession(session: SessionRecord): Promise<void> {
        maybeFail('insertSession');
        s.sessions.set(session.id, { ...session });
      },
      async deleteSessionByHash(tokenHashStr: string): Promise<void> {
        maybeFail('deleteSessionByHash');
        for (const [id, sess] of s.sessions.entries()) {
          if (sess.token_hash === tokenHashStr) s.sessions.delete(id);
        }
      },
      async deleteSessionsByUserId(userId: number): Promise<void> {
        maybeFail('deleteSessionsByUserId');
        for (const [id, sess] of s.sessions.entries()) {
          if (sess.user_id === userId) s.sessions.delete(id);
        }
      },
      async findChatById(chatId: number): Promise<ChatRecord | null> {
        const c = s.chats.get(chatId);
        return c ? { ...c, pinned_message_ids: c.pinned_message_ids ? [...c.pinned_message_ids] : undefined } : null;
      },
      async listChatMembers(chatId: number): Promise<ChatMemberRecord[]> {
        const out: ChatMemberRecord[] = [];
        for (const m of s.chatMembers.values()) {
          if (m.chat_id === chatId) out.push({ ...m });
        }
        return out;
      },
      async listUserChatIds(userId: number): Promise<number[]> {
        const out: number[] = [];
        for (const m of s.chatMembers.values()) {
          if (m.user_id === userId && !out.includes(m.chat_id)) out.push(m.chat_id);
        }
        return out;
      },
      async findFirstActiveWelcomeChat(): Promise<ChatRecord | null> {
        const list = Array.from(s.chats.values())
          .filter((c) => c.is_archived === 0)
          .sort((a, b) => a.id - b.id);
        return list.find((c) => c.title === 'Общий круг') || list.find((c) => !c.is_private) || list[0] || null;
      },
      async upsertChat(chat: ChatRecord): Promise<void> {
        maybeFail('upsertChat');
        s.chats.set(chat.id, {
          ...chat,
          pinned_message_ids: chat.pinned_message_ids ? [...chat.pinned_message_ids] : undefined,
        });
      },
      async deleteChat(chatId: number): Promise<void> {
        maybeFail('deleteChat');
        s.chats.delete(chatId);
      },
      async upsertChatMember(member: ChatMemberRecord): Promise<void> {
        maybeFail('upsertChatMember');
        s.chatMembers.set(`${member.chat_id}:${member.user_id}`, { ...member });
      },
      async deleteChatMember(chatId: number, userId: number): Promise<void> {
        maybeFail('deleteChatMember');
        s.chatMembers.delete(`${chatId}:${userId}`);
      },
      async findMessageById(messageId: number): Promise<MessageRecord | null> {
        const m = s.messages.get(messageId);
        return m ? { ...m } : null;
      },
      async queryChatMessages(q: DbMessagesQueryOptions): Promise<MessageRecord[]> {
        const rows = Array.from(s.messages.values())
          .filter((m) => m.chat_id === q.chatId && m.is_deleted === 0)
          .filter((m) => (q.beforeId ? m.id < q.beforeId : true))
          .filter((m) => (q.afterId ? m.id > q.afterId : true))
          .filter((m) => (q.senderId ? m.sender_id === q.senderId : true))
          .sort((a, b) => (q.order === 'asc' ? a.id - b.id : b.id - a.id));
        const off = q.offset || 0;
        return rows.slice(off, off + q.limit).map((m) => ({ ...m }));
      },
      async upsertMessage(msg: MessageRecord): Promise<void> {
        maybeFail('upsertMessage');
        s.messages.set(msg.id, { ...msg });
      },
      async insertMessageEdit(edit: MessageEditRecord): Promise<void> {
        maybeFail('insertMessageEdit');
        s.messageEdits.push({ ...edit });
      },
      async syncReaction(messageId: number, userId: number, emoji: string, added: boolean): Promise<void> {
        maybeFail('syncReaction');
        if (added) {
          if (!s.reactions.some((r) => r.message_id === messageId && r.user_id === userId && r.emoji === emoji)) {
            s.reactions.push({ message_id: messageId, user_id: userId, emoji });
          }
        } else {
          s.reactions = s.reactions.filter(
            (r) => !(r.message_id === messageId && r.user_id === userId && r.emoji === emoji)
          );
        }
      },
      async upsertPoll(poll: PollRecord): Promise<void> {
        maybeFail('upsertPoll');
        s.polls.set(poll.id, { ...poll, options: poll.options.map((o) => ({ ...o })) });
      },
      async replacePollVotes(pollId: number, userId: number, votes: PollVoteRecord[]): Promise<void> {
        maybeFail('replacePollVotes');
        s.pollVotes = s.pollVotes.filter((v) => !(v.poll_id === pollId && v.user_id === userId));
        for (const v of votes) s.pollVotes.push({ ...v });
      },
      async upsertFile(file: FileRecord, storageKey: string | null): Promise<void> {
        maybeFail('upsertFile');
        const { data: _d, iv: _iv, auth_tag: _at, ...rest } = file;
        s.files.set(file.id, { record: { ...rest, storageKey } });
      },
      async deleteFile(fileId: number): Promise<void> {
        maybeFail('deleteFile');
        s.files.delete(fileId);
      },
      async insertNotifications(notifs: NotificationRecord[]): Promise<void> {
        maybeFail('insertNotifications');
        for (const n of notifs) s.notifications.set(n.id, { ...n });
      },
      async upsertNotification(notif: NotificationRecord): Promise<void> {
        maybeFail('upsertNotification');
        s.notifications.set(notif.id, { ...notif });
      },
      async upsertUserGroup(group: UserGroupRecord): Promise<void> {
        maybeFail('upsertUserGroup');
        s.userGroups.set(group.id, { ...group });
      },
      async insertGroupMember(member: GroupMemberRecord): Promise<void> {
        maybeFail('insertGroupMember');
        s.groupMembers.push({ ...member });
      },
      async deleteGroupMember(groupId: number, userId: number): Promise<void> {
        maybeFail('deleteGroupMember');
        s.groupMembers = s.groupMembers.filter((m) => !(m.group_id === groupId && m.user_id === userId));
      },
      async upsertWebhook(w: WebhookRecord): Promise<void> {
        maybeFail('upsertWebhook');
        s.webhooks.set(w.id, { ...w });
      },
      async deleteWebhook(id: number): Promise<void> {
        maybeFail('deleteWebhook');
        s.webhooks.delete(id);
      },
    };
  }

  const backend: DbBackend = {
    async transaction<T>(fn: (tx: DbTxContext) => Promise<T>): Promise<T> {
      const snapshot = cloneState(state);
      // Sequences in PostgreSQL do not roll back on transaction abort
      const seqBackup = snapshot.seq;
      try {
        const res = await fn(makeCtx(state));
        return res;
      } catch (err) {
        const latestSeq = state.seq;
        state = { ...snapshot, seq: { ...seqBackup, ...latestSeq } };
        throw err;
      }
    },
    async read<T>(fn: (ctx: DbTxContext) => Promise<T>): Promise<T> {
      return fn(makeCtx(state));
    },
  };

  return {
    backend,
    getState: () => state,
    setFailOnOp: (op: string | null) => {
      failOnOp = op;
    },
  };
}

async function reqJson(
  baseUrl: string,
  urlPath: string,
  opts: {
    method?: string;
    token?: string;
    cookie?: string;
    body?: unknown;
  } = {}
) {
  const headers: Record<string, string> = {};
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
  if (opts.cookie) headers['Cookie'] = opts.cookie;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data, headers: res.headers };
}

async function registerAndLogin(baseUrl: string, username: string, password: string) {
  const reg = await reqJson(baseUrl, '/auth/register', {
    method: 'POST',
    body: { username, password },
  });
  assert.equal(reg.status, 200);
  const login = await reqJson(baseUrl, '/auth/login', {
    method: 'POST',
    body: { username, password },
  });
  assert.equal(login.status, 200);
  const userId = Number((reg.data.user as { id: number }).id);
  const token = String(login.data.token);
  assert.ok(token && token !== 'undefined');
  return { userId, token };
}

describe('P0-4: PostgreSQL Transactional Consistency, Sequences, DEF-05 & SEC-06', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeEach(() => {
    resetStore();
    cacheClear();
    setDbBackendForTests(null);
  });

  after(async () => {
    setDbBackendForTests(null);
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function ensureServer(): Promise<string> {
    if (baseUrl) return baseUrl;
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    return baseUrl;
  }

  it('DEF-05: buildUserUpsertConflictSet updates passwordHash/salt and propagates password change across instances', async () => {
    const url = await ensureServer();
    const fakePg = createTransactionalFakePgBackend();
    setDbBackendForTests(fakePg.backend);

    // Verify conflict update map directly includes passwordHash and salt
    const probeUser: UserRecord = {
      id: 42,
      username: 'probe',
      password_hash: 'new_hash_abc',
      salt: 'new_salt_xyz',
      role: 'member',
      display_name: 'Probe',
      avatar_path: null,
      bio: null,
      email: null,
      phone: null,
      privacy_show_email: 0,
      privacy_show_phone: 0,
      privacy_online_visible: 1,
      theme: 'light',
      notify_enabled: 1,
      notify_push: 1,
      notify_email: 0,
      two_factor_secret: null,
      two_factor_enabled: 0,
      created_at: nowIso(),
      last_login_at: null,
      is_active: 1,
    };
    const conflictSet = buildUserUpsertConflictSet(probeUser);
    assert.equal(conflictSet.passwordHash, 'new_hash_abc');
    assert.equal(conflictSet.salt, 'new_salt_xyz');

    // Instance A registers alice
    const reg = await reqJson(url, '/auth/register', {
      method: 'POST',
      body: { username: 'alice_def05', password: 'OldPassword#123' },
    });
    assert.equal(reg.status, 200);
    const aliceMem = db.users.get(Number((reg.data.user as { id: number }).id))!;
    assert.ok(aliceMem);

    // Simulate password change/migration on Instance A persisted via persistUserAsync (onConflictDoUpdate)
    const salt = crypto.randomBytes(32).toString('hex');
    const hash = hashPassword('NewStrongPass#456', salt);
    const updatedAlice: UserRecord = { ...aliceMem, password_hash: hash, salt };
    await persistUserAsync(updatedAlice);

    // Switch to cold Instance B (cleared RAM + cache, same shared PG backend)
    resetStore();
    cacheClear();

    const oldLogin = await reqJson(url, '/auth/login', {
      method: 'POST',
      body: { username: 'alice_def05', password: 'OldPassword#123' },
    });
    assert.equal(oldLogin.status, 401);

    const newLogin = await reqJson(url, '/auth/login', {
      method: 'POST',
      body: { username: 'alice_def05', password: 'NewStrongPass#456' },
    });
    assert.equal(newLogin.status, 200);
    assert.equal((newLogin.data.user as { username: string }).username, 'alice_def05');
  });

  it('ARCH-01: fails closed with 503 and leaves zero partial memDb/PG state on transaction errors', async () => {
    const url = await ensureServer();
    const fakePg = createTransactionalFakePgBackend();
    setDbBackendForTests(fakePg.backend);

    // 1. Register rollback when welcome chat/message write fails inside registerUserWithWelcomeChatAsync
    fakePg.setFailOnOp('upsertMessage');
    const failedReg = await reqJson(url, '/auth/register', {
      method: 'POST',
      body: { username: 'rollback_user', password: 'StrongPassword#1' },
    });
    assert.equal(failedReg.status, 503);
    assert.equal(db.users.size, 0);
    assert.equal(db.chats.size, 0);
    assert.equal(db.messages.size, 0);
    assert.equal(fakePg.getState().users.size, 0);
    assert.equal(fakePg.getState().chats.size, 0);

    // Recover DB and register valid admin + member
    fakePg.setFailOnOp(null);
    const { userId: adminId, token: adminToken } = await registerAndLogin(url, 'tx_admin', 'StrongPassword#1');
    const adminUser = db.users.get(adminId)!;
    adminUser.role = 'admin';
    await persistUserAsync(adminUser);

    const { userId: memberId, token: memberToken } = await registerAndLogin(url, 'tx_member', 'StrongPassword#1');

    // 2. Chat creation failure rolls back without dirtying memDb.chats
    const chatsBefore = db.chats.size;
    fakePg.setFailOnOp('upsertChatMember');
    const failedChat = await reqJson(url, '/chats', {
      method: 'POST',
      token: adminToken,
      body: { kind: 'group', title: 'ShouldRollback' },
    });
    assert.equal(failedChat.status, 503);
    assert.equal(db.chats.size, chatsBefore);
    assert.equal(fakePg.getState().chats.size, chatsBefore);

    // 3. Message + notification failure rolls back cleanly
    const targetChatId = Array.from(db.chats.keys())[0];
    const msgsBefore = db.messages.size;
    fakePg.setFailOnOp('insertNotifications');
    const failedMsg = await reqJson(url, `/chats/${targetChatId}/messages`, {
      method: 'POST',
      token: adminToken,
      body: { body: 'Ping @tx_member should fail' },
    });
    assert.equal(failedMsg.status, 503);
    assert.equal(db.messages.size, msgsBefore);
    assert.equal(fakePg.getState().messages.size, msgsBefore);

    // 4. Block user TX failure (when deleting sessions inside blockUserTx) leaves user active & session valid
    fakePg.setFailOnOp('deleteSessionsByUserId');
    const failedBlock = await reqJson(url, `/admin/users/${memberId}/block`, {
      method: 'POST',
      token: adminToken,
      body: { block: 1 },
    });
    assert.equal(failedBlock.status, 503);
    assert.equal(db.users.get(memberId)?.is_active, 1);
    assert.equal(fakePg.getState().users.get(memberId)?.is_active, 1);

    // Member can still access /auth/me because block rolled back
    fakePg.setFailOnOp(null);
    const meStillValid = await reqJson(url, '/auth/me', { token: memberToken });
    assert.equal(meStillValid.status, 200);

    // 5. File upload DB failure returns 503 and does not commit file record into memDb
    const filesBefore = db.files.size;
    fakePg.setFailOnOp('upsertFile');
    const failedUpload = await reqJson(url, '/files/upload', {
      method: 'POST',
      token: adminToken,
      body: {
        filename: 'note.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('hello rollback', 'utf-8').toString('base64'),
      },
    });
    assert.equal(failedUpload.status, 503);
    assert.equal(db.files.size, filesBefore);
  });

  it('ARCH-01: two simulated Node instances sharing PostgreSQL avoid ID collisions and see messages & blocks', async () => {
    const url = await ensureServer();
    const fakePg = createTransactionalFakePgBackend();
    setDbBackendForTests(fakePg.backend);

    // Instance A: register user #1 and promote to admin in shared DB
    const { userId: userAId } = await registerAndLogin(url, 'inst_a_user', 'StrongPassword#1');
    assert.equal(userAId, 1);

    const userAMem = db.users.get(userAId)!;
    userAMem.role = 'admin';
    await persistUserAsync(userAMem);

    // Clear RAM to simulate Instance B booting fresh against the same PostgreSQL backend
    resetStore();
    cacheClear();

    // Instance B: register user #2 -> sequence allocates ID 2 without colliding with user A (ID 1)
    const { userId: userBId, token: tokenB } = await registerAndLogin(url, 'inst_b_user', 'StrongPassword#1');
    assert.equal(userBId, 2);

    // Instance B creates a chat with user #1 and sends a message
    const chatB = await reqJson(url, '/chats', {
      method: 'POST',
      token: tokenB,
      body: { kind: 'group', title: 'Cross-Replica Sync', member_ids: [userAId] },
    });
    assert.equal(chatB.status, 200);
    const sharedChatId = Number(chatB.data.id);
    assert.equal(sharedChatId, 2);

    const msgB = await reqJson(url, `/chats/${sharedChatId}/messages`, {
      method: 'POST',
      token: tokenB,
      body: { body: 'Сообщение с инстанса B' },
    });
    assert.equal(msgB.status, 200);
    const msgBId = Number(msgB.data.id);
    assert.ok(msgBId > 1);

    // Switch back to cold Instance A (clear local RAM/cache, login on Instance A)
    resetStore();
    cacheClear();

    const loginA = await reqJson(url, '/auth/login', {
      method: 'POST',
      body: { username: 'inst_a_user', password: 'StrongPassword#1' },
    });
    assert.equal(loginA.status, 200);
    const freshTokenA = String(loginA.data.token);

    // Instance A lists chats hydrated from PG and reads Instance B's message
    const chatsSeenByA = await reqJson(url, '/chats', { token: freshTokenA });
    assert.equal(chatsSeenByA.status, 200);
    const items = chatsSeenByA.data.items as Array<{ chat: { id: number; title: string } }>;
    assert.ok(items.some((entry) => entry.chat.id === sharedChatId));

    const msgsSeenByA = await reqJson(url, `/chats/${sharedChatId}/messages`, { token: freshTokenA });
    assert.equal(msgsSeenByA.status, 200);
    const msgs = Array.isArray(msgsSeenByA.data) ? (msgsSeenByA.data as Array<{ id: number; body: string; sender_username: string }>) : [];
    assert.ok(msgs.some((m) => m.id === msgBId && m.body === 'Сообщение с инстанса B' && m.sender_username === 'inst_b_user'));

    // Instance A blocks user B -> persisted in PG TX (is_active=0 + sessions deleted)
    const blockRes = await reqJson(url, `/admin/users/${userBId}/block`, {
      method: 'POST',
      token: freshTokenA,
      body: { block: 1 },
    });
    assert.equal(blockRes.status, 200);

    // Switch back to cold Instance B: tokenB (even if cached or checked via login) is rejected
    resetStore();
    cacheClear();

    const blockedLoginB = await reqJson(url, '/auth/login', {
      method: 'POST',
      body: { username: 'inst_b_user', password: 'StrongPassword#1' },
    });
    assert.equal(blockedLoginB.status, 403);

    const blockedMeB = await reqJson(url, '/auth/me', { token: tokenB });
    assert.equal(blockedMeB.status, 401);

    // Sanity check: non-critical audit log sync stays non-blocking write-behind (< 10ms)
    const t0 = performance.now();
    syncAuditLog({
      id: 999,
      user_id: userAId,
      action: 'audit_latency_probe',
      details: 'ok',
      ip_address: '127.0.0.1',
      created_at: nowIso(),
    });
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 20, `Expected non-blocking audit log sync, took ${elapsedMs}ms`);
  });

  it('SEC-06 & sw.js: removes weak default passwords from Compose/.env.example and keeps complete SHELL_ASSETS', () => {
    const root = path.resolve(import.meta.dirname, '..');
    const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf-8');
    assert.ok(!compose.includes('krug_dev_password'), 'docker-compose.yml must not ship weak default passwords');
    assert.ok(compose.includes('${POSTGRES_PASSWORD:?'));
    assert.ok(compose.includes('${KRUG_ADMIN_PASSWORD:?'));
    assert.ok(compose.includes('${KRUG_FILE_ENCRYPTION_KEY:?'));
    assert.ok(compose.includes('KRUG_REQUIRE_ENCRYPTION_KEY: ${KRUG_REQUIRE_ENCRYPTION_KEY:-1}'));

    const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf-8');
    assert.ok(!envExample.includes('krug_dev_password'), '.env.example must not ship weak default passwords');
    assert.ok(envExample.includes('KRUG_REQUIRE_ENCRYPTION_KEY=1'));

    const sw = fs.readFileSync(path.join(root, 'frontend/sw.js'), 'utf-8');
    for (const requiredAsset of ['/chat-list.js', '/message-window.js', '/offline.js', '/pwa.js']) {
      assert.ok(sw.includes(requiredAsset), `frontend/sw.js SHELL_ASSETS missing ${requiredAsset}`);
    }
  });
});
