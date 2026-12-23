import zlib from 'node:zlib';
import { Router, type Response } from 'express';
import { GoogleGenAI } from '@google/genai';
import { getClientIp, requireAdmin, requireUser, type AuthenticatedRequest } from './auth.ts';
import { isSystemAdmin } from './chatService.ts';
import { fetchChatAndMembersFromDb, isChatMemberOrAdminFromDb, isDbPersistenceActive, listUserChatIdsFromDb } from './db/repository.ts';
import { isChatE2eeEnabled } from './e2ee.ts';
import { decryptBuffer } from './fileService.ts';
import { logAction } from './logging.ts';
import { getEncryptedObject, getStorageDriver } from './storage.ts';
import { db, getChatMessages, getUserChatIds, isChatMember, nowIso, type MessageRecord } from './store.ts';
import { listAccessibleWikiPagesForUser } from './wiki.ts';

export const aiRouter = Router();

export type AiFeatureKey = 'summaries' | 'semantic_search' | 'transcription' | 'translation';

export interface AiPolicy {
  enabled: boolean;
  summaries_enabled: boolean;
  semantic_search_enabled: boolean;
  transcription_enabled: boolean;
  translation_enabled: boolean;
  updated_at: string | null;
  updated_by: number | null;
}

export interface AiRunner {
  generateText(params: { model: string; input: string; systemInstruction: string }): Promise<string>;
  embedTexts(params: { model: string; texts: string[] }): Promise<number[][]>;
  transcribeAudio(params: { model: string; base64Data: string; mimeType: string; prompt: string }): Promise<string>;
}

const DEFAULT_TEXT_MODEL = 'gemini-helium';
const DEFAULT_EMBED_MODEL = 'gemini-embedding-2';
const DEFAULT_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const MAX_SUMMARY_MESSAGES = 120;
const MAX_SEARCH_MSG_CANDIDATES = 80;
const MAX_SEARCH_WIKI_CANDIDATES = 40;
const ALLOWED_LANGS: Record<string, string> = {
  ru: 'русский',
  en: 'английский',
  de: 'немецкий',
  fr: 'французский',
  es: 'испанский',
  uk: 'украинский',
  zh: 'китайский',
  ja: 'японский',
  tr: 'турецкий',
};

let aiPolicy: AiPolicy = {
  enabled: false,
  summaries_enabled: false,
  semantic_search_enabled: false,
  transcription_enabled: false,
  translation_enabled: false,
  updated_at: null,
  updated_by: null,
};

const userAiOptIn = new Map<number, boolean>();
let cachedAiKey = '';
let sharedAiClient: GoogleGenAI | null = null;
let sharedAudioAiClient: GoogleGenAI | null = null;
let runnerOverrideForTests: AiRunner | null = null;

function getConfiguredApiKey(): string {
  return String(process.env.GEMINI_API_KEY || '').trim();
}

function getSharedClients(): { ai: GoogleGenAI; audioAi: GoogleGenAI } {
  const apiKey = getConfiguredApiKey();
  if (!apiKey) {
    throw new AiUnavailableError('AI-сервис не настроен на сервере (отсутствует ключ API)', 503);
  }
  if (apiKey !== cachedAiKey || !sharedAiClient || !sharedAudioAiClient) {
    cachedAiKey = apiKey;
    sharedAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    // Audio transcription requires v1beta (SDK >= 3.0 defaults to v1).
    sharedAudioAiClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return { ai: sharedAiClient, audioAi: sharedAudioAiClient };
}

class AiUnavailableError extends Error {
  status: number;
  constructor(message: string, status = 503) {
    super(message);
    this.status = status;
  }
}

const defaultRunner: AiRunner = {
  async generateText({ model, input, systemInstruction }) {
    const { ai } = getSharedClients();
    const interaction = await ai.interactions.create({
      model,
      input,
      system_instruction: systemInstruction,
      store: false,
    });
    const text = interaction.output_text?.trim();
    if (!text) {
      throw new AiUnavailableError('Модель не вернула текстовый ответ', 502);
    }
    return text;
  },

  async embedTexts({ model, texts }) {
    const { ai } = getSharedClients();
    if (texts.length === 0) return [];
    const result = await ai.models.embedContent({
      model,
      contents: texts,
    });
    const embeddings = result.embeddings || [];
    if (embeddings.length !== texts.length) {
      throw new AiUnavailableError('Получено неполное число эмбеддингов от модели', 502);
    }
    return embeddings.map((e) => (Array.isArray(e.values) ? e.values : []));
  },

  async transcribeAudio({ model, base64Data, mimeType, prompt }) {
    const { audioAi } = getSharedClients();
    const interaction = await audioAi.interactions.create({
      model,
      input: [
        {
          type: 'audio',
          data: base64Data,
          mime_type: mimeType,
        },
        {
          type: 'text',
          text: prompt,
        },
      ],
      store: false,
    });
    const text = interaction.output_text?.trim();
    if (!text) {
      throw new AiUnavailableError('Не удалось получить расшифровку аудио', 502);
    }
    return text;
  },
};

function getRunner(): AiRunner {
  return runnerOverrideForTests || defaultRunner;
}

export function setAiRunnerForTests(runner: AiRunner | null): void {
  runnerOverrideForTests = runner;
}

export function resetAiForTests(): void {
  aiPolicy = {
    enabled: false,
    summaries_enabled: false,
    semantic_search_enabled: false,
    transcription_enabled: false,
    translation_enabled: false,
    updated_at: null,
    updated_by: null,
  };
  userAiOptIn.clear();
  runnerOverrideForTests = null;
}

function isApiConfigured(): boolean {
  return Boolean(runnerOverrideForTests || getConfiguredApiKey());
}

function isFeatureEnabled(feature: AiFeatureKey): boolean {
  if (!aiPolicy.enabled) return false;
  switch (feature) {
    case 'summaries':
      return aiPolicy.summaries_enabled;
    case 'semantic_search':
      return aiPolicy.semantic_search_enabled;
    case 'transcription':
      return aiPolicy.transcription_enabled;
    case 'translation':
      return aiPolicy.translation_enabled;
  }
}

function isE2eeProtected(msg: MessageRecord): boolean {
  return (
    msg.msg_type === 'e2ee' ||
    String(msg.body || '').startsWith('e2ee_v1:') ||
    isChatE2eeEnabled(msg.chat_id)
  );
}

async function hasLiveChatAccess(chatId: number, userId: number, sysAdmin: boolean): Promise<boolean> {
  if (isDbPersistenceActive()) {
    try {
      const loaded = await fetchChatAndMembersFromDb(chatId);
      if (!loaded) return false;
      const databaseAccess = await isChatMemberOrAdminFromDb(chatId, userId);
      return databaseAccess ?? (sysAdmin || isChatMember(chatId, userId));
    } catch {
      return false;
    }
  }
  return db.chats.has(chatId) && (sysAdmin || isChatMember(chatId, userId));
}

function checkAiAccess(req: AuthenticatedRequest, res: Response, feature: AiFeatureKey): boolean {
  const userId = req.userId!;
  if (!aiPolicy.enabled) {
    res.status(403).json({ detail: 'AI-функции отключены администратором (режим opt-in)' });
    return false;
  }
  if (!isFeatureEnabled(feature)) {
    res.status(403).json({ detail: 'Эта AI-функция отключена администратором' });
    return false;
  }
  if (userAiOptIn.get(userId) !== true) {
    res.status(403).json({ detail: 'Включите личное согласие на использование AI-функций' });
    return false;
  }
  if (!isApiConfigured()) {
    res.status(503).json({ detail: 'AI-сервис не настроен на сервере' });
    return false;
  }
  return true;
}

function mapAiError(err: unknown): { status: number; detail: string } {
  if (err instanceof AiUnavailableError) {
    return { status: err.status, detail: err.message };
  }
  const anyErr = err as { status?: number; code?: string | number; message?: string };
  const rawStatus = Number(anyErr?.status || anyErr?.code || 0);
  const msg = String(anyErr?.message || '');
  if (rawStatus === 429 || /RESOURCE_EXHAUSTED/i.test(msg)) {
    return { status: 429, detail: 'Превышен лимит запросов к AI-сервису. Попробуйте позже.' };
  }
  if (rawStatus === 403 || /PERMISSION_DENIED|API_KEY_INVALID/i.test(msg)) {
    return { status: 502, detail: 'Ошибка доступа к AI-сервису. Проверьте ключ API в настройках сервера.' };
  }
  if (rawStatus === 404 || /NOT_FOUND/i.test(msg)) {
    return { status: 502, detail: 'Выбранная AI-модель недоступна.' };
  }
  return { status: 502, detail: 'Ошибка при обращении к AI-сервису' };
}

function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    const x = Number(a[i] || 0);
    const y = Number(b[i] || 0);
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

function collectThreadMessages(chatId: number, parentId: number): MessageRecord[] {
  const all = getChatMessages(chatId).filter((m) => !m.is_deleted && !isE2eeProtected(m));
  const byId = new Map<number, MessageRecord>();
  for (const m of all) byId.set(m.id, m);
  if (!byId.has(parentId)) return [];
  const included = new Set<number>([parentId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const m of all) {
      if (m.reply_to && included.has(m.reply_to) && !included.has(m.id)) {
        included.add(m.id);
        changed = true;
      }
    }
  }
  return all.filter((m) => included.has(m.id)).slice(-MAX_SUMMARY_MESSAGES);
}

function formatMessagesForPrompt(messages: MessageRecord[]): string {
  return messages
    .map((m) => {
      const sender = db.users.get(m.sender_id);
      const label = sender?.display_name || sender?.username || `user_${m.sender_id}`;
      const body = String(m.body || '').replace(/\s+/g, ' ').trim().slice(0, 600);
      return `[${m.created_at}] ${label}: ${body}`;
    })
    .filter((line) => line.length > 0)
    .join('\n');
}

function getSafeSnippet(raw: string, maxLen = 220): string {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

aiRouter.get('/status', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  res.json({
    policy: { ...aiPolicy },
    user_opt_in: userAiOptIn.get(userId) === true,
    api_configured: isApiConfigured(),
    is_admin: isSystemAdmin(userId),
    supported_langs: Object.entries(ALLOWED_LANGS).map(([code, label]) => ({ code, label })),
  });
});

aiRouter.put('/admin/policy', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const body = req.body || {};
  const nextEnabled = body.enabled !== undefined ? Boolean(body.enabled) : aiPolicy.enabled;
  aiPolicy = {
    enabled: nextEnabled,
    summaries_enabled: body.summaries_enabled !== undefined ? Boolean(body.summaries_enabled) : aiPolicy.summaries_enabled,
    semantic_search_enabled:
      body.semantic_search_enabled !== undefined ? Boolean(body.semantic_search_enabled) : aiPolicy.semantic_search_enabled,
    transcription_enabled:
      body.transcription_enabled !== undefined ? Boolean(body.transcription_enabled) : aiPolicy.transcription_enabled,
    translation_enabled:
      body.translation_enabled !== undefined ? Boolean(body.translation_enabled) : aiPolicy.translation_enabled,
    updated_at: nowIso(),
    updated_by: userId,
  };
  logAction(
    userId,
    'ai_policy_updated',
    `enabled=${aiPolicy.enabled} sum=${aiPolicy.summaries_enabled} search=${aiPolicy.semantic_search_enabled} trn=${aiPolicy.transcription_enabled} tr=${aiPolicy.translation_enabled}`,
    getClientIp(req)
  );
  res.json({ policy: { ...aiPolicy } });
});

aiRouter.put('/consent', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const optIn = Boolean(req.body?.opt_in);
  userAiOptIn.set(userId, optIn);
  logAction(userId, 'ai_user_consent_updated', `opt_in=${optIn}`, getClientIp(req));
  res.json({ user_opt_in: optIn });
});

aiRouter.post('/chats/:chat_id/summary', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  if (!checkAiAccess(req, res, 'summaries')) return;
  const userId = req.userId!;
  const chatId = Number(req.params.chat_id);
  if (!Number.isInteger(chatId) || chatId <= 0 || !db.chats.has(chatId)) {
    res.status(404).json({ detail: 'Чат не найден' });
    return;
  }
  if (!(await hasLiveChatAccess(chatId, userId, isSystemAdmin(userId)))) {
    res.status(403).json({ detail: 'Нет доступа к этому чату' });
    return;
  }
  if (isChatE2eeEnabled(chatId)) {
    res.status(400).json({ detail: 'AI-сводки недоступны для E2EE-чатов' });
    return;
  }

  const mode = req.body?.mode === 'thread' ? 'thread' : 'daily';
  const parentId = Number(req.body?.parent_id || 0);
  let messages: MessageRecord[];
  if (mode === 'thread') {
    if (!Number.isInteger(parentId) || parentId <= 0) {
      res.status(400).json({ detail: 'Укажите идентификатор сообщения для сводки треда' });
      return;
    }
    messages = collectThreadMessages(chatId, parentId);
  } else {
    const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
    messages = getChatMessages(chatId)
      .filter((m) => !m.is_deleted && !isE2eeProtected(m) && String(m.body || '').trim().length > 0)
      .filter((m) => {
        const ts = Date.parse(m.created_at || '');
        return Number.isFinite(ts) && ts >= cutoffMs;
      })
      .slice(-MAX_SUMMARY_MESSAGES);
    if (messages.length === 0) {
      // Fallback to most recent messages if none were sent in the last 24h
      messages = getChatMessages(chatId)
        .filter((m) => !m.is_deleted && !isE2eeProtected(m) && String(m.body || '').trim().length > 0)
        .slice(-30);
    }
  }

  if (messages.length === 0) {
    res.status(400).json({ detail: 'Нет доступных текстовых сообщений для сводки' });
    return;
  }

  const transcript = formatMessagesForPrompt(messages);
  try {
    const summary = await getRunner().generateText({
      model: DEFAULT_TEXT_MODEL,
      systemInstruction:
        'Ты — ассистент корпоративного мессенджера. Составь краткое структурированное резюме на русском языке: ключевые темы, принятые решения и открытые задачи. Не придумывай факты, которых нет в переписке.',
      input:
        mode === 'thread'
          ? `Сделай краткую сводку этого треда:\n\n${transcript}`
          : `Сделай краткую сводку сообщений в чате:\n\n${transcript}`,
    });
    logAction(userId, 'ai_summary', `chat_id=${chatId} mode=${mode} messages=${messages.length}`, getClientIp(req));
    res.json({
      chat_id: chatId,
      mode,
      parent_id: mode === 'thread' ? parentId : null,
      message_count: messages.length,
      summary,
      generated_at: nowIso(),
    });
  } catch (err) {
    const mapped = mapAiError(err);
    res.status(mapped.status).json({ detail: mapped.detail });
  }
});

aiRouter.post('/search', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  if (!checkAiAccess(req, res, 'semantic_search')) return;
  const userId = req.userId!;
  const sysAdmin = isSystemAdmin(userId);
  const query = String(req.body?.query || '').trim().slice(0, 400);
  if (query.length < 2) {
    res.status(400).json({ detail: 'Введите поисковый запрос (от 2 символов)' });
    return;
  }
  const limit = Math.min(20, Math.max(1, Number(req.body?.limit || 10)));

  type SearchCandidate = {
    kind: 'message' | 'wiki';
    id: number;
    chat_id?: number;
    workspace_id?: number;
    title?: string;
    snippet: string;
    created_at?: string;
    embedText: string;
  };

  const candidates: SearchCandidate[] = [];

  // Strictly only chats where caller is a member (re-checked live in PostgreSQL when active)
  let memberChatIds: number[];
  try {
    const dbChatIds = await listUserChatIdsFromDb(userId);
    memberChatIds = dbChatIds ?? Array.from(getUserChatIds(userId));
  } catch {
    res.status(503).json({ detail: 'Не удалось проверить доступ к чатам' });
    return;
  }
  const msgPool: MessageRecord[] = [];
  for (const cid of memberChatIds) {
    if (isChatE2eeEnabled(cid)) continue;
    const msgs = getChatMessages(cid);
    for (let i = msgs.length - 1; i >= 0 && msgPool.length < MAX_SEARCH_MSG_CANDIDATES * 3; i--) {
      const m = msgs[i];
      if (!m || m.is_deleted || isE2eeProtected(m)) continue;
      if (String(m.body || '').trim().length < 3) continue;
      msgPool.push(m);
    }
  }
  msgPool
    .sort((a, b) => Date.parse(b.created_at || '') - Date.parse(a.created_at || ''))
    .slice(0, MAX_SEARCH_MSG_CANDIDATES)
    .forEach((m) => {
      const chat = db.chats.get(m.chat_id);
      const body = String(m.body || '').trim().slice(0, 600);
      candidates.push({
        kind: 'message',
        id: m.id,
        chat_id: m.chat_id,
        title: chat?.title || `Чат #${m.chat_id}`,
        snippet: getSafeSnippet(body),
        created_at: m.created_at,
        embedText: body,
      });
    });

  // Strictly only wiki pages in workspaces the caller can access
  const wikiPages = listAccessibleWikiPagesForUser(userId, sysAdmin)
    .sort((a, b) => Date.parse(b.updated_at || '') - Date.parse(a.updated_at || ''))
    .slice(0, MAX_SEARCH_WIKI_CANDIDATES);
  for (const p of wikiPages) {
    const content = `${p.title}\n${p.content || ''}`.trim().slice(0, 800);
    candidates.push({
      kind: 'wiki',
      id: p.id,
      workspace_id: p.workspace_id,
      title: p.title,
      snippet: getSafeSnippet(p.content || p.title),
      created_at: p.updated_at,
      embedText: content,
    });
  }

  if (candidates.length === 0) {
    res.json({ query, results: [], scanned: 0 });
    return;
  }

  try {
    const texts = [query, ...candidates.map((c) => c.embedText)];
    const vectors = await getRunner().embedTexts({ model: DEFAULT_EMBED_MODEL, texts });
    const qVec = vectors[0] || [];
    const results = candidates
      .map((c, idx) => ({
        kind: c.kind,
        id: c.id,
        chat_id: c.chat_id,
        workspace_id: c.workspace_id,
        title: c.title,
        snippet: c.snippet,
        created_at: c.created_at,
        score: Math.round(cosineSimilarity(qVec, vectors[idx + 1] || []) * 10000) / 10000,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    logAction(userId, 'ai_search', `scanned=${candidates.length} returned=${results.length}`, getClientIp(req));
    res.json({ query, results, scanned: candidates.length });
  } catch (err) {
    const mapped = mapAiError(err);
    res.status(mapped.status).json({ detail: mapped.detail });
  }
});

aiRouter.post('/messages/:message_id/transcribe', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  if (!checkAiAccess(req, res, 'transcription')) return;
  const userId = req.userId!;
  const messageId = Number(req.params.message_id);
  const msg = Number.isInteger(messageId) && messageId > 0 ? db.messages.get(messageId) : undefined;
  if (!msg || msg.is_deleted) {
    res.status(404).json({ detail: 'Сообщение не найдено' });
    return;
  }
  if (!(await hasLiveChatAccess(msg.chat_id, userId, isSystemAdmin(userId)))) {
    res.status(403).json({ detail: 'Нет доступа к этому сообщению' });
    return;
  }
  if (isE2eeProtected(msg)) {
    res.status(400).json({ detail: 'Расшифровка недоступна для E2EE-сообщений' });
    return;
  }
  if (!msg.file_id) {
    res.status(400).json({ detail: 'К сообщению не прикреплён аудиофайл' });
    return;
  }
  const file = db.files.get(msg.file_id);
  if (!file) {
    res.status(404).json({ detail: 'Аудиофайл не найден' });
    return;
  }
  const mimeType = String(file.mime_type || 'audio/webm').toLowerCase();
  if (!mimeType.startsWith('audio/') && msg.msg_type !== 'voice') {
    res.status(400).json({ detail: 'Файл не является аудиозаписью' });
    return;
  }
  if (Number(file.size || 0) > MAX_AUDIO_BYTES) {
    res.status(413).json({ detail: 'Аудиофайл слишком большой для расшифровки (максимум 15 МБ)' });
    return;
  }

  let encryptedData = file.data;
  if ((!encryptedData || encryptedData.length === 0) && getStorageDriver() !== 'memory') {
    const storageKey = file.storage_key || `file_${file.id}_${file.checksum.slice(0, 12)}.enc`;
    const stored = await getEncryptedObject(storageKey);
    if (stored) encryptedData = stored;
  }
  if (!encryptedData || encryptedData.length === 0) {
    res.status(404).json({ detail: 'Содержимое аудиофайла недоступно' });
    return;
  }

  let plainAudio: Buffer;
  try {
    const decrypted = decryptBuffer(encryptedData, file.iv, file.auth_tag, file.key_id);
    plainAudio = file.compressed ? zlib.gunzipSync(decrypted) : decrypted;
  } catch {
    res.status(500).json({ detail: 'Не удалось расшифровать аудиофайл на сервере' });
    return;
  }

  try {
    const transcript = await getRunner().transcribeAudio({
      model: DEFAULT_TRANSCRIBE_MODEL,
      base64Data: plainAudio.toString('base64'),
      mimeType: mimeType.startsWith('audio/') ? mimeType : 'audio/webm',
      prompt: 'Расшифруй это голосовое сообщение точно на языке оригинала. Верни только текст расшифровки.',
    });
    logAction(userId, 'ai_transcribe', `message_id=${messageId} bytes=${plainAudio.length}`, getClientIp(req));
    res.json({ message_id: messageId, transcript });
  } catch (err) {
    const mapped = mapAiError(err);
    res.status(mapped.status).json({ detail: mapped.detail });
  }
});

aiRouter.post('/messages/:message_id/translate', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  if (!checkAiAccess(req, res, 'translation')) return;
  const userId = req.userId!;
  const messageId = Number(req.params.message_id);
  const msg = Number.isInteger(messageId) && messageId > 0 ? db.messages.get(messageId) : undefined;
  if (!msg || msg.is_deleted) {
    res.status(404).json({ detail: 'Сообщение не найдено' });
    return;
  }
  if (!(await hasLiveChatAccess(msg.chat_id, userId, isSystemAdmin(userId)))) {
    res.status(403).json({ detail: 'Нет доступа к этому сообщению' });
    return;
  }
  if (isE2eeProtected(msg)) {
    res.status(400).json({ detail: 'Перевод недоступен для E2EE-сообщений' });
    return;
  }
  const sourceText = String(msg.body || '').trim();
  if (!sourceText) {
    res.status(400).json({ detail: 'В сообщении нет текста для перевода' });
    return;
  }
  const targetLang = String(req.body?.target_lang || 'ru').trim().toLowerCase();
  const langName = ALLOWED_LANGS[targetLang];
  if (!langName) {
    res.status(400).json({ detail: 'Неподдерживаемый язык перевода' });
    return;
  }

  try {
    const translation = await getRunner().generateText({
      model: DEFAULT_TEXT_MODEL,
      systemInstruction: `Ты — точный переводчик. Переведи текст на ${langName} язык, сохраняя смысл, тон, ссылки и форматирование. Верни только перевод без комментариев.`,
      input: sourceText.slice(0, 4000),
    });
    logAction(userId, 'ai_translate', `message_id=${messageId} lang=${targetLang}`, getClientIp(req));
    res.json({ message_id: messageId, target_lang: targetLang, translation });
  } catch (err) {
    const mapped = mapAiError(err);
    res.status(mapped.status).json({ detail: mapped.detail });
  }
});
