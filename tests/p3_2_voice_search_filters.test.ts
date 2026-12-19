import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { db, resetStore } from '../src/store.ts';

let server: http.Server;
let baseUrl = '';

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

describe('P3-2: Voice Waveform/Speed & Search Filters', () => {
  before(async () => {
    resetStore();
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('filters chat search results by type (links/voice), sender_id, and date range without cache collisions', async () => {
    const alice = await registerAndLogin('filter_alice');
    const bob = await registerAndLogin('filter_bob');

    const chatRes = await req('/chats', {
      method: 'POST',
      token: alice.token,
      body: { title: 'Filter Room', kind: 'group' },
    });
    assert.equal(chatRes.status, 200);
    const chatId = chatRes.data.id as number;
    await req(`/chats/${chatId}/members`, {
      method: 'POST',
      token: alice.token,
      body: { user_id: bob.userId },
    });

    await req(`/chats/${chatId}/messages`, {
      method: 'POST',
      token: alice.token,
      body: { body: 'Посмотрите документацию https://example.com/docs' },
    });
    const mBob = await req(`/chats/${chatId}/messages`, {
      method: 'POST',
      token: bob.token,
      body: { body: 'Обычное сообщение от Боба' },
    });
    assert.equal(mBob.status, 200);

    const bobRec = db.messages.get(mBob.data.id as number);
    assert.ok(bobRec);
    bobRec.created_at = '2024-01-15T12:00:00.000Z';

    const byLink = await req(`/chats/${chatId}/messages/search?type=links`, { token: alice.token });
    assert.equal(byLink.status, 200);
    assert.equal(byLink.data.messages.length, 1);
    assert.match(byLink.data.messages[0].body, /example\.com/);

    const bySender = await req(`/chats/${chatId}/messages/search?sender_id=${bob.userId}`, { token: alice.token });
    assert.equal(bySender.status, 200);
    assert.equal(bySender.data.messages.length, 1);
    assert.equal(bySender.data.messages[0].sender_id, bob.userId);

    const byDate = await req(`/chats/${chatId}/messages/search?date_from=2024-01-01&date_to=2024-01-31`, { token: alice.token });
    assert.equal(byDate.status, 200);
    assert.equal(byDate.data.messages.length, 1);
    assert.equal(byDate.data.messages[0].id, mBob.data.id);

    const byVoiceEmpty = await req(`/chats/${chatId}/messages/search?type=voice`, { token: alice.token });
    assert.equal(byVoiceEmpty.status, 200);
    assert.equal(byVoiceEmpty.data.messages.length, 0);

    const allCombined = await req(`/chats/${chatId}/messages/search?q=сообщение&sender_id=${bob.userId}`, { token: alice.token });
    assert.equal(allCombined.status, 200);
    assert.equal(allCombined.data.messages.length, 1);
  });

  it('builds deterministic voice waveform bars and ships 1x/1.5x/2x speed controls', async () => {
    const voice = await import('../frontend/voice.js') as {
      buildVoiceWaveformBars: (seed: number, count?: number) => number[];
    };
    const b1 = voice.buildVoiceWaveformBars(42, 22);
    const b2 = voice.buildVoiceWaveformBars(42, 22);
    const b3 = voice.buildVoiceWaveformBars(99, 22);
    assert.deepEqual(b1, b2);
    assert.notDeepEqual(b1, b3);
    assert.equal(b1.length, 22);
    for (const h of b1) {
      assert.ok(h >= 22 && h <= 96, `unexpected bar height ${h}`);
    }

    const src = fs.readFileSync(path.join(process.cwd(), 'frontend', 'voice.js'), 'utf8');
    assert.ok(src.includes('const VOICE_SPEEDS = [1, 1.5, 2]'));
    assert.ok(src.includes('voice-speed-btn'));
    assert.ok(src.includes('voice-waveform'));

    const css = fs.readFileSync(path.join(process.cwd(), 'frontend', 'styles.css'), 'utf8');
    assert.ok(css.includes('.voice-waveform'));
    assert.ok(css.includes('.voice-speed-btn'));
    assert.ok(css.includes('.search-bar-filters'));
  });
});
