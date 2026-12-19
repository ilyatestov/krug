import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { after, beforeEach, describe, it } from 'node:test';
import WebSocket from 'ws';
import { createFeedController } from '../frontend/feed.js';
import { createRealtimeClient } from '../frontend/realtime.js';
import { createApp } from '../server.ts';
import { logAction, recentAudit } from '../src/logging.ts';
import {
  addGroupMemberRecord,
  addMessage,
  addNotification,
  addPoll,
  db,
  getGroupMemberCount,
  getPollUserVotes,
  getUnreadNotificationCount,
  getUserNotifications,
  isGroupMember,
  markNotificationReadInStore,
  nowIso,
  rebuildIndexes,
  removeGroupMemberRecord,
  resetStore,
  setMessageDeletedFlag,
  setPollVotesForUser,
  setPresenceRecord,
} from '../src/store.ts';
import {
  attachSseRoutes,
  attachWebSocket,
  computeUserReplay,
  evaluateBackpressure,
  getRealtimeInstanceId,
  getRealtimeStats,
  MAX_USER_REPLAY_EVENTS,
  resetRealtimeStateForTests,
  sendToUser,
  SSE_MAX_BUFFERED_BYTES,
  SSE_TYPING_BACKPRESSURE_BYTES,
  WS_MAX_BUFFERED_BYTES,
  WS_TYPING_BACKPRESSURE_BYTES,
} from '../src/ws.ts';

async function startRealtimeServer() {
  const app = createApp();
  attachSseRoutes(app);
  const server = http.createServer(app);
  attachWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    wsBaseUrl: `ws://127.0.0.1:${addr.port}`,
  };
}

async function registerAndLogin(baseUrl: string, username: string, password = 'Password123!') {
  await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const loginRes = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const data = (await loginRes.json()) as { token: string; user: { id: number; username: string } };
  return { token: data.token, id: data.user.id, username: data.user.username };
}

describe('P1-3: Realtime Sequencing, Replay Catch-Up, Backpressure & O(1) Store Indexes', () => {
  beforeEach(() => {
    resetStore();
    resetRealtimeStateForTests();
  });

  after(() => {
    resetStore();
    resetRealtimeStateForTests();
  });

  it('replays missed WS events via since_seq and resume without gaps or duplicates', async () => {
    const { server, baseUrl, wsBaseUrl } = await startRealtimeServer();
    try {
      const alice = await registerAndLogin(baseUrl, 'alice_p13');
      const bob = await registerAndLogin(baseUrl, 'bob_p13');
      const bobHeaders = {
        Authorization: `Bearer ${bob.token}`,
        'Content-Type': 'application/json',
      };
      const aliceHeaders = {
        Authorization: `Bearer ${alice.token}`,
        'Content-Type': 'application/json',
      };

      const chatRes = await fetch(`${baseUrl}/chats/`, {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({ kind: 'direct', title: 'P1-3 Sync', member_ids: [bob.id] }),
      });
      const chat = (await chatRes.json()) as { id: number };

      // 1. Bob connects on WS and receives 1 live message
      const ws1 = new WebSocket(`${wsBaseUrl}/ws`, {
        headers: { Authorization: `Bearer ${bob.token}` },
      });
      const ws1Events: Array<Record<string, unknown>> = [];
      await new Promise<void>((resolve, reject) => {
        ws1.on('message', (buf) => {
          const parsed = JSON.parse(buf.toString()) as Record<string, unknown>;
          ws1Events.push(parsed);
          if (parsed.event === 'connected') resolve();
        });
        ws1.on('error', reject);
      });

      const firstConnected = ws1Events.find((e) => e.event === 'connected')!;
      const instanceId = String(firstConnected.instance_id);
      assert.equal(firstConnected.replay_gap, false);

      // Typing event is ephemeral and must not consume a durable sequence number
      ws1Events.length = 0;
      const sendTypingPromise = new Promise<Record<string, unknown>>((resolve) => {
        ws1.once('message', (buf) => resolve(JSON.parse(buf.toString())));
      });
      const aliceWs = new WebSocket(`${wsBaseUrl}/ws`, {
        headers: { Authorization: `Bearer ${alice.token}` },
      });
      await new Promise<void>((resolve) => {
        aliceWs.on('message', (buf) => {
          const p = JSON.parse(buf.toString());
          if (p.event === 'connected') resolve();
        });
      });
      aliceWs.send(JSON.stringify({ event: 'typing', chat_id: chat.id }));
      const typingEvt = await sendTypingPromise;
      assert.equal(typingEvt.event, 'typing');
      assert.equal(typingEvt.seq, undefined);
      aliceWs.close();

      // Send live message #1
      const msg1Wait = new Promise<Record<string, unknown>>((resolve) => {
        ws1.once('message', (buf) => resolve(JSON.parse(buf.toString())));
      });
      await fetch(`${baseUrl}/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({ body: 'Сообщение #1' }),
      });
      const evt1 = await msg1Wait;
      assert.equal(evt1.event, 'new_message');
      assert.equal(evt1.seq, 1);
      assert.equal(evt1.instance_id, instanceId);

      // 2. Bob disconnects, Alice sends messages #2 and #3 while Bob is offline
      ws1.close();
      await new Promise((r) => setTimeout(r, 30));

      await fetch(`${baseUrl}/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({ body: 'Сообщение #2 (missed)' }),
      });
      await fetch(`${baseUrl}/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({ body: 'Сообщение #3 (missed)' }),
      });

      // 3. Bob reconnects with since_seq=1 & instance_id -> receives connected + exact 2 replayed events
      const ws2 = new WebSocket(
        `${wsBaseUrl}/ws?since_seq=1&instance_id=${encodeURIComponent(instanceId)}`,
        { headers: { Authorization: `Bearer ${bob.token}` } }
      );
      const replayed: Array<Record<string, unknown>> = [];
      await new Promise<void>((resolve, reject) => {
        ws2.on('message', (buf) => {
          replayed.push(JSON.parse(buf.toString()));
          if (replayed.length >= 3) resolve();
        });
        ws2.on('error', reject);
      });

      assert.equal(replayed[0].event, 'connected');
      assert.equal(replayed[0].replayed_count, 2);
      assert.equal(replayed[0].replay_gap, false);
      assert.equal(replayed[0].latest_seq, 3);
      assert.equal(replayed[1].seq, 2);
      assert.equal((replayed[1].message as { body: string }).body, 'Сообщение #2 (missed)');
      assert.equal(replayed[2].seq, 3);
      assert.equal((replayed[2].message as { body: string }).body, 'Сообщение #3 (missed)');

      // 4. Test explicit WS resume frame as well
      const resumeEvents: Array<Record<string, unknown>> = [];
      const resumeDone = new Promise<void>((resolve) => {
        ws2.on('message', (buf) => {
          resumeEvents.push(JSON.parse(buf.toString()));
          if (resumeEvents.length >= 2) resolve();
        });
      });
      ws2.send(JSON.stringify({ event: 'resume', since_seq: 2, instance_id: instanceId }));
      await resumeDone;
      assert.equal(resumeEvents[0].event, 'resumed');
      assert.equal(resumeEvents[0].replayed_count, 1);
      assert.equal(resumeEvents[1].seq, 3);
      ws2.close();

      // 5. Verify SSE emits id: <seq> and replays via Last-Event-ID
      const sseController = new AbortController();
      const sseRes = await fetch(`${baseUrl}/events`, {
        headers: {
          ...bobHeaders,
          'Last-Event-ID': '1',
        },
        signal: sseController.signal,
      });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      let sseText = '';
      while (!sseText.includes('"seq":3')) {
        const { value, done } = await reader.read();
        if (done) break;
        sseText += new TextDecoder().decode(value);
      }
      sseController.abort();
      assert.ok(sseText.includes('id: 3'));
      assert.ok(sseText.includes('"replayed_count":2'));
      assert.ok(sseText.includes('Сообщение #2 (missed)'));
      assert.ok(sseText.includes('Сообщение #3 (missed)'));

      const stats = getRealtimeStats();
      assert.ok(stats.replayedEvents >= 5);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('detects replay buffer overflow and catches up missing messages via frontend syncChatDelta without duplicates', async () => {
    const { server, baseUrl } = await startRealtimeServer();
    try {
      const alice = await registerAndLogin(baseUrl, 'alice_gap');
      const bob = await registerAndLogin(baseUrl, 'bob_gap');
      const aliceHeaders = { Authorization: `Bearer ${alice.token}`, 'Content-Type': 'application/json' };
      const bobHeaders = { Authorization: `Bearer ${bob.token}`, 'Content-Type': 'application/json' };

      const chatRes = await fetch(`${baseUrl}/chats/`, {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({ kind: 'group', title: 'Overflow Gap Chat', member_ids: [bob.id] }),
      });
      const chat = (await chatRes.json()) as { id: number };

      // Send initial message #1 visible before disconnect
      const m1Res = await fetch(`${baseUrl}/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: aliceHeaders,
        body: JSON.stringify({ body: 'Initial #1' }),
      });
      const m1 = (await m1Res.json()) as { id: number; chat_id: number; sender_id: number; body: string; created_at: string };

      // Simulate > MAX_USER_REPLAY_EVENTS (205) missed events while Bob is disconnected
      for (let i = 0; i < MAX_USER_REPLAY_EVENTS + 5; i += 1) {
        sendToUser(bob.id, { event: 'chat_updated', chat_id: chat.id, seq_note: i });
      }
      const gapCheck = computeUserReplay(bob.id, 1, getRealtimeInstanceId());
      assert.equal(gapCheck.replayGap, true);
      assert.equal(gapCheck.events.length, MAX_USER_REPLAY_EVENTS);

      // Simulate 3 real messages created while Bob was offline
      const missedBodies = ['Missed A', 'Missed B', 'Missed C'];
      for (const body of missedBodies) {
        await fetch(`${baseUrl}/chats/${chat.id}/messages`, {
          method: 'POST',
          headers: aliceHeaders,
          body: JSON.stringify({ body }),
        });
      }

      // Exercise frontend feed.syncChatDelta() against real backend REST after_id endpoint
      const state = {
        currentChatId: chat.id,
        currentUser: { id: bob.id, username: bob.username },
        isSearchView: false,
        loadedMessages: [m1],
        chats: [{ chat: { id: chat.id }, unread_count: 3 }],
        windowEnd: null,
        hasMoreOlder: false,
        oldestLoadedId: m1.id,
        firstUnreadMsgId: null,
        chatLastReadAt: null,
        unreadWhileScrolled: 0,
        selectionMode: false,
        selectedMsgIds: new Set<number>(),
        renderMetrics: {},
      };
      const domStub = {
        messagesEl: {
          scrollHeight: 100,
          scrollTop: 0,
          clientHeight: 100,
          innerHTML: '',
          querySelectorAll: () => [],
          querySelector: () => null,
          appendChild: () => {},
          addEventListener: () => {},
        },
      };
      const prevDoc = (globalThis as Record<string, unknown>).document;
      (globalThis as Record<string, unknown>).document = {
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        createElement: () => ({
          className: '',
          dataset: {},
          setAttribute: () => {},
          appendChild: () => {},
        }),
      };

      try {
        const apiClient = async (urlPath: string, opts?: RequestInit) => {
          const r = await fetch(`${baseUrl}${urlPath}`, { ...opts, headers: bobHeaders });
          return r.json();
        };
        const feed = createFeedController({
          state,
          dom: domStub,
          api: apiClient,
          fetchAvatarUrl: async () => '',
          buildMessageElement: (m: { id: number }) => ({ dataset: {}, id: m.id }),
          actions: { renderChatList: () => {}, selectChat: async () => {}, loadChats: () => {} },
          openModal: () => {},
          closeModal: () => {},
          showToast: () => {},
        });

        const addedFirst = await feed.syncChatDelta();
        assert.equal(addedFirst, 3);
        assert.equal(state.loadedMessages.length, 4);
        assert.deepEqual(
          state.loadedMessages.map((m) => m.body),
          ['Initial #1', 'Missed A', 'Missed B', 'Missed C']
        );

        // Calling syncChatDelta again produces 0 duplicates
        const addedSecond = await feed.syncChatDelta();
        assert.equal(addedSecond, 0);
        assert.equal(state.loadedMessages.length, 4);
      } finally {
        if (prevDoc === undefined) {
          delete (globalThis as Record<string, unknown>).document;
        } else {
          (globalThis as Record<string, unknown>).document = prevDoc;
        }
      }

      // Exercise client realtime.js deduplication & replay_gap trigger with fake WebSocket
      const dispatched: Array<Record<string, unknown>> = [];
      let gapTriggered = 0;
      const fakeSockets: Array<{
        url: string;
        readyState: number;
        onopen?: () => void;
        onmessage?: (e: { data: string }) => void;
        onclose?: (e: { code: number }) => void;
        close: () => void;
        send: () => void;
      }> = [];
      const prevWebSocket = globalThis.WebSocket;
      const prevLocation = (globalThis as Record<string, unknown>).location;
      const prevFetch = globalThis.fetch;

      (globalThis as Record<string, unknown>).location = { protocol: 'http:', host: '127.0.0.1:3000' };
      globalThis.WebSocket = class MockWs {
        static OPEN = 1;
        readyState = 1;
        url: string;
        onopen?: () => void;
        onmessage?: (e: { data: string }) => void;
        onclose?: (e: { code: number }) => void;
        constructor(url: string) {
          this.url = url;
          fakeSockets.push(this);
        }
        close() {
          this.readyState = 3;
        }
        send() {}
      } as unknown as typeof WebSocket;

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ticket: 'test_ticket_1' }), { status: 200 })) as typeof fetch;

      try {
        const client = createRealtimeClient({
          getToken: () => 'tok',
          hasActiveSession: () => true,
          onStatusChange: () => {},
          onEvent: (evt: Record<string, unknown>) => dispatched.push(evt),
          onConnected: () => {},
          onReplayGap: () => {
            gapTriggered += 1;
          },
        });
        client.connect();
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(fakeSockets.length, 1);
        fakeSockets[0].onopen?.();
        fakeSockets[0].onmessage?.({
          data: JSON.stringify({
            event: 'connected',
            user_id: bob.id,
            transport: 'ws',
            instance_id: 'inst-A',
            latest_seq: 0,
            replayed_count: 0,
            replay_gap: false,
          }),
        });
        // Deliver seq=1 twice -> second must be deduplicated
        fakeSockets[0].onmessage?.({
          data: JSON.stringify({ event: 'new_message', seq: 1, instance_id: 'inst-A', message: { id: 10 } }),
        });
        fakeSockets[0].onmessage?.({
          data: JSON.stringify({ event: 'new_message', seq: 1, instance_id: 'inst-A', message: { id: 10 } }),
        });
        assert.equal(dispatched.length, 1);

        // Reconnect and check URL carries since_seq=1&instance_id=inst-A + triggers onReplayGap when replay_gap=true
        client.reconnectNow();
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(fakeSockets.length, 2);
        assert.ok(fakeSockets[1].url.includes('since_seq=1'));
        assert.ok(fakeSockets[1].url.includes('instance_id=inst-A'));
        fakeSockets[1].onmessage?.({
          data: JSON.stringify({
            event: 'connected',
            user_id: bob.id,
            transport: 'ws',
            instance_id: 'inst-B',
            latest_seq: 0,
            replayed_count: 0,
            replay_gap: true,
          }),
        });
        assert.equal(gapTriggered, 1);
        client.disconnect();
      } finally {
        globalThis.WebSocket = prevWebSocket;
        globalThis.fetch = prevFetch;
        if (prevLocation === undefined) delete (globalThis as Record<string, unknown>).location;
        else (globalThis as Record<string, unknown>).location = prevLocation;
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('enforces WS/SSE backpressure thresholds (drops typing above 64KB, closes slow consumer above 512KB)', () => {
    assert.equal(evaluateBackpressure(1024, true, WS_TYPING_BACKPRESSURE_BYTES, WS_MAX_BUFFERED_BYTES), 'send');
    assert.equal(
      evaluateBackpressure(WS_TYPING_BACKPRESSURE_BYTES + 1, true, WS_TYPING_BACKPRESSURE_BYTES, WS_MAX_BUFFERED_BYTES),
      'drop_typing'
    );
    assert.equal(
      evaluateBackpressure(WS_MAX_BUFFERED_BYTES, false, WS_TYPING_BACKPRESSURE_BYTES, WS_MAX_BUFFERED_BYTES),
      'send'
    );
    assert.equal(
      evaluateBackpressure(WS_MAX_BUFFERED_BYTES + 1, false, WS_TYPING_BACKPRESSURE_BYTES, WS_MAX_BUFFERED_BYTES),
      'close_slow'
    );
    assert.equal(
      evaluateBackpressure(SSE_TYPING_BACKPRESSURE_BYTES + 10, true, SSE_TYPING_BACKPRESSURE_BYTES, SSE_MAX_BUFFERED_BYTES),
      'drop_typing'
    );
    assert.equal(
      evaluateBackpressure(SSE_MAX_BUFFERED_BYTES + 10, false, SSE_TYPING_BACKPRESSURE_BYTES, SSE_MAX_BUFFERED_BYTES),
      'close_slow'
    );
  });

  it('maintains O(1) secondary indexes for notifications, pollVotes, groupMembers, auditLog, presence, and activeMessagesCount at scale', () => {
    const now = nowIso();
    // 5,000 notifications across 200 users
    for (let i = 1; i <= 5000; i += 1) {
      addNotification({
        id: i,
        user_id: (i % 200) + 1,
        type: 'mention',
        chat_id: 1,
        message_id: i,
        text: `Notice #${i}`,
        is_read: i % 3 === 0 ? 1 : 0,
        created_at: now,
      });
    }
    const u42 = getUserNotifications(42);
    assert.equal(u42.length, 25);
    const prevUnread = getUnreadNotificationCount(42);
    markNotificationReadInStore(u42.find((n) => n.is_read === 0)!);
    assert.equal(getUnreadNotificationCount(42), prevUnread - 1);

    // 2,000 poll votes across 1,000 users
    addPoll({
      id: 1,
      chat_id: 1,
      message_id: 1,
      creator_id: 1,
      question: 'Scale poll?',
      options: [{ id: 1, text: 'Yes' }, { id: 2, text: 'No' }],
      allows_multiple: false,
      is_closed: false,
      created_at: now,
      closed_at: null,
    });
    for (let u = 1; u <= 1000; u += 1) {
      setPollVotesForUser(1, u, [(u % 2) + 1]);
    }
    assert.equal(getPollUserVotes(1, 777).length, 1);
    setPollVotesForUser(1, 777, []);
    assert.equal(getPollUserVotes(1, 777).length, 0);

    // Group memberships
    for (let u = 1; u <= 300; u += 1) {
      addGroupMemberRecord({ group_id: 10, user_id: u, joined_at: now });
    }
    assert.equal(getGroupMemberCount(10), 300);
    assert.equal(isGroupMember(10, 150), true);
    removeGroupMemberRecord(10, 150);
    assert.equal(getGroupMemberCount(10), 299);
    assert.equal(isGroupMember(10, 150), false);

    // Audit log eviction & O(1) user index
    for (let i = 1; i <= 5050; i += 1) {
      logAction((i % 50) + 1, 'scale_op', `n=${i}`);
    }
    assert.equal(db.auditLog.length, 5000);
    const userAudit = recentAudit(10, 5);
    assert.equal(userAudit.length, 10);
    assert.ok(userAudit[0].id > userAudit[1].id);

    // Messages active count + presence index + rebuildIndexes parity
    for (let i = 1; i <= 1000; i += 1) {
      addMessage({
        id: i,
        chat_id: 1,
        sender_id: 1,
        body: `M${i}`,
        msg_type: 'text',
        file_id: null,
        reply_to: null,
        created_at: now,
        edited_at: null,
        read_at: null,
        delivered_at: now,
        is_deleted: 0,
        deleted_by: null,
      });
    }
    assert.equal(db.activeMessagesCount, 1000);
    setMessageDeletedFlag(db.messages.get(1)!, 1);
    assert.equal(db.activeMessagesCount, 999);

    setPresenceRecord(1, true, now);
    setPresenceRecord(2, true, now);
    setPresenceRecord(1, false, now);
    assert.equal(db.onlineUserIds.size, 1);

    rebuildIndexes();
    assert.equal(db.activeMessagesCount, 999);
    assert.equal(db.onlineUserIds.size, 1);
    assert.equal(getGroupMemberCount(10), 299);
  });
});
