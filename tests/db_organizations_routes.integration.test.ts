import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import http from 'node:http';
import { WebSocket } from 'ws';

let server: http.Server;
let baseUrl = '';
let wsUrl = '';
const realtimeSockets: WebSocket[] = [];
let pool: (typeof import('../src/db/index.ts'))['pool'];
let resetOrganizationsForTests: () => void;
let organizationIdToCleanup = 0;
let workspaceIdToCleanup = 0;
let foreignWorkspaceIdToCleanup = 0;
let chatIdToCleanup = 0;
const fileIdsToCleanup: number[] = [];
const enabled = process.env.KRUG_RUN_POSTGRES_INTEGRATION_TESTS === '1' && Boolean(
  process.env.SQL_HOST && process.env.SQL_USER && process.env.SQL_PASSWORD && process.env.SQL_DB_NAME
);

async function request(
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {}
): Promise<{ status: number; json: any; cacheControl: string | null }> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body });
  const raw = await response.text();
  let json: any = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    json = { raw };
  }
  return { status: response.status, json, cacheControl: response.headers.get('cache-control') };
}

async function registerUser(username: string): Promise<{ token: string; userId: number }> {
  const password = 'StrongPassword123!';
  const registered = await request('POST', '/auth/register', { body: { username, password } });
  assert.equal(registered.status, 200, JSON.stringify(registered.json));
  if (registered.json?.token) {
    return { token: registered.json.token, userId: registered.json.user?.id || registered.json.id };
  }
  const login = await request('POST', '/auth/login', { body: { username, password } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  return {
    token: login.json.token || login.json.access_token,
    userId: login.json.user?.id || registered.json.id,
  };
}

async function connectRealtime(token: string) {
  const ticket = await request('POST', '/auth/realtime-ticket', { token });
  assert.equal(ticket.status, 200, JSON.stringify(ticket.json));
  const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket.json.ticket)}`);
  realtimeSockets.push(ws);
  const events: Array<Record<string, unknown>> = [];
  await new Promise<void>((resolve, reject) => {
    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
      events.push(parsed);
      if (parsed.event === 'connected') resolve();
    });
    ws.on('error', reject);
  });
  const waitFor = (predicate: (event: Record<string, unknown>) => boolean, afterIndex = 0, timeoutMs = 3000) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const existing = events.slice(afterIndex).find(predicate);
      if (existing) {
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error('Timed out waiting for realtime event')), timeoutMs);
      const onMessage = (raw: Buffer) => {
        const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (predicate(parsed)) {
          clearTimeout(timer);
          ws.off('message', onMessage);
          resolve(parsed);
        }
      };
      ws.on('message', onMessage);
    });
  return { ws, events, waitFor };
}

describe('PostgreSQL-backed organization HTTP routes', { skip: !enabled }, () => {
  before(async () => {
    process.env.KRUG_ENABLE_DB_TESTS = '1';
    process.env.KRUG_SKIP_AUTO_LISTEN = '1';

    const serverModule = await import('../server.ts');
    ({ pool } = await import('../src/db/index.ts'));
    ({ resetOrganizationsForTests } = await import('../src/organizations.ts'));

    const app = serverModule.createApp();
    server = http.createServer(app);
    const { attachWebSocket } = await import('../src/ws.ts');
    attachWebSocket(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (address && typeof address === 'object') {
          baseUrl = `http://127.0.0.1:${address.port}`;
          wsUrl = `ws://127.0.0.1:${address.port}/ws`;
        }
        resolve();
      });
    });
  });

  after(async () => {
    resetOrganizationsForTests();
    for (const socket of realtimeSockets) {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (organizationIdToCleanup) await pool.query('DELETE FROM public.organizations WHERE id = $1', [organizationIdToCleanup]);
    if (workspaceIdToCleanup) await pool.query('DELETE FROM public.workspaces WHERE id = $1', [workspaceIdToCleanup]);
    if (foreignWorkspaceIdToCleanup) await pool.query('DELETE FROM public.workspaces WHERE id = $1', [foreignWorkspaceIdToCleanup]);
    if (fileIdsToCleanup.length) await pool.query('DELETE FROM public.files WHERE id = ANY($1::int[])', [fileIdsToCleanup]);
    if (chatIdToCleanup) await pool.query('DELETE FROM public.chats WHERE id = $1', [chatIdToCleanup]);
    await pool.end();
    delete process.env.KRUG_ENABLE_DB_TESTS;
    delete process.env.KRUG_SKIP_AUTO_LISTEN;
  });

  it('uses durable tenant-scoped routes for organization CRUD, members, workspaces, quota, retention, and audit', async () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 16);
    const owner = await registerUser(`krgo_${suffix.slice(0, 12)}`);
    const member = await registerUser(`krgm_${suffix.slice(0, 12)}`);
    const outsider = await registerUser(`krgx_${suffix.slice(0, 12)}`);

    const created = await request('POST', '/orgs', {
      token: owner.token,
      body: {
        name: 'Persistent Route Organization',
        slug: `route-${suffix}`,
        storage_quota_mb: 50,
        retention_days: 30,
      },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const organizationId = created.json.organization.id;
    organizationIdToCleanup = organizationId;
    assert.equal(created.json.organization.my_role, 'owner');

    assert.equal((await request('GET', '/orgs', { token: owner.token })).status, 200);
    assert.equal((await request('GET', `/orgs/${organizationId}`, { token: outsider.token })).status, 403);
    assert.equal((await request('GET', `/orgs/${organizationId}/quota`, { token: outsider.token })).status, 403);
    assert.equal((await request('GET', `/orgs/${organizationId}/audit`, { token: outsider.token })).status, 403);

    const added = await request('POST', `/orgs/${organizationId}/members`, {
      token: owner.token,
      body: { user_id: member.userId },
    });
    assert.equal(added.status, 200, JSON.stringify(added.json));
    assert.equal(added.json.organization.members.some((item: any) => item.user_id === member.userId), true);
    assert.equal((await request('GET', `/orgs/${organizationId}`, { token: member.token })).status, 200);
    assert.equal((await request('GET', `/orgs/${organizationId}/audit`, { token: member.token })).status, 403);
    assert.equal((await request('PUT', `/orgs/${organizationId}`, {
      token: member.token, body: { storage_quota_mb: 100 },
    })).status, 403);

    const deniedTransfer = await request('POST', `/orgs/${organizationId}/transfer-ownership`, {
      token: outsider.token, body: { user_id: member.userId },
    });
    assert.equal(deniedTransfer.status, 403, JSON.stringify(deniedTransfer.json));

    const nonMemberTarget = await request('POST', `/orgs/${organizationId}/transfer-ownership`, {
      token: owner.token, body: { user_id: outsider.userId },
    });
    assert.equal(nonMemberTarget.status, 404, JSON.stringify(nonMemberTarget.json));

    const updated = await request('PUT', `/orgs/${organizationId}`, {
      token: owner.token,
      body: { name: 'Persistent Route Organization Updated' },
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal(updated.json.organization.name, 'Persistent Route Organization Updated');
    assert.equal(updated.json.organization.retention_days, 30);

    const workspace = await request('POST', '/workspaces', {
      token: owner.token,
      body: { name: 'Organization Route Workspace', color: '#2563eb' },
    });
    assert.equal(workspace.status, 200, JSON.stringify(workspace.json));
    const workspaceId = workspace.json.workspace.id;
    workspaceIdToCleanup = workspaceId;

    const {
      linkWorkspaceToOrganizationInPostgres,
      OrganizationRepositoryActionError,
    } = await import('../src/db/organizationRepository.ts');
    await assert.rejects(
      linkWorkspaceToOrganizationInPostgres({
        organizationId, workspaceId, actorUserId: outsider.userId,
        isSystemAdmin: true, now: new Date().toISOString(),
      }),
      (error: unknown) => error instanceof OrganizationRepositoryActionError && error.statusCode === 403
    );
    const linked = await request('POST', `/orgs/${organizationId}/workspaces`, {
      token: owner.token,
      body: { workspace_id: workspaceId },
    });
    assert.equal(linked.status, 200, JSON.stringify(linked.json));
    assert.equal(linked.json.organization.workspaces.some((item: any) => item.id === workspaceId), true);

    // Organization membership alone must not grant access to a workspace linked to that organization.
    assert.equal((await request('GET', `/workspaces/${workspaceId}`, { token: member.token })).status, 403);
    assert.equal((await request('GET', `/workspaces/${workspaceId}/wiki`, { token: member.token })).status, 403);

    const chat = await request('POST', '/chats', {
      token: owner.token,
      body: { kind: 'group', title: 'Organization retention test', member_ids: [] },
    });
    assert.equal(chat.status, 200, JSON.stringify(chat.json));
    const chatId = chat.json.id;
    chatIdToCleanup = chatId;

    // Invite token validation must use PostgreSQL, not a stale token cached by this replica.
    const { db: memoryDb } = await import('../src/store.ts');
    const staleInviteToken = randomUUID().replace(/-/g, '');
    const activeInviteToken = randomUUID().replace(/-/g, '');
    const cachedInviteChat = memoryDb.chats.get(chatId);
    assert.ok(cachedInviteChat, 'newly created chat should be present in local cache');
    await pool.query('UPDATE public.chats SET invite_token = $1 WHERE id = $2', [activeInviteToken, chatId]);
    cachedInviteChat.invite_token = staleInviteToken;

    const invitee = await registerUser(`krgi_${suffix.slice(0, 12)}`);
    const staleInvitePreview = await request('GET', `/invites/${staleInviteToken}`, { token: invitee.token });
    assert.equal(staleInvitePreview.status, 404, JSON.stringify(staleInvitePreview.json));
    const staleInviteJoin = await request('POST', `/invites/${staleInviteToken}/join`, { token: invitee.token });
    assert.equal(staleInviteJoin.status, 404, JSON.stringify(staleInviteJoin.json));

    const activeInvitePreview = await request('GET', `/invites/${activeInviteToken}`, { token: invitee.token });
    assert.equal(activeInvitePreview.status, 200, JSON.stringify(activeInvitePreview.json));
    assert.equal(activeInvitePreview.json.member_count, 1);
    assert.equal(activeInvitePreview.json.already_member, false);
    const activeInviteJoin = await request('POST', `/invites/${activeInviteToken}/join`, { token: invitee.token });
    assert.equal(activeInviteJoin.status, 200, JSON.stringify(activeInviteJoin.json));
    assert.equal(activeInviteJoin.json.joined, true);

    // A cached /chats response must not survive membership revocation on another replica.
    const inviteeChatListBefore = await request('GET', '/chats', { token: invitee.token });
    assert.equal(inviteeChatListBefore.status, 200, JSON.stringify(inviteeChatListBefore.json));
    assert.equal(inviteeChatListBefore.json.items.some((item: any) => item.chat?.id === chatId), true);
    await pool.query('DELETE FROM public.chat_members WHERE chat_id = $1 AND user_id = $2', [chatId, invitee.userId]);
    const inviteeChatListAfter = await request('GET', '/chats', { token: invitee.token });
    assert.equal(inviteeChatListAfter.status, 200, JSON.stringify(inviteeChatListAfter.json));
    assert.equal(inviteeChatListAfter.json.items.some((item: any) => item.chat?.id === chatId), false);

    assert.equal((await request('POST', `/workspaces/${workspaceId}/chats`, {
      token: owner.token, body: { chat_id: chatId },
    })).status, 200);

    // Workspace membership grants workspace/Wiki access, but not access to a linked chat.
    const workspaceMember = await request('POST', `/workspaces/${workspaceId}/members`, {
      token: owner.token, body: { user_id: member.userId, role: 'member' },
    });
    assert.equal(workspaceMember.status, 200, JSON.stringify(workspaceMember.json));
    assert.equal((await request('GET', `/workspaces/${workspaceId}`, { token: member.token })).status, 200);
    assert.equal((await request('GET', `/workspaces/${workspaceId}/wiki`, { token: member.token })).status, 200);
    assert.equal((await request('GET', `/chats/${chatId}/messages`, { token: member.token })).status, 403);

    const uploadedFile = await request('POST', '/files/upload', {
      token: owner.token,
      body: {
        filename: 'acl-boundary.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('private chat attachment').toString('base64'),
        chat_id: chatId,
      },
    });
    assert.equal(uploadedFile.status, 200, JSON.stringify(uploadedFile.json));
    assert.equal((await request('GET', `/files/${uploadedFile.json.id}`, { token: member.token })).status, 403);

    // Simulate a revocation on another replica: the local chat-membership cache stays stale.
    assert.equal((await request('POST', `/chats/${chatId}/members`, {
      token: owner.token, body: { user_id: member.userId },
    })).status, 200);
    // The local file cache is deliberately cleared to simulate a cold replica.
    const { db: fileCache } = await import('../src/store.ts');
    fileCache.files.delete(uploadedFile.json.id);
    const coldReplicaDownload = await request('GET', `/files/${uploadedFile.json.id}`, { token: member.token });
    assert.equal(coldReplicaDownload.status, 200);
    assert.match(coldReplicaDownload.cacheControl ?? '', /no-store/i);

    const memberUploadedFile = await request('POST', '/files/upload', {
      token: member.token,
      body: {
        filename: 'member-owned-chat-attachment.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('uploader must lose access after revocation').toString('base64'),
        chat_id: chatId,
      },
    });
    assert.equal(memberUploadedFile.status, 200, JSON.stringify(memberUploadedFile.json));
    fileIdsToCleanup.push(memberUploadedFile.json.id);

    // A standalone upload can later be attached to a message; that association
    // must switch authorization from uploader ownership to live chat membership.
    const memberMessageFile = await request('POST', '/files/upload', {
      token: member.token,
      body: {
        filename: 'member-message-attachment.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('message attachment ACL').toString('base64'),
      },
    });
    assert.equal(memberMessageFile.status, 200, JSON.stringify(memberMessageFile.json));
    fileIdsToCleanup.push(memberMessageFile.json.id);
    const attachedMessage = await request('POST', `/chats/${chatId}/messages`, {
      token: member.token,
      body: { body: 'member file attachment', file_id: memberMessageFile.json.id },
    });
    assert.equal(attachedMessage.status, 200, JSON.stringify(attachedMessage.json));

    // Chat avatar references must also be protected by current membership.
    const memberChatAvatar = await request('POST', '/files/upload', {
      token: member.token,
      body: {
        filename: 'member-chat-avatar.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('chat avatar ACL').toString('base64'),
      },
    });
    assert.equal(memberChatAvatar.status, 200, JSON.stringify(memberChatAvatar.json));
    fileIdsToCleanup.push(memberChatAvatar.json.id);

    assert.equal((await request('POST', `/chats/${chatId}/members`, {
      token: owner.token, body: { user_id: outsider.userId },
    })).status, 200);

    const searchMarker = 'cross-replica-search-secret-4821';
    const searchableMessage = await request('POST', `/chats/${chatId}/messages`, {
      token: owner.token, body: { body: searchMarker },
    });
    assert.equal(searchableMessage.status, 200, JSON.stringify(searchableMessage.json));
    // Set the avatar after message creation: message persistence upserts the local chat
    // snapshot, so writing this first would be overwritten by a stale null avatar_path.
    await pool.query('UPDATE public.chats SET avatar_path = $1 WHERE id = $2', [`/files/${memberChatAvatar.json.id}`, chatId]);
    // Simulate a fresh replica with no local copy of the message or chat message index.
    const { db: localStore } = await import('../src/store.ts');
    localStore.messages.delete(searchableMessage.json.id);
    localStore.messagesByChat.delete(chatId);
    const visibleSearch = await request('GET', `/search?q=${encodeURIComponent(searchMarker)}`, { token: member.token });
    assert.equal(visibleSearch.status, 200, JSON.stringify(visibleSearch.json));
    assert.ok(visibleSearch.json.messages.some((item: any) => item.body.includes(searchMarker)));

    // Keep a live realtime connection and stale local membership cache while PostgreSQL revokes access.
    const ownerRealtime = await connectRealtime(owner.token);
    const memberRealtime = await connectRealtime(member.token);
    const otherMemberRealtime = await connectRealtime(outsider.token);
    ownerRealtime.ws.send(JSON.stringify({ event: 'call_join', chat_id: chatId, mode: 'audio' }));
    await ownerRealtime.waitFor((event) => event.event === 'call_state' && Number(event.chat_id) === chatId);
    await memberRealtime.waitFor((event) => event.event === 'call_incoming' && Number(event.chat_id) === chatId);
    await otherMemberRealtime.waitFor((event) => event.event === 'call_incoming' && Number(event.chat_id) === chatId);
    memberRealtime.ws.send(JSON.stringify({ event: 'call_join', chat_id: chatId, mode: 'audio' }));
    await ownerRealtime.waitFor((event) =>
      event.event === 'call_participant_joined' &&
      Number((event.participant as Record<string, unknown>)?.user_id) === member.userId
    );

    // Demoting a cached chat admin on another replica must take effect on HTTP admin routes.
    const promoteMember = await request(
      'PUT',
      `/chats/${chatId}/members/${member.userId}/role?role=admin`,
      { token: owner.token }
    );
    assert.equal(promoteMember.status, 200, JSON.stringify(promoteMember.json));
    await pool.query(
      "UPDATE public.chat_members SET role = 'member' WHERE chat_id = $1 AND user_id = $2",
      [chatId, member.userId]
    );
    const revokedAdminMutation = await request('POST', `/chats/${chatId}/invite`, { token: member.token });
    assert.equal(revokedAdminMutation.status, 403, JSON.stringify(revokedAdminMutation.json));

    await pool.query('DELETE FROM public.chat_members WHERE chat_id = $1 AND user_id = $2', [chatId, member.userId]);

    // HTTP chat routes must not trust a stale positive membership cache after revocation.
    const revokedHttpRead = await request('GET', `/chats/${chatId}/messages`, { token: member.token });
    assert.equal(revokedHttpRead.status, 403, JSON.stringify(revokedHttpRead.json));

    // A stale local member snapshot must not let a role update recreate a revoked membership.
    const revokedRoleUpdate = await request(
      'PUT',
      `/chats/${chatId}/members/${member.userId}/role?role=admin`,
      { token: owner.token }
    );
    assert.equal(revokedRoleUpdate.status, 404, JSON.stringify(revokedRoleUpdate.json));
    const revokedMembership = await pool.query(
      'SELECT 1 FROM public.chat_members WHERE chat_id = $1 AND user_id = $2',
      [chatId, member.userId]
    );
    assert.equal(revokedMembership.rowCount, 0);

    const refreshedRoster = await request('GET', `/chats/${chatId}/members`, { token: owner.token });
    assert.equal(refreshedRoster.status, 200, JSON.stringify(refreshedRoster.json));
    assert.equal(refreshedRoster.json.some((item: any) => item.user_id === member.userId), false);


    // Active call snapshots and inbound realtime events must use live PostgreSQL membership.
    const revokedActiveCalls = await request('GET', '/calls/active', { token: member.token });
    assert.equal(revokedActiveCalls.status, 200, JSON.stringify(revokedActiveCalls.json));
    assert.equal(revokedActiveCalls.json.calls.length, 0);

    let memberEventStart = memberRealtime.events.length;
    memberRealtime.ws.send(JSON.stringify({ event: 'typing', chat_id: chatId }));
    const revokedTyping = await memberRealtime.waitFor((event) => event.event === 'error', memberEventStart);
    assert.ok(String(revokedTyping.detail).includes('Доступ'));

    memberEventStart = memberRealtime.events.length;
    memberRealtime.ws.send(JSON.stringify({
      event: 'read', chat_id: chatId, message_ids: [searchableMessage.json.id],
    }));
    const revokedRead = await memberRealtime.waitFor((event) => event.event === 'error', memberEventStart);
    assert.ok(String(revokedRead.detail).includes('Доступ'));
    const readState = await pool.query('SELECT read_at FROM public.messages WHERE id = $1', [searchableMessage.json.id]);
    assert.equal(readState.rows[0]?.read_at, null);

    memberEventStart = memberRealtime.events.length;
    memberRealtime.ws.send(JSON.stringify({ event: 'call_join', chat_id: chatId, mode: 'audio' }));
    const revokedCallJoin = await memberRealtime.waitFor((event) => event.event === 'error', memberEventStart);
    assert.ok(String(revokedCallJoin.detail).includes('Доступ'));

    const ownerEventStart = ownerRealtime.events.length;
    const memberEventsBeforeSignal = memberRealtime.events.length;
    ownerRealtime.ws.send(JSON.stringify({
      event: 'call_signal', chat_id: chatId, to_user_id: member.userId,
      signal_type: 'offer', payload: { type: 'offer', sdp: 'v=0\\r\\n' },
    }));
    const revokedSignalTarget = await ownerRealtime.waitFor((event) => event.event === 'error', ownerEventStart);
    assert.ok(String(revokedSignalTarget.detail).includes('Получатель'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(memberRealtime.events.slice(memberEventsBeforeSignal).some((event) =>
      event.event === 'call_signal'
    ), false);

    // Chat broadcasts must exclude revoked users even while their process-local membership cache is stale.
    const realtimeMarker = 'revoked-realtime-recipient-4822';
    const memberEventsBeforeBroadcast = memberRealtime.events.length;
    const ownerMessage = await request('POST', `/chats/${chatId}/messages`, {
      token: owner.token, body: { body: realtimeMarker },
    });
    assert.equal(ownerMessage.status, 200, JSON.stringify(ownerMessage.json));
    // Message persistence refreshes the local chat snapshot; restore the DB-only avatar reference afterwards.
    await pool.query('UPDATE public.chats SET avatar_path = $1 WHERE id = $2', [
      `/files/${memberChatAvatar.json.id}`, chatId,
    ]);
    await otherMemberRealtime.waitFor((event) =>
      event.event === 'new_message' && JSON.stringify(event).includes(realtimeMarker)
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(memberRealtime.events.slice(memberEventsBeforeBroadcast).some((event) =>
      event.event === 'new_message' && JSON.stringify(event).includes(realtimeMarker)
    ), false);

    const revokedSearch = await request('GET', `/search?q=${encodeURIComponent(searchMarker)}`, { token: member.token });
    assert.equal(revokedSearch.status, 200, JSON.stringify(revokedSearch.json));
    assert.equal(revokedSearch.json.messages.some((item: any) => item.body.includes(searchMarker)), false);
    assert.equal((await request('GET', `/files/${uploadedFile.json.id}`, { token: member.token })).status, 403);
    // The uploader is also a former member now: ownership must not bypass chat ACL.
    assert.equal((await request('GET', `/files/${memberUploadedFile.json.id}`, { token: member.token })).status, 403);
    assert.equal((await request('GET', `/files/${memberMessageFile.json.id}`, { token: member.token })).status, 403);
    assert.equal((await request('GET', `/files/${memberChatAvatar.json.id}`, { token: member.token })).status, 403);
    assert.equal((await request('GET', `/files?chat_id=${chatId}`, { token: member.token })).status, 403);
    assert.equal((await request('GET', `/files/quota?chat_id=${chatId}`, { token: member.token })).status, 403);
    const revokedUpload = await request('POST', '/files/upload', {
      token: member.token,
      body: {
        filename: 'revoked-acl.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('must not upload').toString('base64'),
        chat_id: chatId,
      },
    });
    assert.equal(revokedUpload.status, 403);

    assert.equal((await request('DELETE', `/files/${uploadedFile.json.id}`, { token: owner.token })).status, 200);

    const mediaMarker = await request('POST', `/chats/${chatId}/messages`, {
      token: owner.token, body: { body: 'workspace-media-acl-marker-7391' },
    });
    assert.equal(mediaMarker.status, 200, JSON.stringify(mediaMarker.json));
    const workspaceMedia = await request('GET', `/workspaces/${workspaceId}/media`, { token: member.token });
    assert.equal(workspaceMedia.status, 200, JSON.stringify(workspaceMedia.json));
    assert.equal(workspaceMedia.json.chat_count, 0);
    assert.equal(workspaceMedia.json.items.some((item: any) =>
      String(item.body).includes('workspace-media-acl-marker-7391')), false);

    // PostgreSQL workspace media must use committed DB messages and file metadata,
    // not stale or empty process-local caches on a cold replica.
    const staleMediaMarker = await request('POST', `/chats/${chatId}/messages`, {
      token: owner.token, body: { body: 'workspace-media-stale-replica-marker-7392' },
    });
    assert.equal(staleMediaMarker.status, 200, JSON.stringify(staleMediaMarker.json));
    await pool.query('UPDATE public.messages SET is_deleted = 1 WHERE id = $1', [staleMediaMarker.json.id]);
    const workspaceMediaFile = await request('POST', '/files/upload', {
      token: owner.token,
      body: {
        filename: 'workspace-media-authoritative.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('authoritative workspace media file').toString('base64'),
        chat_id: chatId,
      },
    });
    assert.equal(workspaceMediaFile.status, 200, JSON.stringify(workspaceMediaFile.json));
    fileIdsToCleanup.push(workspaceMediaFile.json.id);
    const liveMediaMarker = await request('POST', `/chats/${chatId}/messages`, {
      token: owner.token,
      body: { body: 'workspace-media-live-replica-marker-7393 https://example.com/live-media', file_id: workspaceMediaFile.json.id },
    });
    assert.equal(liveMediaMarker.status, 200, JSON.stringify(liveMediaMarker.json));

    localStore.messagesByChat.delete(chatId);
    localStore.messages.delete(liveMediaMarker.json.id);
    localStore.files.delete(workspaceMediaFile.json.id);
    const ownerWorkspaceMedia = await request('GET', `/workspaces/${workspaceId}/media`, { token: owner.token });
    assert.equal(ownerWorkspaceMedia.status, 200, JSON.stringify(ownerWorkspaceMedia.json));
    assert.equal(ownerWorkspaceMedia.json.chat_count, 1);
    assert.ok(ownerWorkspaceMedia.json.items.some((item: any) =>
      String(item.body).includes('workspace-media-live-replica-marker-7393') &&
      item.file?.id === workspaceMediaFile.json.id
    ));
    assert.equal(ownerWorkspaceMedia.json.items.some((item: any) =>
      String(item.body).includes('workspace-media-stale-replica-marker-7392')
    ), false);
    assert.ok(ownerWorkspaceMedia.json.items.some((item: any) => item.url === 'https://example.com/live-media'));

    // PostgreSQL chat media must also read authoritative messages/files on a cold replica.
    const staleChatMedia = await request('POST', `/chats/${chatId}/messages`, {
      token: owner.token, body: { body: 'chat-media-stale-replica-marker-7394' },
    });
    assert.equal(staleChatMedia.status, 200, JSON.stringify(staleChatMedia.json));
    await pool.query('UPDATE public.messages SET is_deleted = 1 WHERE id = $1', [staleChatMedia.json.id]);

    const chatMediaFile = await request('POST', '/files/upload', {
      token: owner.token,
      body: {
        filename: 'chat-media-authoritative.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('authoritative chat media file').toString('base64'),
        chat_id: chatId,
      },
    });
    assert.equal(chatMediaFile.status, 200, JSON.stringify(chatMediaFile.json));
    fileIdsToCleanup.push(chatMediaFile.json.id);
    const liveChatMedia = await request('POST', `/chats/${chatId}/messages`, {
      token: owner.token,
      body: { body: 'chat-media-live-replica-marker-7395 https://example.com/chat-media', file_id: chatMediaFile.json.id },
    });
    assert.equal(liveChatMedia.status, 200, JSON.stringify(liveChatMedia.json));

    const expectedSenderName = localStore.users.get(owner.userId)?.display_name ||
      localStore.users.get(owner.userId)?.username;
    localStore.messagesByChat.delete(chatId);
    localStore.messages.delete(liveChatMedia.json.id);
    localStore.files.delete(chatMediaFile.json.id);
    localStore.users.delete(owner.userId);
    const ownerChatMedia = await request('GET', `/chats/${chatId}/media`, { token: owner.token });
    assert.equal(ownerChatMedia.status, 200, JSON.stringify(ownerChatMedia.json));
    assert.ok(ownerChatMedia.json.items.some((item: any) =>
      String(item.body).includes('chat-media-live-replica-marker-7395') &&
      item.file?.id === chatMediaFile.json.id
    ));
    assert.equal(ownerChatMedia.json.items.some((item: any) =>
      String(item.body).includes('chat-media-stale-replica-marker-7394')
    ), false);
    assert.ok(ownerChatMedia.json.items.some((item: any) => item.url === 'https://example.com/chat-media'));
    assert.ok(ownerChatMedia.json.items.some((item: any) =>
      item.message_id === liveChatMedia.json.id && item.sender_username === expectedSenderName
    ));

    // Membership revocation must be checked against PostgreSQL, not a stale local member cache.
    const revokedChatMedia = await request('GET', `/chats/${chatId}/media`, { token: member.token });
    assert.equal(revokedChatMedia.status, 403, JSON.stringify(revokedChatMedia.json));

    // A failed authoritative message query must return 503, never fall back to local cache.
    await pool.query('ALTER TABLE public.messages RENAME COLUMN chat_id TO chat_id_temporarily_unavailable');
    try {
      const unavailableMedia = await request('GET', `/workspaces/${workspaceId}/media`, { token: owner.token });
      assert.equal(unavailableMedia.status, 503, JSON.stringify(unavailableMedia.json));
      const unavailableChatMedia = await request('GET', `/chats/${chatId}/media`, { token: owner.token });
      assert.equal(unavailableChatMedia.status, 503, JSON.stringify(unavailableChatMedia.json));
    } finally {
      await pool.query('ALTER TABLE public.messages RENAME COLUMN chat_id_temporarily_unavailable TO chat_id');
    }

    const wikiTask = await request('POST', `/chats/${chatId}/tasks`, {
      token: owner.token,
      body: { title: 'Deleted linked task marker' },
    });
    assert.equal(wikiTask.status, 200, JSON.stringify(wikiTask.json));
    const wikiPage = await request('POST', `/workspaces/${workspaceId}/wiki`, {
      token: owner.token,
      body: {
        title: 'ACL boundary',
        content: 'Workspace-only page',
        linked_chat_ids: [chatId],
        linked_task_ids: [wikiTask.json.task.id],
      },
    });
    assert.equal(wikiPage.status, 200, JSON.stringify(wikiPage.json));
    const wikiPageId = wikiPage.json.page.id;

    // Simulate a cold replica: the PostgreSQL-backed routes must not need process-local Wiki maps.
    const { resetWikiForTests } = await import('../src/wiki.ts');
    resetWikiForTests();
    const durableWikiDetail = await request('GET', `/workspaces/${workspaceId}/wiki/${wikiPageId}`, { token: owner.token });
    assert.equal(durableWikiDetail.status, 200, JSON.stringify(durableWikiDetail.json));
    assert.equal(durableWikiDetail.json.page.content, 'Workspace-only page');
    assert.deepEqual(durableWikiDetail.json.page.linked_chat_ids, [chatId]);
    assert.deepEqual(durableWikiDetail.json.page.linked_task_ids, [wikiTask.json.task.id]);

    // Workspace membership alone must not reveal linked chat/task metadata after chat access is revoked.
    const revokedWikiDetail = await request('GET', `/workspaces/${workspaceId}/wiki/${wikiPageId}`, {
      token: member.token,
    });
    assert.equal(revokedWikiDetail.status, 200, JSON.stringify(revokedWikiDetail.json));
    assert.equal(revokedWikiDetail.json.page.content, 'Workspace-only page');
    assert.deepEqual(revokedWikiDetail.json.page.linked_chat_ids, []);
    assert.deepEqual(revokedWikiDetail.json.page.linked_task_ids, []);
    assert.deepEqual(revokedWikiDetail.json.page.linked_chats, []);
    assert.deepEqual(revokedWikiDetail.json.page.linked_tasks, []);

    const durableWikiList = await request('GET', `/workspaces/${workspaceId}/wiki`, { token: owner.token });
    assert.equal(durableWikiList.status, 200, JSON.stringify(durableWikiList.json));
    assert.ok(durableWikiList.json.pages.some((page: any) => page.id === wikiPageId));

    const initialWikiRevisions = await request('GET', `/workspaces/${workspaceId}/wiki/${wikiPageId}/revisions`, {
      token: owner.token,
    });
    assert.equal(initialWikiRevisions.status, 200, JSON.stringify(initialWikiRevisions.json));
    assert.equal(initialWikiRevisions.json.revisions.length, 1);
    const originalWikiRevisionId = initialWikiRevisions.json.revisions[0].id;

    const updatedWikiPage = await request('PUT', `/workspaces/${workspaceId}/wiki/${wikiPageId}`, {
      token: owner.token,
      body: { title: 'ACL boundary v2', content: 'Workspace-only page updated' },
    });
    assert.equal(updatedWikiPage.status, 200, JSON.stringify(updatedWikiPage.json));
    assert.equal(updatedWikiPage.json.page.version, 2);

    const wikiJsonExport = await request('GET', `/workspaces/${workspaceId}/wiki/${wikiPageId}/export?format=json`, {
      token: owner.token,
    });
    assert.equal(wikiJsonExport.status, 200, JSON.stringify(wikiJsonExport.json));
    assert.equal(wikiJsonExport.json.page.title, 'ACL boundary v2');
    const wikiMarkdownExport = await request('GET', `/workspaces/${workspaceId}/wiki/export?format=md`, {
      token: owner.token,
    });
    assert.equal(wikiMarkdownExport.status, 200, JSON.stringify(wikiMarkdownExport.json));
    assert.match(wikiMarkdownExport.json?.raw ?? '', /ACL boundary v2/);

    const restoredWikiPage = await request(
      'POST',
      `/workspaces/${workspaceId}/wiki/${wikiPageId}/revisions/${originalWikiRevisionId}/restore`,
      { token: owner.token },
    );
    assert.equal(restoredWikiPage.status, 200, JSON.stringify(restoredWikiPage.json));
    assert.equal(restoredWikiPage.json.page.version, 3);
    assert.equal(restoredWikiPage.json.page.title, 'ACL boundary');
    assert.equal(restoredWikiPage.json.page.content, 'Workspace-only page');

    // A database error must return 503 rather than silently falling back to the now-empty local maps.
    await pool.query('ALTER TABLE public.wiki_pages RENAME COLUMN content TO content_temporarily_unavailable');
    try {
      const unavailableWiki = await request('GET', `/workspaces/${workspaceId}/wiki`, { token: owner.token });
      assert.equal(unavailableWiki.status, 503, JSON.stringify(unavailableWiki.json));
    } finally {
      await pool.query('ALTER TABLE public.wiki_pages RENAME COLUMN content_temporarily_unavailable TO content');
    }

    // Revision reads must also fail closed when a required persisted column is unavailable.
    await pool.query('ALTER TABLE public.wiki_revisions RENAME COLUMN content TO content_temporarily_unavailable');
    try {
      const unavailableRevisions = await request('GET', `/workspaces/${workspaceId}/wiki/${wikiPageId}/revisions`, {
        token: owner.token,
      });
      assert.equal(unavailableRevisions.status, 503, JSON.stringify(unavailableRevisions.json));
    } finally {
      await pool.query('ALTER TABLE public.wiki_revisions RENAME COLUMN content_temporarily_unavailable TO content');
    }

    // A page ID from another workspace must not be usable through this workspace's routes.
    const foreignWorkspace = await request('POST', '/workspaces', {
      token: outsider.token,
      body: { name: 'Foreign Wiki Workspace', color: '#9333ea' },
    });
    assert.equal(foreignWorkspace.status, 200, JSON.stringify(foreignWorkspace.json));
    const foreignWorkspaceId = foreignWorkspace.json.workspace.id;
    foreignWorkspaceIdToCleanup = foreignWorkspaceId;
    const foreignPage = await request('POST', `/workspaces/${foreignWorkspaceId}/wiki`, {
      token: outsider.token,
      body: { title: 'Foreign private page', content: 'Must not cross workspace boundary' },
    });
    assert.equal(foreignPage.status, 200, JSON.stringify(foreignPage.json));
    const foreignPageId = foreignPage.json.page.id;
    const foreignRevisions = await request('GET', `/workspaces/${foreignWorkspaceId}/wiki/${foreignPageId}/revisions`, {
      token: outsider.token,
    });
    assert.equal(foreignRevisions.status, 200, JSON.stringify(foreignRevisions.json));
    const foreignRevisionId = foreignRevisions.json.revisions[0].id;

    assert.equal((await request('GET', `/workspaces/${workspaceId}/wiki/${foreignPageId}`, { token: owner.token })).status, 404);
    assert.equal((await request('GET', `/workspaces/${workspaceId}/wiki/${foreignPageId}/export?format=json`, { token: owner.token })).status, 404);
    assert.equal((await request('GET', `/workspaces/${workspaceId}/wiki/${foreignPageId}/revisions`, { token: owner.token })).status, 404);
    assert.equal((await request('PUT', `/workspaces/${workspaceId}/wiki/${foreignPageId}`, {
      token: owner.token, body: { content: 'attempted cross-workspace overwrite' },
    })).status, 404);
    assert.equal((await request('DELETE', `/workspaces/${workspaceId}/wiki/${foreignPageId}`, { token: owner.token })).status, 404);
    assert.equal((await request('POST', `/workspaces/${workspaceId}/wiki/${foreignPageId}/revisions/${foreignRevisionId}/restore`, {
      token: owner.token,
    })).status, 404);
    // Simulate another replica retaining a deleted task in its local cache.
    localStore.chatTasks.set(wikiTask.json.task.id, {
      id: wikiTask.json.task.id,
      chat_id: chatId,
      title: 'Deleted linked task marker',
      is_done: 0,
    } as any);
    const ownerWikiBeforeTaskDelete = await request('GET', `/workspaces/${workspaceId}/wiki/${wikiPageId}`, { token: owner.token });
    assert.deepEqual(ownerWikiBeforeTaskDelete.json.page.linked_task_ids, [wikiTask.json.task.id]);
    await pool.query('DELETE FROM public.chat_tasks WHERE id = $1', [wikiTask.json.task.id]);
    const ownerWikiAfterTaskDelete = await request('GET', `/workspaces/${workspaceId}/wiki/${wikiPageId}`, { token: owner.token });
    assert.deepEqual(ownerWikiAfterTaskDelete.json.page.linked_chat_ids, [chatId]);
    assert.deepEqual(ownerWikiAfterTaskDelete.json.page.linked_task_ids, []);
    assert.ok(!JSON.stringify(ownerWikiAfterTaskDelete.json).includes('Deleted linked task marker'));
    const wikiDetail = await request('GET', `/workspaces/${workspaceId}/wiki/${wikiPageId}`, { token: member.token });
    assert.equal(wikiDetail.status, 200, JSON.stringify(wikiDetail.json));
    assert.deepEqual(wikiDetail.json.page.linked_chat_ids, []);
    assert.deepEqual(wikiDetail.json.page.linked_chats, []);
    const wikiExport = await request('GET', `/workspaces/${workspaceId}/wiki/${wikiPageId}/export?format=json`, {
      token: member.token,
    });
    assert.equal(wikiExport.status, 200, JSON.stringify(wikiExport.json));
    assert.deepEqual(wikiExport.json.page.linked_chat_ids, []);
    assert.equal((await request('DELETE', `/workspaces/${workspaceId}/wiki/${wikiPageId}`, {
      token: owner.token,
    })).status, 200);

    const oldMessage = await request('POST', `/chats/${chatId}/messages`, {
      token: owner.token, body: { body: 'old message to remove' },
    });
    const pinnedMessage = await request('POST', `/chats/${chatId}/messages`, {
      token: owner.token, body: { body: 'old pinned message to preserve' },
    });
    assert.equal(oldMessage.status, 200, JSON.stringify(oldMessage.json));
    assert.equal(pinnedMessage.status, 200, JSON.stringify(pinnedMessage.json));
    const oldTimestamp = new Date(Date.now() - 90 * 86_400_000).toISOString();
    await pool.query('UPDATE public.messages SET created_at = $2 WHERE id = ANY($1::integer[])', [
      [oldMessage.json.id, pinnedMessage.json.id], oldTimestamp,
    ]);
    await pool.query(
      'UPDATE public.chats SET pinned_message_id = $2, pinned_message_ids = $3 WHERE id = $1',
      [chatId, pinnedMessage.json.id, JSON.stringify([pinnedMessage.json.id])]
    );

    const quota = await request('GET', `/orgs/${organizationId}/quota`, { token: member.token });
    assert.equal(quota.status, 200, JSON.stringify(quota.json));
    assert.equal(quota.json.quota.storage_quota_mb, 50);
    const retention = await request('POST', `/orgs/${organizationId}/retention/apply`, { token: owner.token });
    assert.equal(retention.status, 200, JSON.stringify(retention.json));
    assert.equal(retention.json.retention_days, 30);
    assert.equal(retention.json.removed_messages, 1);
    const retainedMessages = await pool.query(
      'SELECT id, is_deleted FROM public.messages WHERE id = ANY($1::integer[]) ORDER BY id',
      [[oldMessage.json.id, pinnedMessage.json.id]]
    );
    assert.equal(Number(retainedMessages.rows.find((row) => Number(row.id) === oldMessage.json.id)?.is_deleted), 1);
    assert.equal(Number(retainedMessages.rows.find((row) => Number(row.id) === pinnedMessage.json.id)?.is_deleted), 0);

    const noRetention = await request('PUT', `/orgs/${organizationId}`, {
      token: owner.token, body: { retention_days: 0 },
    });
    assert.equal(noRetention.status, 200, JSON.stringify(noRetention.json));
    const unlimited = await request('POST', `/orgs/${organizationId}/retention/apply`, { token: owner.token });
    assert.equal(unlimited.status, 200, JSON.stringify(unlimited.json));
    assert.equal(unlimited.json.retention_days, 0);
    assert.equal(unlimited.json.removed_messages, 0);

    const audit = await request('GET', `/orgs/${organizationId}/audit`, { token: owner.token });
    assert.equal(audit.status, 200, JSON.stringify(audit.json));
    assert.ok(audit.json.entries.some((entry: any) => entry.action === 'org_created'));
    assert.ok(audit.json.entries.some((entry: any) => entry.action === 'org_member_added'));
    assert.ok(audit.json.entries.some((entry: any) => entry.action === 'org_workspace_linked'));
    assert.ok(audit.json.entries.some((entry: any) => entry.action === 'org_retention_applied'));

    // The durable router must not depend on the legacy process-local organization maps.
    resetOrganizationsForTests();
    assert.equal((await request('GET', `/orgs/${organizationId}`, { token: owner.token })).status, 200);

    const unlinked = await request('DELETE', `/orgs/${organizationId}/workspaces/${workspaceId}`, {
      token: owner.token,
    });
    assert.equal(unlinked.status, 200, JSON.stringify(unlinked.json));
    assert.equal(unlinked.json.organization.workspaces.some((item: any) => item.id === workspaceId), false);

    assert.equal((await request('DELETE', `/orgs/${organizationId}/members/${member.userId}`, {
      token: owner.token,
    })).status, 200);
    assert.equal((await request('GET', `/orgs/${organizationId}`, { token: member.token })).status, 403);

    // Keep ownership transfer last: the former owner is intentionally demoted to admin.
    const successor = await registerUser(`krgs_${suffix.slice(0, 12)}`);
    const successorAdded = await request('POST', `/orgs/${organizationId}/members`, {
      token: owner.token, body: { user_id: successor.userId },
    });
    assert.equal(successorAdded.status, 200, JSON.stringify(successorAdded.json));
    const ownershipTransfer = await request('POST', `/orgs/${organizationId}/transfer-ownership`, {
      token: owner.token, body: { user_id: successor.userId },
    });
    assert.equal(ownershipTransfer.status, 200, JSON.stringify(ownershipTransfer.json));
    assert.equal(ownershipTransfer.json.organization.owner_id, successor.userId);
    assert.equal(ownershipTransfer.json.organization.my_role, 'admin');
    assert.equal(ownershipTransfer.json.organization.members.find((item: any) =>
      item.user_id === successor.userId)?.role, 'owner');
    assert.equal(ownershipTransfer.json.organization.members.find((item: any) =>
      item.user_id === owner.userId)?.role, 'admin');
    const transferAudit = await request('GET', `/orgs/${organizationId}/audit`, { token: successor.token });
    assert.equal(transferAudit.status, 200, JSON.stringify(transferAudit.json));
    assert.ok(transferAudit.json.entries.some((entry: any) => entry.action === 'org_ownership_transferred'));

    assert.equal((await request('DELETE', `/orgs/${organizationId}`, { token: successor.token })).status, 200);
    assert.equal((await request('GET', `/orgs/${organizationId}`, { token: owner.token })).status, 404);
  });
});
