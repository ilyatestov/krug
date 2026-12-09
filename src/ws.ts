import type { Server as HttpServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { validateSession } from './auth.ts';
import { db, nowIso } from './store.ts';

const activeConnections = new Map<number, Set<WebSocket>>();

function parseCookieToken(cookieHeader: string | undefined): string {
  if (!cookieHeader) return '';
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0 && part.slice(0, idx).trim() === 'krug_session') {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return '';
}

function setPresence(userId: number, online: boolean): void {
  db.presence.set(userId, {
    user_id: userId,
    is_online: online ? 1 : 0,
    last_seen_at: nowIso(),
  });
}

function sendToUser(userId: number, payload: unknown): void {
  const sockets = activeConnections.get(userId);
  if (!sockets) return;
  const serialized = JSON.stringify(payload);
  for (const ws of sockets) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(serialized);
    }
  }
}

export function getWsConnectionCount(): number {
  let total = 0;
  for (const set of activeConnections.values()) {
    total += set.size;
  }
  return total;
}

export function broadcastChat(chatId: number, payload: unknown, excludeUserId = 0): void {
  const memberIds = db.chatMembers
    .filter((m) => m.chat_id === chatId)
    .map((m) => m.user_id);

  for (const memberId of memberIds) {
    if (memberId !== excludeUserId) {
      sendToUser(memberId, payload);
    }
  }
}

export function notifyNewMessage(chatId: number, message: unknown, senderId: number): void {
  broadcastChat(chatId, { event: 'new_message', chat_id: chatId, message }, senderId);
}

export function attachWebSocket(server: HttpServer): void {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url || '/ws', 'http://localhost');
    const token = url.searchParams.get('token') || parseCookieToken(req.headers.cookie);
    const userId = validateSession(token);

    if (userId === null) {
      ws.close(4401, 'Требуется валидный токен');
      return;
    }

    let sockets = activeConnections.get(userId);
    const first = !sockets || sockets.size === 0;
    if (!sockets) {
      sockets = new Set();
      activeConnections.set(userId, sockets);
    }
    sockets.add(ws);
    if (first) {
      setPresence(userId, true);
    }

    ws.send(JSON.stringify({ event: 'connected', user_id: userId }));

    ws.on('message', (raw) => {
      let data: { event?: string; chat_id?: number; message_ids?: number[] };
      try {
        data = JSON.parse(raw.toString());
      } catch {
        ws.send(JSON.stringify({ event: 'error', detail: 'Ожидается JSON' }));
        return;
      }

      if (data.event === 'ping') {
        ws.send(JSON.stringify({ event: 'pong' }));
      } else if (data.event === 'typing' && data.chat_id) {
        const sender = db.users.get(userId);
        broadcastChat(
          Number(data.chat_id),
          {
            event: 'typing',
            chat_id: Number(data.chat_id),
            user_id: userId,
            username: sender ? sender.display_name || sender.username : '',
          },
          userId
        );
      } else if (data.event === 'read' && data.chat_id && Array.isArray(data.message_ids)) {
        const chatId = Number(data.chat_id);
        const now = nowIso();
        let marked = 0;
        for (const mid of data.message_ids) {
          const msg = db.messages.get(Number(mid));
          if (msg && msg.chat_id === chatId && !msg.read_at) {
            msg.read_at = now;
            marked += 1;
          }
        }
        const member = db.chatMembers.find((m) => m.chat_id === chatId && m.user_id === userId);
        if (member) member.last_read_at = now;
        ws.send(JSON.stringify({ event: 'read_ok', marked }));
        broadcastChat(chatId, { event: 'messages_read', chat_id: chatId, reader_id: userId, message_ids: data.message_ids }, userId);
      } else {
        ws.send(JSON.stringify({ event: 'error', detail: `Неизвестное событие: ${data.event}` }));
      }
    });

    ws.on('close', () => {
      const userSockets = activeConnections.get(userId);
      if (userSockets) {
        userSockets.delete(ws);
        if (userSockets.size === 0) {
          activeConnections.delete(userId);
          setPresence(userId, false);
        }
      }
    });
  });
}
