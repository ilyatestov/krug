import net from 'node:net';
import tls from 'node:tls';
import { db } from './store.ts';

export interface SmtpMessage {
  to: string;
  subject: string;
  text: string;
}

export function isSmtpConfigured(): boolean {
  return Boolean(process.env['KRUG_SMTP_HOST']);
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
    const cleanup = () => {
      sock.off('data', onData);
      sock.off('error', onErr);
    };
    sock.on('data', onData);
    sock.on('error', onErr);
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
  const host = process.env['KRUG_SMTP_HOST'];
  if (!host) return false;
  const port = Number(process.env['KRUG_SMTP_PORT'] || 587);
  const secure = process.env['KRUG_SMTP_SECURE'] === 'true' || port === 465;
  const user = process.env['KRUG_SMTP_USER'] || '';
  const pass = process.env['KRUG_SMTP_PASS'] || '';
  const from = sanitizeHeaderValue(process.env['KRUG_SMTP_FROM'] || user || 'noreply@krug.local');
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

export function notifyAdminsSecurityAlertEmail(event: string, details: string): void {
  if (!isSmtpConfigured()) return;
  for (const user of db.users.values()) {
    if (user.is_active && user.role === 'admin' && user.notify_email && user.email) {
      void sendSmtpEmail({
        to: user.email,
        subject: `[Круг Security] ${event}`,
        text: `Зафиксировано событие безопасности: ${event}\nДетали: ${details}\nВремя: ${new Date().toISOString()}`,
      }).catch(() => {});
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
      void sendSmtpEmail({
        to: user.email,
        subject: `[Круг] Упоминание от ${senderName}`,
        text: `Пользователь ${senderName} упомянул вас в чате #${chatId}:\n\n${body}`,
      }).catch(() => {});
    }
  }
}
