import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { Router, type Response } from 'express';
import { requireAdmin, type AuthenticatedRequest } from './auth.ts';
import { logAction, registerAlertDispatcher } from './logging.ts';
import { db, nowIso } from './store.ts';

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

function isPrivateOrLoopbackIp(ip: string): boolean {
  if (ip === '::1' || ip === '::') return true;
  const lower = ip.toLowerCase();
  if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
  const v4 = lower.startsWith('::ffff:') ? lower.slice(7) : lower;
  const parts = v4.split('.').map(Number);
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

async function resolvesToPrivateIp(hostname: string): Promise<boolean> {
  if (net.isIP(hostname) !== 0) {
    return isPrivateOrLoopbackIp(hostname);
  }
  try {
    const records = await dns.lookup(hostname, { all: true });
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
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    (net.isIP(host) !== 0 && isPrivateOrLoopbackIp(host))
  ) {
    throw new Error('Локальные и приватные адреса запрещены для вебхуков');
  }
  return parsed;
}

function recordDelivery(webhookId: number, event: string, statusCode: number | null, ok: boolean, error: string | null) {
  db.webhookDeliveries.push({
    id: ++db.seq.webhookDelivery,
    webhook_id: webhookId,
    event,
    status_code: statusCode,
    ok,
    error,
    created_at: nowIso(),
  });
  if (db.webhookDeliveries.length > 500) {
    db.webhookDeliveries.shift();
  }
}

export function dispatchWebhook(event: string, payload: unknown): void {
  const hooks = Array.from(db.webhooks.values()).filter((h) => h.is_active && h.event === event);
  if (hooks.length === 0) return;

  const body = JSON.stringify({ event, timestamp: nowIso(), data: payload });
  for (const hook of hooks) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (hook.secret) {
      headers['X-Krug-Signature'] = crypto
        .createHmac('sha256', hook.secret)
        .update(body)
        .digest('hex');
    }
    (async () => {
      const parsed = validateWebhookUrl(hook.url);
      if (await resolvesToPrivateIp(parsed.hostname)) {
        recordDelivery(hook.id, event, null, false, 'Blocked private DNS resolution');
        return;
      }
      const res = await fetch(hook.url, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
      });
      recordDelivery(hook.id, event, res.status, res.ok, res.ok ? null : `HTTP ${res.status}`);
    })().catch((err) => {
      recordDelivery(hook.id, event, null, false, err instanceof Error ? err.message : 'Network error');
    });
  }
}

registerAlertDispatcher(dispatchWebhook);

webhooksRouter.get('/', requireAdmin, (_req: AuthenticatedRequest, res: Response) => {
  const items = Array.from(db.webhooks.values()).map((w) => ({
    id: w.id,
    url: w.url,
    event: w.event,
    has_secret: Boolean(w.secret),
    is_active: w.is_active,
    created_at: w.created_at,
  }));
  res.json({ webhooks: items });
});

webhooksRouter.get('/:id/deliveries', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  const id = Number(req.params.id);
  const deliveries = db.webhookDeliveries
    .filter((d) => d.webhook_id === id)
    .sort((a, b) => b.id - a.id)
    .slice(0, 50);
  res.json({ deliveries });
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
    const secret = req.body?.secret ? String(req.body.secret) : null;
    const id = ++db.seq.webhook;
    const record = {
      id,
      url,
      event,
      secret,
      is_active: 1,
      created_by: req.userId!,
      created_at: nowIso(),
    };
    db.webhooks.set(id, record);
    logAction(req.userId!, 'webhook_created', `id=${id} event=${event}`, req.ip || '');
    res.json({ id: record.id, url: record.url, event: record.event, is_active: record.is_active });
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
  logAction(req.userId!, 'webhook_deleted', `id=${id}`, req.ip || '');
  res.json({ message: 'Вебхук удален' });
});
