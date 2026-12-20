import net from 'node:net';
import tls from 'node:tls';
import { db, nowIso } from './store.ts';

export interface SmtpMessage {
  to: string;
  subject: string;
  text: string;
}

export interface SmtpDeliveryRecord {
  id: number;
  to: string;
  subject: string;
  status: 'pending' | 'retrying' | 'sent' | 'failed';
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

const MAX_SMTP_ATTEMPTS = 3;
const MAX_SMTP_HISTORY = 200;
const smtpDeliveries: SmtpDeliveryRecord[] = [];
let smtpSeq = 0;

export function isSmtpConfigured(): boolean {
  const host = String(process.env['KRUG_SMTP_HOST'] || '').trim();
  return host === 'localhost' || (host.length >= 4 && host.includes('.'));
}

function getSmtpRetryBaseMs(): number {
  const raw = Number(process.env['KRUG_SMTP_RETRY_MS'] || 300);
  return Number.isFinite(raw) && raw >= 0 ? raw : 300;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });
}

function sanitizeHeaderValue(val: string): string {
  return val.replace(/[\r\n]+/g, ' ').trim().slice(0, 250);
}

function readSmtpResponse(sock: net.Socket | tls.TLSSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf-8');
      const lines = buffer.split('\r\n').filter(Boolean);
      const last = lines[lines.length - 1];
      if (last && /^\d{3} /.test(last)) {
        cleanup();
        resolve(buffer);
      }
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('SMTP connection closed unexpectedly'));
    };
    const cleanup = () => {
      sock.off('data', onData);
      sock.off('error', onErr);
      sock.off('close', onClose);
    };
    sock.on('data', onData);
    sock.on('error', onErr);
    sock.on('close', onClose);
  });
}

async function sendSmtpCommand(
  sock: net.Socket | tls.TLSSocket,
  command: string,
  expectedPrefix: string
): Promise<string> {
  sock.write(`${command}\r\n`);
  const resp = await readSmtpResponse(sock);
  if (!resp.trim().startsWith(expectedPrefix)) {
    throw new Error(`SMTP unexpected reply: ${resp.trim()}`);
  }
  return resp;
}

export async function sendSmtpEmail(msg: SmtpMessage): Promise<boolean> {
  if (!isSmtpConfigured()) return false;
  const host = String(process.env['KRUG_SMTP_HOST'] || '').trim();
  const rawPort = Number(process.env['KRUG_SMTP_PORT'] || 587);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 587;
  const secure = process.env['KRUG_SMTP_SECURE'] === 'true' || port === 465;
  const rawUser = String(process.env['KRUG_SMTP_USER'] || '').trim();
  const rawPass = String(process.env['KRUG_SMTP_PASS'] || '').trim();
  const user = rawUser.length >= 3 && rawPass.length >= 3 ? rawUser : '';
  const pass = rawUser.length >= 3 && rawPass.length >= 3 ? rawPass : '';
  const rawFrom = String(process.env['KRUG_SMTP_FROM'] || '').trim();
  const from = sanitizeHeaderValue(
    rawFrom.includes('@') ? rawFrom : user.includes('@') ? user : 'noreply@krug.local'
  );
  const to = sanitizeHeaderValue(msg.to);
  const subject = sanitizeHeaderValue(msg.subject);

  const sock: net.Socket | tls.TLSSocket = secure
    ? tls.connect({ host, port })
    : net.createConnection({ host, port });

  sock.setTimeout(5000);

  try {
    const greeting = await readSmtpResponse(sock);
    if (!greeting.startsWith('220')) {
      throw new Error(`SMTP greeting failed: ${greeting}`);
    }
    await sendSmtpCommand(sock, 'EHLO krug.local', '250');

    if (user && pass) {
      await sendSmtpCommand(sock, 'AUTH LOGIN', '334');
      await sendSmtpCommand(sock, Buffer.from(user).toString('base64'), '334');
      await sendSmtpCommand(sock, Buffer.from(pass).toString('base64'), '235');
    }

    await sendSmtpCommand(sock, `MAIL FROM:<${from}>`, '250');
    await sendSmtpCommand(sock, `RCPT TO:<${to}>`, '250');
    await sendSmtpCommand(sock, 'DATA', '354');

    const safeBody = msg.text.replace(/\r?\n\./g, '\r\n..');
    const payload = [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      safeBody,
      '.',
    ].join('\r\n');

    await sendSmtpCommand(sock, payload, '250');
    await sendSmtpCommand(sock, 'QUIT', '221').catch(() => '');
    return true;
  } finally {
    if (!sock.destroyed) sock.destroy();
  }
}

async function processSmtpDelivery(record: SmtpDeliveryRecord, msg: SmtpMessage): Promise<void> {
  const baseMs = getSmtpRetryBaseMs();

  for (let attempt = 1; attempt <= record.max_attempts; attempt++) {
    record.attempts = attempt;
    record.updated_at = nowIso();
    try {
      const ok = await sendSmtpEmail(msg);
      if (ok) {
        record.status = 'sent';
        record.last_error = null;
        record.updated_at = nowIso();
        return;
      }
      record.last_error = 'SMTP не настроен';
    } catch (err) {
      record.last_error = err instanceof Error ? err.message : 'SMTP delivery error';
    }

    if (attempt < record.max_attempts) {
      record.status = 'retrying';
      record.updated_at = nowIso();
      await sleep(baseMs * Math.pow(2, attempt - 1));
    }
  }

  record.status = 'failed';
  record.updated_at = nowIso();
}

export function enqueueSmtpEmail(msg: SmtpMessage, maxAttempts = MAX_SMTP_ATTEMPTS): SmtpDeliveryRecord {
  const createdAt = nowIso();
  const record: SmtpDeliveryRecord = {
    id: ++smtpSeq,
    to: sanitizeHeaderValue(msg.to),
    subject: sanitizeHeaderValue(msg.subject),
    status: 'pending',
    attempts: 0,
    max_attempts: Math.max(1, maxAttempts),
    last_error: null,
    created_at: createdAt,
    updated_at: createdAt,
  };
  smtpDeliveries.push(record);
  if (smtpDeliveries.length > MAX_SMTP_HISTORY) {
    smtpDeliveries.shift();
  }

  void processSmtpDelivery(record, msg).catch((err) => {
    record.status = 'failed';
    record.last_error = err instanceof Error ? err.message : 'SMTP queue failure';
    record.updated_at = nowIso();
  });

  return record;
}

export function getSmtpDeliveryHistory(limit = 50): SmtpDeliveryRecord[] {
  const safeLimit = Math.min(MAX_SMTP_HISTORY, Math.max(1, Number(limit || 50)));
  return smtpDeliveries.slice(-safeLimit).reverse();
}

export function clearSmtpDeliveryHistory(): void {
  smtpDeliveries.length = 0;
  smtpSeq = 0;
}

export function getSmtpQueueStats() {
  let pending = 0;
  let retrying = 0;
  let sent = 0;
  let failed = 0;
  for (const r of smtpDeliveries) {
    if (r.status === 'pending') pending += 1;
    else if (r.status === 'retrying') retrying += 1;
    else if (r.status === 'sent') sent += 1;
    else if (r.status === 'failed') failed += 1;
  }
  return { pending, retrying, depth: pending + retrying, sent, failed };
}

export function notifyAdminsSecurityAlertEmail(event: string, details: string): void {
  if (!isSmtpConfigured()) return;
  for (const user of db.users.values()) {
    if (user.is_active && user.role === 'admin' && user.notify_email && user.email) {
      enqueueSmtpEmail({
        to: user.email,
        subject: `[Круг Security] ${event}`,
        text: `Зафиксировано событие безопасности: ${event}\nДетали: ${details}\nВремя: ${new Date().toISOString()}`,
      });
    }
  }
}

export function notifyMentionEmails(chatId: number, senderName: string, body: string, memberIds: number[]): void {
  if (!isSmtpConfigured()) return;
  const mentions = new Set(
    Array.from(body.matchAll(/@([A-Za-z0-9_.-]{3,32})/g)).map((m) => m[1].toLowerCase())
  );
  if (mentions.size === 0) return;

  for (const uid of memberIds) {
    const user = db.users.get(uid);
    if (user && user.is_active && user.notify_email && user.email && mentions.has(user.username.toLowerCase())) {
      enqueueSmtpEmail({
        to: user.email,
        subject: `[Круг] Упоминание от ${senderName}`,
        text: `Пользователь ${senderName} упомянул вас в чате #${chatId}:\n\n${body}`,
      });
    }
  }
}
