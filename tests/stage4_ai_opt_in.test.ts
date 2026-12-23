import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

let server: http.Server;
let baseUrl = '';
let db: any;
let resetStore: () => void;
let resetAiForTests: () => void;
let setAiRunnerForTests: (runner: any) => void;
let resetE2eeForTests: () => void;
let resetWikiForTests: () => void;
let storeUploadedBuffer: (
  userId: number,
  originalName: string,
  mimeType: string,
  data: Buffer,
  chatId: number | null
) => Promise<any>;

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

describe('Stage 4 Opt-in AI: Summaries, ACL-Scoped Semantic Search, Transcription & Translation', () => {
  before(async () => {
    process.env.KRUG_SKIP_AUTO_LISTEN = '1';
    delete process.env.SQL_HOST;
    delete process.env.SQL_USER;
    delete process.env.SQL_PASSWORD;
    delete process.env.SQL_DB_NAME;
    delete process.env.KRUG_REDIS_URL;
    delete process.env.GEMINI_API_KEY;

    const serverMod = await import('../server.ts');
    ({ db, resetStore } = await import('../src/store.ts'));
    ({ resetAiForTests, setAiRunnerForTests } = await import('../src/ai.ts'));
    ({ resetE2eeForTests } = await import('../src/e2ee.ts'));
    ({ resetWikiForTests } = await import('../src/wiki.ts'));
    ({ storeUploadedBuffer } = await import('../src/fileService.ts'));

    resetStore();
    resetAiForTests();
    resetE2eeForTests();
    resetWikiForTests();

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
    resetAiForTests();
    resetE2eeForTests();
    resetWikiForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('keeps AI strictly opt-in, enforces chat/workspace ACL and E2EE exclusion, and handles missing keys honestly', async () => {
    const admin = await registerUser('ai_admin');
    db.users.get(admin.userId).role = 'admin';
    const alice = await registerUser('ai_alice');
    const bob = await registerUser('ai_bob');

    // Create chats & wiki pages
    const chatA = await req('POST', '/chats', { token: alice.token, body: { kind: 'group', title: 'Alice Team', member_ids: [] } });
    const chatAId = chatA.json.id;
    const chatB = await req('POST', '/chats', { token: bob.token, body: { kind: 'group', title: 'Bob Secret', member_ids: [] } });
    const chatBId = chatB.json.id;

    const mRoot = await req('POST', `/chats/${chatAId}/messages`, {
      token: alice.token,
      body: { body: 'Обсуждаем квартальный релиз и дедлайны' },
    });
    await req('POST', `/chats/${chatAId}/messages`, {
      token: alice.token,
      body: { body: 'Готовим документацию к пятнице', reply_to: mRoot.json.id },
    });
    await req('POST', `/chats/${chatBId}/messages`, {
      token: bob.token,
      body: { body: 'Секретный пароль квартального бюджета 998877' },
    });

    const wsA = await req('POST', '/workspaces', { token: alice.token, body: { name: 'Alice WS', color: '#2563eb' } });
    const wsB = await req('POST', '/workspaces', { token: bob.token, body: { name: 'Bob WS', color: '#dc2626' } });
    await req('POST', `/workspaces/${wsA.json.workspace.id}/wiki`, {
      token: alice.token,
      body: { title: 'Релизный план', content: 'Чеклист перед запуском новой версии' },
    });
    await req('POST', `/workspaces/${wsB.json.workspace.id}/wiki`, {
      token: bob.token,
      body: { title: 'Секрет Bob', content: 'Закрытая смета Bob Corp' },
    });

    // 1. Default state: strictly disabled
    const st0 = await req('GET', '/ai/status', { token: alice.token });
    assert.equal(st0.status, 200);
    assert.equal(st0.json.policy.enabled, false);
    assert.equal(st0.json.user_opt_in, false);
    assert.equal(st0.json.api_configured, false);

    // 2. Calling AI endpoints before opt-in returns 403
    assert.equal((await req('POST', `/ai/chats/${chatAId}/summary`, { token: alice.token, body: { mode: 'daily' } })).status, 403);
    assert.equal((await req('POST', '/ai/search', { token: alice.token, body: { query: 'релиз' } })).status, 403);

    // 3. Non-admin cannot change policy
    assert.equal((await req('PUT', '/ai/admin/policy', { token: alice.token, body: { enabled: true } })).status, 403);

    // 4. Admin enables all AI features, but Alice hasn't opted in yet -> still 403
    const pol = await req('PUT', '/ai/admin/policy', {
      token: admin.token,
      body: {
        enabled: true,
        summaries_enabled: true,
        semantic_search_enabled: true,
        transcription_enabled: true,
        translation_enabled: true,
      },
    });
    assert.equal(pol.status, 200);
    assert.equal((await req('POST', `/ai/chats/${chatAId}/summary`, { token: alice.token, body: { mode: 'daily' } })).status, 403);

    // 5. Alice opts in, but no GEMINI_API_KEY -> honest 503 (never faked)
    assert.equal((await req('PUT', '/ai/consent', { token: alice.token, body: { opt_in: true } })).status, 200);
    assert.equal((await req('PUT', '/ai/consent', { token: bob.token, body: { opt_in: true } })).status, 200);
    assert.equal((await req('POST', `/ai/chats/${chatAId}/summary`, { token: alice.token, body: { mode: 'daily' } })).status, 503);

    // 6. Inject deterministic test runner to verify ACL isolation, E2EE exclusion, and all 4 flows
    const seenEmbedTexts: string[] = [];
    setAiRunnerForTests({
      async generateText({ input }: { input: string }) {
        if (input.includes('треда')) return 'Краткая сводка треда: релиз и документация.';
        if (input.includes('сообщений в чате')) return 'Дневная сводка: квартальный релиз.';
        return `TRANSLATED:${input}`;
      },
      async embedTexts({ texts }: { texts: string[] }) {
        seenEmbedTexts.push(...texts);
        return texts.map((t) => {
          const lower = t.toLowerCase();
          return [lower.includes('релиз') ? 1 : 0.1, lower.includes('чек') ? 0.9 : 0.2];
        });
      },
      async transcribeAudio({ base64Data }: { base64Data: string }) {
        const decoded = Buffer.from(base64Data, 'base64');
        assert.equal(decoded.subarray(0, 4).toString('ascii'), 'RIFF');
        assert.equal(decoded.subarray(8, 12).toString('ascii'), 'WAVE');
        return 'Привет, это тестовая расшифровка голосового';
      },
    });

    // Summaries (daily & thread) + cross-chat ACL
    const sumDaily = await req('POST', `/ai/chats/${chatAId}/summary`, { token: alice.token, body: { mode: 'daily' } });
    assert.equal(sumDaily.status, 200);
    assert.equal(sumDaily.json.message_count, 2);
    assert.match(sumDaily.json.summary, /квартальный релиз/i);

    const sumThread = await req('POST', `/ai/chats/${chatAId}/summary`, {
      token: alice.token,
      body: { mode: 'thread', parent_id: mRoot.json.id },
    });
    assert.equal(sumThread.status, 200);
    assert.equal(sumThread.json.message_count, 2);
    assert.equal((await req('POST', `/ai/chats/${chatAId}/summary`, { token: bob.token, body: { mode: 'daily' } })).status, 403);

    // Semantic search strictly isolates Bob's chat & Bob's wiki BEFORE embedding
    const searchRes = await req('POST', '/ai/search', { token: alice.token, body: { query: 'релиз', limit: 5 } });
    assert.equal(searchRes.status, 200);
    assert.ok(searchRes.json.results.some((r: any) => r.kind === 'message' && r.chat_id === chatAId));
    assert.ok(searchRes.json.results.some((r: any) => r.kind === 'wiki' && r.workspace_id === wsA.json.workspace.id));
    assert.ok(!seenEmbedTexts.some((t) => t.includes('998877') || t.includes('Bob Corp')));

    // Translation + unsupported lang + ACL
    const tr = await req('POST', `/ai/messages/${mRoot.json.id}/translate`, { token: alice.token, body: { target_lang: 'en' } });
    assert.equal(tr.status, 200);
    assert.match(tr.json.translation, /^TRANSLATED:/);
    assert.equal((await req('POST', `/ai/messages/${mRoot.json.id}/translate`, { token: bob.token, body: { target_lang: 'en' } })).status, 403);
    assert.equal((await req('POST', `/ai/messages/${mRoot.json.id}/translate`, { token: alice.token, body: { target_lang: 'xx' } })).status, 400);

    // Voice transcription decrypts server-stored audio and checks ACL
    const wavHeader = Buffer.from('524946462400000057415645666d74201000000001000100401f0000803e0000020010006461746100000000', 'hex');
    const storedAudio = await storeUploadedBuffer(alice.userId, 'voice.wav', 'audio/wav', wavHeader, chatAId);
    const voiceMsgId = ++db.seq.message;
    const voiceMsg = {
      id: voiceMsgId,
      chat_id: chatAId,
      sender_id: alice.userId,
      body: '',
      msg_type: 'voice',
      file_id: storedAudio.id,
      reply_to: null,
      created_at: new Date().toISOString(),
      edited_at: null,
      read_at: null,
      delivered_at: null,
      is_deleted: 0,
      deleted_by: null,
    };
    db.messages.set(voiceMsgId, voiceMsg);
    const listA = db.messagesByChat.get(chatAId) || [];
    listA.push(voiceMsg);
    db.messagesByChat.set(chatAId, listA);

    const trn = await req('POST', `/ai/messages/${voiceMsgId}/transcribe`, { token: alice.token });
    assert.equal(trn.status, 200);
    assert.match(trn.json.transcript, /расшифровка голосового/i);
    assert.equal((await req('POST', `/ai/messages/${voiceMsgId}/transcribe`, { token: bob.token })).status, 403);

    // E2EE chat MUST be blocked from AI summary & translation
    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubJwk = publicKey.export({ format: 'jwk' });
    await req('POST', '/e2ee/devices', { token: alice.token, body: { device_name: 'Alice Dev', public_key_jwk: pubJwk } });
    const e2eeChat = await req('POST', '/chats', { token: alice.token, body: { kind: 'group', title: 'E2EE Room', member_ids: [] } });
    const e2eeChatId = e2eeChat.json.id;
    assert.equal((await req('POST', `/e2ee/chats/${e2eeChatId}/enable`, { token: alice.token })).status, 200);
    const e2eeMsg = await req('POST', `/e2ee/chats/${e2eeChatId}/messages`, {
      token: alice.token,
      body: {
        envelope: {
          v: 1,
          alg: 'AES-GCM',
          iv: Buffer.from('123456789012').toString('base64'),
          ct: Buffer.from('encrypted-secret-message-payload').toString('base64'),
        },
      },
    });
    assert.equal(e2eeMsg.status, 200);
    assert.equal((await req('POST', `/ai/chats/${e2eeChatId}/summary`, { token: alice.token, body: { mode: 'daily' } })).status, 400);
    assert.equal((await req('POST', `/ai/messages/${e2eeMsg.json.id}/translate`, { token: alice.token, body: { target_lang: 'en' } })).status, 400);

    // SW v30 caches ai-modals.js and UI contains no API key inputs
    const sw = fs.readFileSync(path.join(process.cwd(), 'frontend', 'sw.js'), 'utf8');
    assert.match(sw, /const CACHE_NAME = 'krug-shell-v(3\d|[4-9]\d)'/);
    assert.ok(sw.includes("'/modals/ai-modals.js'"));
    const aiModalSrc = fs.readFileSync(path.join(process.cwd(), 'frontend', 'modals', 'ai-modals.js'), 'utf8');
    assert.ok(!/GEMINI_API_KEY|apiKey/i.test(aiModalSrc));
  });
});
