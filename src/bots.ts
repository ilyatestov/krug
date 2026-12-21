import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { getClientIp, requireAdmin, requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { canPostInChat, ChatActionError, createChatMessage, ensureChatMemberAsync, getChatRole, isSystemAdmin, MAX_MESSAGE_LENGTH } from './chatService.ts';
import { logAction } from './logging.ts';
import { db, isChatMember, nowIso, type ChatTaskRecord } from './store.ts';
import { broadcastChat } from './ws.ts';
import { resolvesToPrivateIp, validateWebhookUrl } from './webhooks.ts';

export type BotPermission = 'send_message' | 'create_task' | 'read_chat_meta';

const ALLOWED_PERMISSIONS = new Set<BotPermission>(['send_message', 'create_task', 'read_chat_meta']);
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,23}$/;
const CMD_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const MAX_BOT_RESPONSE_BYTES = 16 * 1024;
const DEFAULT_RATE_LIMIT_PER_MIN = 20;

export interface BotCommandDef {
  name: string;
  description: string;
  usage: string;
}

export interface BotRecord {
  id: number;
  slug: string;
  name: string;
  description: string;
  kind: 'builtin' | 'webhook';
  permissions: BotPermission[];
  commands: BotCommandDef[];
  webhook_url: string | null;
  webhook_secret: string | null;
  token_hash: string | null;
  rate_limit_per_min: number;
  is_active: boolean;
  created_by: number;
  created_at: string;
}

interface BotInstallation {
  bot_id: number;
  chat_id: number;
  installed_by: number;
  installed_at: string;
}

const botsById = new Map<number, BotRecord>();
const botsBySlug = new Map<string, number>();
const installationsByChat = new Map<number, Map<number, BotInstallation>>();
const rateBuckets = new Map<string, number[]>();
let botSeq = 0;
let seeded = false;

function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function generateBotToken(): { raw: string; hash: string } {
  const raw = `krug_bot_${crypto.randomBytes(24).toString('base64url')}`;
  return { raw, hash: hashToken(raw) };
}

function consumeBotRateLimit(bot: BotRecord, chatId: number): boolean {
  const now = Date.now();
  const windowStart = now - 60_000;
  const key = `${bot.id}:${chatId}`;
  const prev = rateBuckets.get(key) || [];
  const active = prev.filter((ts) => ts > windowStart);
  if (active.length >= bot.rate_limit_per_min) {
    rateBuckets.set(key, active);
    return false;
  }
  active.push(now);
  rateBuckets.set(key, active);
  return true;
}

function ensureBuiltinsSeeded(): void {
  if (seeded && botsBySlug.has('helper')) return;
  seeded = true;
  if (!botsBySlug.has('helper')) {
    const id = ++botSeq;
    const helper: BotRecord = {
      id,
      slug: 'helper',
      name: 'Помощник Круга',
      description: 'Встроенный бот для справки, быстрых задач и служебных команд в чате.',
      kind: 'builtin',
      permissions: ['send_message', 'create_task', 'read_chat_meta'],
      commands: [
        { name: 'help', description: 'Показать доступные slash-команды', usage: '/help' },
        { name: 'ping', description: 'Проверить отклик сервера', usage: '/ping' },
        { name: 'roll', description: 'Бросить кубик (по умолчанию 6)', usage: '/roll [максимум]' },
        { name: 'task', description: 'Создать задачу в текущем чате', usage: '/task <текст задачи>' },
      ],
      webhook_url: null,
      webhook_secret: null,
      token_hash: null,
      rate_limit_per_min: 60,
      is_active: true,
      created_by: 0,
      created_at: nowIso(),
    };
    botsById.set(id, helper);
    botsBySlug.set(helper.slug, id);
  }
}

export function resetBotsForTests(): void {
  botsById.clear();
  botsBySlug.clear();
  installationsByChat.clear();
  rateBuckets.clear();
  botSeq = 0;
  seeded = false;
  ensureBuiltinsSeeded();
}

function isBotInstalledInChat(bot: BotRecord, chatId: number): boolean {
  if (bot.kind === 'builtin') return true;
  return Boolean(installationsByChat.get(chatId)?.has(bot.id));
}

function toPublicBot(bot: BotRecord, chatId?: number) {
  return {
    id: bot.id,
    slug: bot.slug,
    name: bot.name,
    description: bot.description,
    kind: bot.kind,
    permissions: [...bot.permissions],
    commands: bot.commands.map((c) => ({ ...c })),
    has_webhook: Boolean(bot.webhook_url),
    rate_limit_per_min: bot.rate_limit_per_min,
    is_active: bot.is_active,
    installed: chatId ? isBotInstalledInChat(bot, chatId) : undefined,
    created_at: bot.created_at,
  };
}

function normalizePermissions(raw: unknown): BotPermission[] {
  if (!Array.isArray(raw)) return ['send_message'];
  const out = new Set<BotPermission>();
  for (const item of raw) {
    const p = String(item || '').trim() as BotPermission;
    if (ALLOWED_PERMISSIONS.has(p)) out.add(p);
  }
  return out.size > 0 ? Array.from(out) : ['send_message'];
}

function normalizeCommands(raw: unknown): BotCommandDef[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: BotCommandDef[] = [];
  for (const item of raw.slice(0, 20)) {
    const name = String((item as any)?.name || '').trim().toLowerCase().replace(/^\/+/, '');
    if (!CMD_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    const description = sanitizeText(String((item as any)?.description || '')).slice(0, 120) || `Команда /${name}`;
    const usage = sanitizeText(String((item as any)?.usage || `/${name}`)).slice(0, 120) || `/${name}`;
    out.push({ name, description, usage });
  }
  return out;
}

function getAvailableCommandsForChat(chatId: number): Array<BotCommandDef & { bot_slug: string; bot_name: string }> {
  ensureBuiltinsSeeded();
  const list: Array<BotCommandDef & { bot_slug: string; bot_name: string }> = [];
  for (const bot of botsById.values()) {
    if (!bot.is_active) continue;
    if (!isBotInstalledInChat(bot, chatId)) continue;
    for (const cmd of bot.commands) {
      list.push({ ...cmd, bot_slug: bot.slug, bot_name: bot.name });
    }
  }
  return list;
}

async function readResponseTextCapped(res: globalThis.Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const t = await res.text();
    return t.slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(value.subarray(0, take));
      total += take;
      if (total >= maxBytes) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

function canManageChatBots(chatId: number, userId: number): boolean {
  if (isSystemAdmin(userId)) return true;
  const role = getChatRole(chatId, userId);
  return role === 'owner' || role === 'admin';
}

export const botsRouter = Router();

botsRouter.get('/', requireUser, (req: AuthenticatedRequest, res: Response) => {
  ensureBuiltinsSeeded();
  const chatIdRaw = req.query.chat_id !== undefined ? Number(req.query.chat_id) : null;
  const chatId =
    chatIdRaw !== null && Number.isInteger(chatIdRaw) && chatIdRaw > 0 && (isChatMember(chatIdRaw, req.userId!) || isSystemAdmin(req.userId!))
      ? chatIdRaw
      : undefined;
  const items = Array.from(botsById.values()).map((b) => toPublicBot(b, chatId));
  res.json({ bots: items });
});

botsRouter.get('/commands', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.query.chat_id);
  if (!Number.isInteger(chatId) || chatId <= 0) {
    res.status(400).json({ detail: 'Укажите корректный chat_id' });
    return;
  }
  if (!(await ensureChatMemberAsync(chatId, req.userId!, res))) return;
  res.json({ commands: getAvailableCommandsForChat(chatId) });
});

botsRouter.get('/installed/:chat_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  ensureBuiltinsSeeded();
  const chatId = Number(req.params.chat_id);
  if (!(await ensureChatMemberAsync(chatId, req.userId!, res))) return;
  const items = Array.from(botsById.values())
    .filter((b) => b.is_active && isBotInstalledInChat(b, chatId))
    .map((b) => toPublicBot(b, chatId));
  res.json({ bots: items });
});

botsRouter.post('/', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  ensureBuiltinsSeeded();
  const slug = String(req.body?.slug || '').trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    res.status(400).json({ detail: 'Идентификатор бота должен содержать 2–24 латинских символа, цифры, _ или -' });
    return;
  }
  if (botsBySlug.has(slug)) {
    res.status(409).json({ detail: 'Бот с таким идентификатором уже существует' });
    return;
  }
  const name = sanitizeText(String(req.body?.name || '')).slice(0, 60);
  if (!name) {
    res.status(400).json({ detail: 'Укажите название бота' });
    return;
  }
  const description = sanitizeText(String(req.body?.description || '')).slice(0, 240);
  const permissions = normalizePermissions(req.body?.permissions);
  const commands = normalizeCommands(req.body?.commands);
  const rateRaw = Number(req.body?.rate_limit_per_min ?? DEFAULT_RATE_LIMIT_PER_MIN);
  const rateLimit = Number.isFinite(rateRaw) ? Math.min(120, Math.max(1, Math.floor(rateRaw))) : DEFAULT_RATE_LIMIT_PER_MIN;

  let webhookUrl: string | null = null;
  const rawUrl = String(req.body?.webhook_url || '').trim();
  if (rawUrl) {
    try {
      const parsed = validateWebhookUrl(rawUrl);
      if (await resolvesToPrivateIp(parsed.hostname)) {
        res.status(400).json({ detail: 'Локальные и приватные адреса запрещены для URL бота' });
        return;
      }
      webhookUrl = parsed.toString();
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Некорректный URL бота' });
      return;
    }
  }
  const webhookSecret = req.body?.webhook_secret ? String(req.body.webhook_secret).slice(0, 256) : null;
  const { raw: apiToken, hash: tokenHash } = generateBotToken();

  const id = ++botSeq;
  const bot: BotRecord = {
    id,
    slug,
    name,
    description,
    kind: 'webhook',
    permissions,
    commands,
    webhook_url: webhookUrl,
    webhook_secret: webhookSecret,
    token_hash: tokenHash,
    rate_limit_per_min: rateLimit,
    is_active: true,
    created_by: req.userId!,
    created_at: nowIso(),
  };
  botsById.set(id, bot);
  botsBySlug.set(slug, id);
  logAction(req.userId!, 'bot_created', `id=${id} slug=${slug}`, getClientIp(req));
  res.json({ bot: toPublicBot(bot), api_token: apiToken });
});

botsRouter.put('/:id/toggle', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  ensureBuiltinsSeeded();
  const id = Number(req.params.id);
  const bot = botsById.get(id);
  if (!bot) {
    res.status(404).json({ detail: 'Бот не найден' });
    return;
  }
  bot.is_active = req.body?.is_active !== undefined ? Boolean(req.body.is_active) : !bot.is_active;
  logAction(req.userId!, 'bot_toggled', `id=${id} active=${bot.is_active}`, getClientIp(req));
  res.json({ bot: toPublicBot(bot) });
});

botsRouter.post('/:id/rotate-token', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  ensureBuiltinsSeeded();
  const id = Number(req.params.id);
  const bot = botsById.get(id);
  if (!bot || bot.kind === 'builtin') {
    res.status(404).json({ detail: 'Пользовательский бот не найден' });
    return;
  }
  const { raw: apiToken, hash: tokenHash } = generateBotToken();
  bot.token_hash = tokenHash;
  logAction(req.userId!, 'bot_token_rotated', `id=${id} slug=${bot.slug}`, getClientIp(req));
  res.json({ bot: toPublicBot(bot), api_token: apiToken });
});

botsRouter.delete('/:id', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  ensureBuiltinsSeeded();
  const id = Number(req.params.id);
  const bot = botsById.get(id);
  if (!bot) {
    res.status(404).json({ detail: 'Бот не найден' });
    return;
  }
  if (bot.kind === 'builtin') {
    res.status(400).json({ detail: 'Встроенного бота нельзя удалить — его можно отключить' });
    return;
  }
  botsById.delete(id);
  botsBySlug.delete(bot.slug);
  for (const chatMap of installationsByChat.values()) {
    chatMap.delete(id);
  }
  logAction(req.userId!, 'bot_deleted', `id=${id} slug=${bot.slug}`, getClientIp(req));
  res.json({ message: 'Бот удалён' });
});

botsRouter.post('/:id/install', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  ensureBuiltinsSeeded();
  const id = Number(req.params.id);
  const chatId = Number(req.body?.chat_id);
  const bot = botsById.get(id);
  if (!bot || !bot.is_active) {
    res.status(404).json({ detail: 'Активный бот не найден' });
    return;
  }
  if (!Number.isInteger(chatId) || chatId <= 0) {
    res.status(400).json({ detail: 'Укажите корректный chat_id' });
    return;
  }
  if (!(await ensureChatMemberAsync(chatId, req.userId!, res))) return;
  if (!canManageChatBots(chatId, req.userId!)) {
    res.status(403).json({ detail: 'Управлять ботами чата могут только владелец или администраторы' });
    return;
  }
  let chatMap = installationsByChat.get(chatId);
  if (!chatMap) {
    chatMap = new Map<number, BotInstallation>();
    installationsByChat.set(chatId, chatMap);
  }
  chatMap.set(id, { bot_id: id, chat_id: chatId, installed_by: req.userId!, installed_at: nowIso() });
  logAction(req.userId!, 'bot_installed', `bot=${bot.slug} chat_id=${chatId}`, getClientIp(req));
  res.json({ bot: toPublicBot(bot, chatId), installed: true });
});

botsRouter.delete('/:id/install/:chat_id', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  ensureBuiltinsSeeded();
  const id = Number(req.params.id);
  const chatId = Number(req.params.chat_id);
  if (!(await ensureChatMemberAsync(chatId, req.userId!, res))) return;
  if (!canManageChatBots(chatId, req.userId!)) {
    res.status(403).json({ detail: 'Управлять ботами чата могут только владелец или администраторы' });
    return;
  }
  installationsByChat.get(chatId)?.delete(id);
  logAction(req.userId!, 'bot_uninstalled', `bot_id=${id} chat_id=${chatId}`, getClientIp(req));
  res.json({ installed: false });
});

botsRouter.post('/execute', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  ensureBuiltinsSeeded();
  const chatId = Number(req.body?.chat_id);
  const userId = req.userId!;
  if (!Number.isInteger(chatId) || chatId <= 0) {
    res.status(400).json({ detail: 'Укажите корректный chat_id' });
    return;
  }
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;
  const chat = db.chats.get(chatId);
  if (!canPostInChat(chat, userId)) {
    res.status(403).json({ detail: 'Нет прав на отправку команд в этом чате' });
    return;
  }

  const rawCmd = String(req.body?.command || '').trim().toLowerCase().replace(/^\/+/, '');
  const args = sanitizeText(String(req.body?.args || '')).slice(0, 1000);
  if (!CMD_RE.test(rawCmd)) {
    res.status(400).json({ detail: 'Некорректное имя slash-команды' });
    return;
  }

  const matchBot = Array.from(botsById.values()).find(
    (b) => b.is_active && isBotInstalledInChat(b, chatId) && b.commands.some((c) => c.name === rawCmd)
  );
  if (!matchBot) {
    res.status(404).json({ detail: `Команда /${rawCmd} не найдена или бот не установлен в этом чате` });
    return;
  }
  if (!consumeBotRateLimit(matchBot, chatId)) {
    res.status(429).json({ detail: `Превышен лимит вызовов бота ${matchBot.name}` });
    return;
  }

  // Built-in safe commands
  if (matchBot.kind === 'builtin') {
    if (rawCmd === 'help') {
      const cmds = getAvailableCommandsForChat(chatId);
      const lines = cmds.map((c) => `• ${c.usage} — ${c.description}`);
      res.json({
        ok: true,
        ephemeral: true,
        bot: matchBot.slug,
        command: rawCmd,
        reply: lines.length ? `Доступные команды:\n${lines.join('\n')}` : 'Нет доступных команд',
      });
      return;
    }
    if (rawCmd === 'ping') {
      res.json({
        ok: true,
        ephemeral: true,
        bot: matchBot.slug,
        command: rawCmd,
        reply: `pong · ${nowIso()}`,
      });
      return;
    }
    if (rawCmd === 'roll') {
      const maxRaw = args ? Number(args.split(/\s+/)[0]) : 6;
      const max = Number.isInteger(maxRaw) && maxRaw >= 2 && maxRaw <= 1000 ? maxRaw : 6;
      const value = crypto.randomInt(1, max + 1);
      if (!matchBot.permissions.includes('send_message')) {
        res.status(403).json({ detail: 'У бота нет права send_message' });
        return;
      }
      const msg = await createChatMessage({
        chatId,
        userId,
        body: `🎲 /roll ${max}: выпало **${value}**`,
        msgType: 'text',
      });
      res.json({ ok: true, ephemeral: false, bot: matchBot.slug, command: rawCmd, message: msg, reply: String(value) });
      return;
    }
    if (rawCmd === 'task') {
      if (!matchBot.permissions.includes('create_task')) {
        res.status(403).json({ detail: 'У бота нет права create_task' });
        return;
      }
      const title = args.trim().slice(0, 200);
      if (!title) {
        res.status(400).json({ detail: 'Использование: /task <текст задачи>' });
        return;
      }
      const now = nowIso();
      const task: ChatTaskRecord = {
        id: ++db.seq.task,
        chat_id: chatId,
        title,
        is_done: 0,
        created_by: userId,
        assignee_id: null,
        due_date: null,
        created_at: now,
        updated_at: now,
        completed_by: null,
        completed_at: null,
      };
      db.chatTasks.set(task.id, task);
      schedulePersistenceFlush();
      broadcastChat(chatId, { event: 'task_updated', chat_id: chatId, task }, 0);
      logAction(userId, 'bot_task_created', `chat_id=${chatId} task_id=${task.id}`, getClientIp(req));
      res.json({
        ok: true,
        ephemeral: true,
        bot: matchBot.slug,
        command: rawCmd,
        task,
        reply: `Задача #${task.id} создана: ${title}`,
      });
      return;
    }
  }

  // Webhook bot dispatch (strictly SSRF-checked & capped)
  if (!matchBot.webhook_url) {
    res.status(409).json({ detail: 'У бота не настроен URL обработчика' });
    return;
  }
  try {
    const parsed = validateWebhookUrl(matchBot.webhook_url);
    if (await resolvesToPrivateIp(parsed.hostname)) {
      res.status(400).json({ detail: 'Локальные и приватные адреса запрещены для URL бота' });
      return;
    }
    const sender = db.users.get(userId);
    const payload: Record<string, unknown> = {
      event: 'slash_command',
      bot: matchBot.slug,
      command: rawCmd,
      args,
      chat_id: chatId,
      user: { id: userId, username: sender?.username || '' },
      timestamp: nowIso(),
    };
    if (matchBot.permissions.includes('read_chat_meta') && chat) {
      payload.chat = { id: chat.id, title: chat.title, kind: chat.kind };
    }
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (matchBot.webhook_secret) {
      headers['X-Krug-Signature'] = crypto.createHmac('sha256', matchBot.webhook_secret).update(body).digest('hex');
    }
    const outRes = await fetch(matchBot.webhook_url, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    });
    const rawText = await readResponseTextCapped(outRes, MAX_BOT_RESPONSE_BYTES);
    if (!outRes.ok) {
      res.status(502).json({ detail: `Бот ответил с ошибкой HTTP ${outRes.status}` });
      return;
    }
    let replyText = '';
    try {
      const parsedJson = rawText ? JSON.parse(rawText) : {};
      replyText = sanitizeText(String(parsedJson.text || parsedJson.reply || '')).slice(0, MAX_MESSAGE_LENGTH);
    } catch {
      replyText = sanitizeText(rawText).slice(0, 1000);
    }
    let message = null;
    if (replyText && matchBot.permissions.includes('send_message')) {
      message = await createChatMessage({
        chatId,
        userId,
        body: `🤖 **${matchBot.name}**: ${replyText}`.slice(0, MAX_MESSAGE_LENGTH),
        msgType: 'text',
      });
    }
    logAction(userId, 'bot_command_executed', `bot=${matchBot.slug} cmd=/${rawCmd} chat_id=${chatId}`, getClientIp(req));
    res.json({ ok: true, ephemeral: !message, bot: matchBot.slug, command: rawCmd, reply: replyText || 'Команда выполнена', message });
  } catch (err) {
    res.status(502).json({ detail: err instanceof Error ? err.message : 'Не удалось вызвать обработчик бота' });
  }
});

// Incoming sandboxed webhook for external bots authenticated via per-bot Bearer token
botsRouter.post('/incoming/:slug', async (req, res: Response) => {
  ensureBuiltinsSeeded();
  const slug = String(req.params.slug || '').trim().toLowerCase();
  const botId = botsBySlug.get(slug);
  const bot = botId ? botsById.get(botId) : undefined;
  if (!bot || !bot.is_active || !bot.token_hash) {
    res.status(401).json({ detail: 'Недействительный бот или токен' });
    return;
  }
  const authHeader = String(req.headers.authorization || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token || !constantTimeHexEqual(hashToken(token), bot.token_hash)) {
    res.status(401).json({ detail: 'Недействительный токен бота' });
    return;
  }
  if (!bot.permissions.includes('send_message')) {
    res.status(403).json({ detail: 'У бота нет разрешения send_message' });
    return;
  }
  const chatId = Number(req.body?.chat_id);
  if (!Number.isInteger(chatId) || chatId <= 0 || !isBotInstalledInChat(bot, chatId)) {
    res.status(403).json({ detail: 'Бот не установлен в указанном чате' });
    return;
  }
  if (!consumeBotRateLimit(bot, chatId)) {
    res.status(429).json({ detail: 'Превышен лимит сообщений бота' });
    return;
  }
  const text = sanitizeText(String(req.body?.text || req.body?.body || '')).slice(0, MAX_MESSAGE_LENGTH);
  if (!text) {
    res.status(400).json({ detail: 'Поле text обязательно' });
    return;
  }
  try {
    const actorId = bot.created_by || 0;
    const message = await createChatMessage({
      chatId,
      userId: actorId,
      body: `🤖 **${bot.name}**: ${text}`.slice(0, MAX_MESSAGE_LENGTH),
      msgType: 'text',
    });
    logAction(actorId, 'bot_incoming_message', `bot=${bot.slug} chat_id=${chatId}`, getClientIp(req));
    res.json({ ok: true, message });
  } catch (err) {
    if (err instanceof ChatActionError) {
      res.status(err.status).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка отправки сообщения ботом' });
  }
});
