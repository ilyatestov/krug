import crypto from 'node:crypto';
import net from 'node:net';
import { Router, type Response } from 'express';
import { requireAdmin, type AuthenticatedRequest } from './auth.ts';
import { logAction } from './logging.ts';
import { db, nowIso } from './store.ts';

export const webhooksRouter = Router();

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
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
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
    fetch(hook.url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(4000),
    }).catch(() => {
      // Async webhook delivery failure must not break main request flow
    });
  }
}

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

webhooksRouter.post('/', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
  try {
    const url = validateWebhookUrl(String(req.body?.url || '').trim()).toString();
    const event = String(req.body?.event || 'new_message').trim();
    if (!['new_message', 'member_added', 'chat_created'].includes(event)) {
      res.status(400).json({ detail: 'Поддерживаемые события: new_message, member_added, chat_created' });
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
