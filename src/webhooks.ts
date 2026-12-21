import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { Router, type Response } from 'express';
import { requireAdmin, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { deleteWebhookInDb, syncWebhook, syncWebhookDelivery } from './db/repository.ts';
import { logAction, registerAlertDispatcher } from './logging.ts';
import { notifyAdminsSecurityAlertEmail } from './mailer.ts';
import { db, nowIso, type WebhookRecord } from './store.ts';

export const webhooksRouter = Router();

const SUPPORTED_EVENTS = new Set([
  'new_message',
  'member_added',
  'chat_created',
  'file_uploaded',
  'file_deleted',
  'security_alert',
  'system_error',
]);

const SUPPORTED_CHANNELS = new Set(['generic', 'slack', 'telegram']);
const webhookChannels = new Map<number, string>();
const MAX_DELIVERY_ATTEMPTS = 3;

export function formatWebhookPayload(
  channel: string,
  event: string,
  payload: unknown,
  webhookUrl?: string
): Record<string, unknown> {
  const ts = nowIso();
  if (channel === 'slack') {
    const summary = typeof payload === 'object' && payload !== null ? JSON.stringify(payload).slice(0, 500) : String(payload);
    return {
      text: `*[Круг]* Событие \`${event}\` (${ts})`,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*Круг · ${event}*\n\`${summary}\``,
          },
        },
      ],
    };
  }
  if (channel === 'telegram') {
    let chatId: string | undefined = process.env['KRUG_TELEGRAM_CHAT_ID'];
    if (webhookUrl) {
      try {
        const u = new URL(webhookUrl);
        chatId = u.searchParams.get('chat_id') || chatId;
      } catch {
        // ignore URL parse
      }
    }
    const summary = typeof payload === 'object' && payload !== null ? JSON.stringify(payload).slice(0, 500) : String(payload);
    const out: Record<string, unknown> = {
      text: `<b>Круг · ${event}</b>\n<pre>${summary.replace(/[<>&]/g, '')}</pre>`,
      parse_mode: 'HTML',
    };
    if (chatId) out.chat_id = chatId;
    return out;
  }
  return { event, timestamp: ts, data: payload };
}

function ipv6MappedPairToIpv4(pair: string): string | null {
  const dottedMatch = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(pair);
  if (dottedMatch) return dottedMatch[1];
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(pair);
  if (!hexMatch) return null;
  const hi = Number.parseInt(hexMatch[1], 16);
  const lo = Number.parseInt(hexMatch[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateOrLoopbackIp(ip: string): boolean {
  const cleaned = String(ip || '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!cleaned) return false;
  if (
    cleaned === '::1' ||
    cleaned === '::' ||
    cleaned === '0:0:0:0:0:0:0:0' ||
    cleaned === '0:0:0:0:0:0:0:1'
  ) {
    return true;
  }
  if (/^fc[0-9a-f]{2}:|^fd[0-9a-f]{2}:|^fe[89ab][0-9a-f]:|^ff[0-9a-f]{2}:/.test(cleaned)) {
    return true;
  }
  if (cleaned.startsWith('::ffff:')) {
    const mappedV4 = ipv6MappedPairToIpv4(cleaned.slice(7));
    if (mappedV4) return isPrivateOrLoopbackIp(mappedV4);
    return true;
  }
  if (/^0:0:0:0:0:ffff:/.test(cleaned)) {
    const mappedV4 = ipv6MappedPairToIpv4(cleaned.slice('0:0:0:0:0:ffff:'.length));
    if (mappedV4) return isPrivateOrLoopbackIp(mappedV4);
    return true;
  }
  const parts = cleaned.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export async function resolvesToPrivateIp(hostname: string): Promise<boolean> {
  const host = String(hostname || '').trim().replace(/^\[|\]$/g, '');
  if (net.isIP(host) !== 0) {
    return isPrivateOrLoopbackIp(host);
  }
  try {
    const records = await dns.lookup(host, { all: true });
    return records.some((r) => isPrivateOrLoopbackIp(r.address));
  } catch {
    return false;
  }
}

export function validateWebhookUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Некорректный URL вебхука');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Разрешены только схемы http и https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL с учетными данными не допускаются');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host === 'metadata' ||
    host === 'metadata.google.internal' ||
    host === '169.254.169.254' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    (net.isIP(host) !== 0 && isPrivateOrLoopbackIp(host))
  ) {
    throw new Error('Локальные и приватные адреса запрещены для вебхуков');
  }
  return parsed;
}

let webhookInFlight = 0;
let webhookDeliveriesOk = 0;
let webhookDeliveriesFailed = 0;

export function getWebhookQueueStats() {
  return {
    in_flight: webhookInFlight,
    delivered_ok: webhookDeliveriesOk,
    delivered_failed: webhookDeliveriesFailed,
  };
}

const MAX_STORED_PAYLOAD_CHARS = 8192;

function recordDelivery(
  webhookId: number,
  event: string,
  statusCode: number | null,
  ok: boolean,
  error: string | null,
  payloadJson?: string | null,
  retriedFrom?: number | null
) {
  if (ok) webhookDeliveriesOk += 1;
  else webhookDeliveriesFailed += 1;
  const entry = {
    id: ++db.seq.webhookDelivery,
    webhook_id: webhookId,
    event,
    status_code: statusCode,
    ok,
    error,
    payload_json: payloadJson ? payloadJson.slice(0, MAX_STORED_PAYLOAD_CHARS) : null,
    retried_from: retriedFrom ?? null,
    created_at: nowIso(),
  };
  db.webhookDeliveries.push(entry);
  syncWebhookDelivery(entry);
  if (db.webhookDeliveries.length > 500) {
    db.webhookDeliveries.shift();
  }
  return entry;
}

function getWebhookRetryBaseMs(): number {
  const raw = Number(process.env['KRUG_WEBHOOK_RETRY_MS'] || 250);
  return Number.isFinite(raw) && raw >= 0 ? raw : 250;
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });
}

async function deliverWebhookWithRetry(
  hook: WebhookRecord,
  event: string,
  body: string,
  headers: Record<string, string>,
  opts?: { maxAttempts?: number; retriedFrom?: number | null }
) {
  const maxAttempts = opts?.maxAttempts ?? MAX_DELIVERY_ATTEMPTS;
  const retriedFrom = opts?.retriedFrom ?? null;
  const baseMs = getWebhookRetryBaseMs();
  let lastStatus: number | null = null;
  let lastError: string | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const parsed = validateWebhookUrl(hook.url);
      if (await resolvesToPrivateIp(parsed.hostname)) {
        return recordDelivery(hook.id, event, null, false, 'Blocked private DNS resolution', body, retriedFrom);
      }
      const res = await fetch(hook.url, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        return recordDelivery(hook.id, event, res.status, true, null, body, retriedFrom);
      }
      lastStatus = res.status;
      lastError = `HTTP ${res.status} (попытка ${attempt}/${maxAttempts})`;
      if (!isRetryableStatus(res.status)) {
        return recordDelivery(hook.id, event, res.status, false, `HTTP ${res.status}`, body, retriedFrom);
      }
    } catch (err) {
      lastStatus = null;
      lastError = `${err instanceof Error ? err.message : 'Network error'} (попытка ${attempt}/${maxAttempts})`;
    }

    if (attempt < maxAttempts) {
      await sleep(baseMs * Math.pow(2, attempt - 1));
    }
  }

  return recordDelivery(hook.id, event, lastStatus, false, lastError, body, retriedFrom);
}

export function dispatchWebhook(event: string, payload: unknown): void {
  if (event === 'security_alert' && typeof payload === 'object' && payload !== null) {
    const p = payload as { event?: string; details?: string };
    notifyAdminsSecurityAlertEmail(String(p.event || 'security_alert'), String(p.details || ''));
  }

  const hooks = Array.from(db.webhooks.values()).filter((h) => h.is_active && h.event === event);
  if (hooks.length === 0) return;

  for (const hook of hooks) {
    const channel = hook.channel || webhookChannels.get(hook.id) || 'generic';
    const body = JSON.stringify(formatWebhookPayload(channel, event, payload, hook.url));
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (hook.secret) {
      headers['X-Krug-Signature'] = crypto
        .createHmac('sha256', hook.secret)
        .update(body)
        .digest('hex');
    }
    webhookInFlight += 1;
    void deliverWebhookWithRetry(hook, event, body, headers)
      .catch((err) => {
        recordDelivery(hook.id, event, null, false, err instanceof Error ? err.message : 'Network error', body);
      })
      .finally(() => {
        webhookInFlight = Math.max(0, webhookInFlight - 1);
      });
  }
}

registerAlertDispatcher(dispatchWebhook);

webhooksRouter.get('/', requireAdmin, (_req: AuthenticatedRequest, res: Response) => {
  const items = Array.from(db.webhooks.values()).map((w) => ({
    id: w.id,
    url: w.url,
    event: w.event,
    channel: w.channel || webhookChannels.get(w.id) || 'generic',
    has_secret: Boolean(w.secret),
    is_active: w.is_active,
    created_at: w.created_at,
  }));
  res.json({ webhooks: items });
});

function formatDeliveryEntry(d: (typeof db.webhookDeliveries)[number]) {
  const hook = db.webhooks.get(d.webhook_id);
  return {
    id: d.id,
    webhook_id: d.webhook_id,
    webhook_url: hook?.url || null,
    webhook_channel: hook?.channel || webhookChannels.get(d.webhook_id) || 'generic',
    event: d.event,
    status_code: d.status_code,
    ok: d.ok,
    error: d.error,
    retried_from: d.retried_from ?? null,
    can_retry: Boolean(hook && hook.is_active && d.payload_json),
    created_at: d.created_at,
  };
}

webhooksRouter.get('/deliveries', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const statusFilter = String(req.query.status || 'all').trim().toLowerCase();
  const limitRaw = Number(req.query.limit || 50);
  const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.floor(limitRaw))) : 50;
  const deliveries = db.webhookDeliveries
    .filter((d) => {
      if (statusFilter === 'failed') return !d.ok;
      if (statusFilter === 'ok') return d.ok;
      return true;
    })
    .sort((a, b) => b.id - a.id)
    .slice(0, limit)
    .map(formatDeliveryEntry);
  res.json({ deliveries });
});

webhooksRouter.get('/:id/deliveries', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const id = Number(req.params.id);
  const deliveries = db.webhookDeliveries
    .filter((d) => d.webhook_id === id)
    .sort((a, b) => b.id - a.id)
    .slice(0, 50)
    .map(formatDeliveryEntry);
  res.json({ deliveries });
});

webhooksRouter.post('/:id/deliveries/:delivery_id/retry', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const webhookId = Number(req.params.id);
  const deliveryId = Number(req.params.delivery_id);
  const hook = db.webhooks.get(webhookId);
  if (!hook) {
    res.status(404).json({ detail: 'Вебхук не найден' });
    return;
  }
  if (!hook.is_active) {
    res.status(409).json({ detail: 'Вебхук отключён' });
    return;
  }
  const original = db.webhookDeliveries.find((d) => d.id === deliveryId && d.webhook_id === webhookId);
  if (!original) {
    res.status(404).json({ detail: 'Запись доставки не найдена' });
    return;
  }
  if (!original.payload_json) {
    res.status(409).json({ detail: 'Тело исходного запроса недоступно для повтора' });
    return;
  }

  try {
    const parsed = validateWebhookUrl(hook.url);
    if (await resolvesToPrivateIp(parsed.hostname)) {
      res.status(400).json({ detail: 'Локальные и приватные адреса запрещены для вебхуков' });
      return;
    }
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Некорректный URL вебхука' });
    return;
  }

  const body = original.payload_json;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Krug-Retry': '1',
  };
  if (hook.secret) {
    headers['X-Krug-Signature'] = crypto
      .createHmac('sha256', hook.secret)
      .update(body)
      .digest('hex');
  }

  webhookInFlight += 1;
  try {
    const entry = await deliverWebhookWithRetry(hook, original.event, body, headers, {
      maxAttempts: 1,
      retriedFrom: original.id,
    });
    logAction(
      req.userId!,
      'webhook_retried',
      `webhook_id=${webhookId} delivery_id=${deliveryId} retry_id=${entry.id} ok=${entry.ok}`,
      req.ip || ''
    );
    schedulePersistenceFlush();
    res.json({ delivery: formatDeliveryEntry(entry) });
  } finally {
    webhookInFlight = Math.max(0, webhookInFlight - 1);
  }
});

webhooksRouter.post('/', requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const parsed = validateWebhookUrl(String(req.body?.url || '').trim());
    if (await resolvesToPrivateIp(parsed.hostname)) {
      res.status(400).json({ detail: 'Локальные и приватные адреса запрещены для вебхуков' });
      return;
    }
    const url = parsed.toString();
    const event = String(req.body?.event || 'new_message').trim();
    if (!SUPPORTED_EVENTS.has(event)) {
      res.status(400).json({ detail: `Поддерживаемые события: ${Array.from(SUPPORTED_EVENTS).join(', ')}` });
      return;
    }
    const channel = String(req.body?.channel || 'generic').trim().toLowerCase();
    if (!SUPPORTED_CHANNELS.has(channel)) {
      res.status(400).json({ detail: 'Поддерживаемые каналы: generic, slack, telegram' });
      return;
    }
    const secret = req.body?.secret ? String(req.body.secret) : null;
    const id = ++db.seq.webhook;
    const record: WebhookRecord = {
      id,
      url,
      event,
      channel,
      secret,
      is_active: 1,
      created_by: req.userId!,
      created_at: nowIso(),
    };
    db.webhooks.set(id, record);
    webhookChannels.set(id, channel);
    syncWebhook(record, channel);
    schedulePersistenceFlush();
    logAction(req.userId!, 'webhook_created', `id=${id} event=${event} channel=${channel}`, req.ip || '');
    res.json({ id: record.id, url: record.url, event: record.event, channel, is_active: record.is_active });
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка создания вебхука' });
  }
});

webhooksRouter.delete('/:id', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const id = Number(req.params.id);
  if (!db.webhooks.delete(id)) {
    res.status(404).json({ detail: 'Вебхук не найден' });
    return;
  }
  webhookChannels.delete(id);
  deleteWebhookInDb(id);
  schedulePersistenceFlush();
  logAction(req.userId!, 'webhook_deleted', `id=${id}`, req.ip || '');
  res.json({ message: 'Вебхук удален' });
});
