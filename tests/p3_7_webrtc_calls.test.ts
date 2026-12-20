import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { createApp } from '../server.ts';
import { parseConfiguredIceServers, resetCallRoomsForTests } from '../src/calls.ts';
import { resetStore } from '../src/store.ts';
import { attachWebSocket, resetRealtimeStateForTests } from '../src/ws.ts';

let server: http.Server;
let baseUrl = '';
let wsUrl = '';

async function req(
  urlPath: string,
  options: { method?: string; token?: string; body?: unknown } = {}
) {
  const headers: Record<string, string> = {};
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function registerAndLogin(username: string) {
  await req('/auth/register', { method: 'POST', body: { username, password: 'Password123!' } });
  const login = await req('/auth/login', { method: 'POST', body: { username, password: 'Password123!' } });
  assert.equal(login.status, 200);
  return { token: login.data.token as string, userId: (login.data.user?.id ?? login.data.user_id) as number };
}

async function connectWs(token: string) {
  const ticketRes = await req('/auth/realtime-ticket', { method: 'POST', token });
  assert.equal(ticketRes.status, 200);
  const ticket = ticketRes.data.ticket as string;
  const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
  const events: Array<Record<string, unknown>> = [];
  await new Promise<void>((resolve, reject) => {
    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
      events.push(parsed);
      if (parsed.event === 'connected') resolve();
    });
    ws.on('error', reject);
  });

  const waitFor = (predicate: (e: Record<string, unknown>) => boolean, timeoutMs = 3000) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const existing = events.find(predicate);
      if (existing) {
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WS event')), timeoutMs);
      const onMsg = (raw: Buffer) => {
        const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (predicate(parsed)) {
          clearTimeout(timer);
          ws.off('message', onMsg);
          resolve(parsed);
        }
      };
      ws.on('message', onMsg);
    });

  return { ws, events, waitFor };
}

describe('P3-7: WebRTC Calls & Signaling', () => {
  before(async () => {
    resetStore();
    resetCallRoomsForTests();
    resetRealtimeStateForTests();
    const app = createApp();
    server = http.createServer(app);
    attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
  });

  after(async () => {
    resetCallRoomsForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('validates ICE server configuration and serves /calls/config safely', async () => {
    const alice = await registerAndLogin('call_cfg_alice');
    assert.equal((await req('/calls/config')).status, 401);

    const cfgRes = await req('/calls/config', { token: alice.token });
    assert.equal(cfgRes.status, 200);
    assert.ok(Array.isArray(cfgRes.data.ice_servers));
    assert.ok(cfgRes.data.ice_servers.length >= 1);

    const parsed = parseConfiguredIceServers(
      JSON.stringify([
        { urls: 'https://invalid.example.com' },
        { urls: 'turn:turn.example.com:3478', username: 'u', credential: 'p' },
      ])
    );
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].urls, 'turn:turn.example.com:3478');
  });

  it('coordinates call rooms, relays WebRTC SDP/ICE signals with ACL, and cleans up on disconnect', async () => {
    const alice = await registerAndLogin('call_alice');
    const bob = await registerAndLogin('call_bob');
    const eve = await registerAndLogin('call_eve');

    const chatRes = await req('/chats', {
      method: 'POST',
      token: alice.token,
      body: { title: 'Daily Standup', kind: 'group' },
    });
    assert.equal(chatRes.status, 200);
    const chatId = chatRes.data.id as number;
    await req(`/chats/${chatId}/members`, { method: 'POST', token: alice.token, body: { user_id: bob.userId } });

    const wsAlice = await connectWs(alice.token);
    const wsBob = await connectWs(bob.token);
    const wsEve = await connectWs(eve.token);

    try {
      // Outsider blocked from joining call & reading call state
      assert.equal((await req(`/chats/${chatId}/call`, { token: eve.token })).status, 403);
      wsEve.ws.send(JSON.stringify({ event: 'call_join', chat_id: chatId, mode: 'video' }));
      const eveErr = await wsEve.waitFor((e) => e.event === 'error');
      assert.ok(String(eveErr.detail || '').includes('запрещен'));

      // Alice starts video call; Bob receives incoming notification
      wsAlice.ws.send(JSON.stringify({ event: 'call_join', chat_id: chatId, mode: 'video', audio: true, video: true }));
      const incoming = await wsBob.waitFor((e) => e.event === 'call_incoming' && Number(e.chat_id) === chatId);
      assert.equal(incoming.mode, 'video');

      // Active call endpoint reflects room for members only
      const activeAlice = await req('/calls/active', { token: alice.token });
      const activeEve = await req('/calls/active', { token: eve.token });
      assert.equal(activeAlice.data.calls.length, 1);
      assert.equal(activeEve.data.calls.length, 0);

      // Bob joins call
      wsBob.ws.send(JSON.stringify({ event: 'call_join', chat_id: chatId, mode: 'video', audio: true, video: false }));
      const joined = await wsAlice.waitFor((e) => e.event === 'call_participant_joined' && Number(e.chat_id) === chatId);
      assert.equal((joined.participant as { user_id: number }).user_id, bob.userId);

      // Alice sends offer -> Bob receives it
      wsAlice.ws.send(
        JSON.stringify({
          event: 'call_signal',
          chat_id: chatId,
          to_user_id: bob.userId,
          signal_type: 'offer',
          payload: { type: 'offer', sdp: 'v=0\r\n' },
        })
      );
      const offerEvt = await wsBob.waitFor(
        (e) => e.event === 'call_signal' && e.signal_type === 'offer' && Number(e.from_user_id) === alice.userId
      );
      assert.deepEqual(offerEvt.payload, { type: 'offer', sdp: 'v=0\r\n' });

      // Media state update (screen share on)
      wsAlice.ws.send(JSON.stringify({ event: 'call_media_state', chat_id: chatId, screen: true }));
      const updated = await wsBob.waitFor(
        (e) =>
          e.event === 'call_state' &&
          Number(e.chat_id) === chatId &&
          Array.isArray(e.participants) &&
          (e.participants as Array<{ user_id: number; screen: boolean }>).some(
            (p) => p.user_id === alice.userId && p.screen === true
          )
      );
      assert.equal(updated.active, true);

      // Disconnect cleanup: Bob closes socket abruptly -> Alice receives call_participant_left
      wsBob.ws.close();
      const leftEvt = await wsAlice.waitFor(
        (e) => e.event === 'call_participant_left' && Number(e.user_id) === bob.userId
      );
      assert.equal(leftEvt.reason, 'disconnected');

      // Alice leaves -> call ends cleanly
      wsAlice.ws.send(JSON.stringify({ event: 'call_leave', chat_id: chatId }));
      const endedEvt = await wsAlice.waitFor((e) => e.event === 'call_ended' && Number(e.chat_id) === chatId);
      assert.equal(endedEvt.chat_id, chatId);
      assert.equal((await req(`/chats/${chatId}/call`, { token: alice.token })).data.active, false);
    } finally {
      wsAlice.ws.close();
      wsBob.ws.close();
      wsEve.ws.close();
    }
  });

  it('exports frontend call helpers and registers /calls.js in SW v22+', async () => {
    const callsMod = await import('../frontend/calls.js');
    assert.equal(callsMod.formatCallDuration(0), '00:00');
    assert.equal(callsMod.formatCallDuration(65), '01:05');
    assert.equal(callsMod.formatCallDuration(3723), '1:02:03');
    assert.ok(callsMod.normalizeIceServers(null).length >= 1);

    const sw = fs.readFileSync(path.join(process.cwd(), 'frontend', 'sw.js'), 'utf8');
    assert.match(sw, /const CACHE_NAME = 'krug-shell-v(2[2-9]|[3-9]\d)'/);
    assert.ok(sw.includes("'/calls.js'"));
  });
});
