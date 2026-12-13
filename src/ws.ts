import crypto from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { validateSession, validateSessionAsync } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { getRedisClient } from './cache.ts';
import { syncChatMember, syncMessage } from './db/repository.ts';
import { db, getChatMember, getChatMembers, isChatMember, nowIso } from './store.ts';

const activeConnections = new Map<number, Set<WebSocket>>();
const INSTANCE_ID = crypto.randomUUID();
const WS_PUBSUB_CHANNEL = 'krug:ws:broadcast';
const WS_MAX_PAYLOAD_BYTES = 64 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;
const PRESENCE_TTL_SECONDS = 90;
let pubsubSubscribed = false;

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

function getAllowedOrigins(): string[] {
  return (process.env['KRUG_ALLOWED_ORIGINS'] || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\//i.test(s));
}

export function isWsOriginAllowed(origin: string | undefined, req: IncomingMessage): boolean {
  if (!origin) return true;
  const allowedOrigins = getAllowedOrigins();
  if (allowedOrigins.length > 0) {
    return allowedOrigins.includes(origin);
  }
  const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim();
  if (!reqHost) return false;
  try {
    return new URL(origin).host === reqHost;
  } catch {
    return false;
  }
}

function setPresence(userId: number, online: boolean): void {
  const lastSeen = nowIso();
  db.presence.set(userId, {
    user_id: userId,
    is_online: online ? 1 : 0,
    last_seen_at: lastSeen,
  });
  const client = getRedisClient();
  if (client) {
    const key = `krug:presence:${userId}`;
    if (online) {
      void client
        .set(
          key,
          JSON.stringify({ user_id: userId, is_online: 1, instance_id: INSTANCE_ID, last_seen_at: lastSeen }),
          PRESENCE_TTL_SECONDS
        )
        .catch(() => {});
    } else {
      void client.del(key).catch(() => {});
    }
  }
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

function deliverChatLocal(chatId: number, payload: unknown, excludeUserId = 0): void {
  const members = getChatMembers(chatId);
  for (const member of members) {
    if (member.user_id !== excludeUserId) {
      sendToUser(member.user_id, payload);
    }
  }
}

export function ensureWsPubSubSubscription(): void {
  const client = getRedisClient();
  if (!client || pubsubSubscribed) return;
  pubsubSubscribed = true;
  void client
    .subscribe(WS_PUBSUB_CHANNEL, (raw) => {
      try {
        const msg = JSON.parse(raw) as {
          origin?: string;
          chatId: number;
          payload: unknown;
          excludeUserId?: number;
        };
        if (msg.origin && msg.origin !== INSTANCE_ID && msg.chatId) {
          deliverChatLocal(msg.chatId, msg.payload, msg.excludeUserId || 0);
        }
      } catch {
        // Ignore malformed Pub/Sub message
      }
    })
    .catch(() => {
      pubsubSubscribed = false;
    });
}

export function getWsConnectionCount(): number {
  let total = 0;
  for (const set of activeConnections.values()) {
    total += set.size;
  }
  return total;
}

export function broadcastChat(chatId: number, payload: unknown, excludeUserId = 0): void {
  deliverChatLocal(chatId, payload, excludeUserId);
  const client = getRedisClient();
  if (client) {
    void client
      .publish(
        WS_PUBSUB_CHANNEL,
        JSON.stringify({ origin: INSTANCE_ID, chatId, payload, excludeUserId })
      )
      .catch(() => {});
  }
}

export function notifyNewMessage(chatId: number, message: unknown, senderId: number): void {
  broadcastChat(chatId, { event: 'new_message', chat_id: chatId, message }, senderId);
}

export function attachWebSocket(server: HttpServer): void {
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    verifyClient: (info, done) => {
      if (!isWsOriginAllowed(info.origin, info.req)) {
        done(false, 403, 'Forbidden Origin');
        return;
      }
      done(true);
    },
  });
  ensureWsPubSubSubscription();
  wss.on('error', (err) => {
    console.error('[krug][ws] WebSocket server error:', err);
  });

  const aliveSockets = new WeakSet<WebSocket>();
  const socketUserIds = new WeakMap<WebSocket, number>();
  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (!aliveSockets.has(client)) {
        client.terminate();
        continue;
      }
      aliveSockets.delete(client);
      if (client.readyState === WebSocket.OPEN) {
        client.ping();
      }
    }
    for (const [uid, set] of activeConnections.entries()) {
      if (set.size > 0) {
        setPresence(uid, true);
      }
    }
  }, WS_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  wss.on('close', () => {
    clearInterval(heartbeat);
  });

  wss.on('connection', (ws, req) => {
    aliveSockets.add(ws);
    ws.on('error', () => {
      // Swallow socket-level protocol/payload errors so oversized frames do not crash the process
    });

    const url = new URL(req.url || '/ws', 'http://localhost');
    const token = url.searchParams.get('token') || parseCookieToken(req.headers.cookie);

    const earlyMessages: Array<Buffer | ArrayBuffer | Buffer[]> = [];
    let resolvedUserId: number | null = validateSession(token);
    let initialized = false;

    const handleInboundMessage = (raw: Buffer | ArrayBuffer | Buffer[], userId: number) => {
      let data: { event?: string; chat_id?: number; message_ids?: number[] };
      try {
        data = JSON.parse(raw.toString());
      } catch {
        ws.send(JSON.stringify({ event: 'error', detail: 'Ожидается JSON' }));
        return;
      }

      const isMemberOrAdmin = (chatId: number) =>
        db.users.get(userId)?.role === 'admin' || isChatMember(chatId, userId);

      if (data.event === 'ping') {
        setPresence(userId, true);
        ws.send(JSON.stringify({ event: 'pong' }));
      } else if (data.event === 'typing' && data.chat_id) {
        const chatId = Number(data.chat_id);
        if (!isMemberOrAdmin(chatId)) {
          ws.send(JSON.stringify({ event: 'error', detail: 'Доступ к чату запрещен' }));
          return;
        }
        const sender = db.users.get(userId);
        broadcastChat(
          chatId,
          {
            event: 'typing',
            chat_id: chatId,
            user_id: userId,
            username: sender ? sender.display_name || sender.username : '',
          },
          userId
        );
      } else if (data.event === 'read' && data.chat_id && Array.isArray(data.message_ids)) {
        const chatId = Number(data.chat_id);
        if (!isMemberOrAdmin(chatId)) {
          ws.send(JSON.stringify({ event: 'error', detail: 'Доступ к чату запрещен' }));
          return;
        }
        const now = nowIso();
        let marked = 0;
        for (const mid of data.message_ids) {
          const msg = db.messages.get(Number(mid));
          if (msg && msg.chat_id === chatId && !msg.read_at) {
            msg.read_at = now;
            syncMessage(msg);
            marked += 1;
          }
        }
        const member = getChatMember(chatId, userId);
        if (member) {
          member.last_read_at = now;
          syncChatMember(member);
        }
        if (marked > 0 || member) {
          schedulePersistenceFlush();
        }
        ws.send(JSON.stringify({ event: 'read_ok', marked }));
        broadcastChat(
          chatId,
          { event: 'messages_read', chat_id: chatId, reader_id: userId, message_ids: data.message_ids },
          userId
        );
      } else {
        ws.send(JSON.stringify({ event: 'error', detail: `Неизвестное событие: ${data.event}` }));
      }
    };

    const activateConnection = (userId: number) => {
      if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return;
      initialized = true;
      resolvedUserId = userId;
      socketUserIds.set(ws, userId);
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

      ws.send(JSON.stringify({ event: 'connected', user_id: userId, instance_id: INSTANCE_ID }));
      while (earlyMessages.length > 0) {
        const buffered = earlyMessages.shift();
        if (buffered !== undefined) {
          handleInboundMessage(buffered, userId);
        }
      }
    };

    ws.on('pong', () => {
      aliveSockets.add(ws);
      const uid = socketUserIds.get(ws);
      if (uid) setPresence(uid, true);
    });

    ws.on('message', (raw) => {
      if (!initialized || resolvedUserId === null) {
        earlyMessages.push(raw);
        return;
      }
      handleInboundMessage(raw, resolvedUserId);
    });

    ws.on('close', () => {
      if (resolvedUserId === null) return;
      const userSockets = activeConnections.get(resolvedUserId);
      if (userSockets) {
        userSockets.delete(ws);
        if (userSockets.size === 0) {
          activeConnections.delete(resolvedUserId);
          setPresence(resolvedUserId, false);
        }
      }
    });

    if (resolvedUserId !== null) {
      activateConnection(resolvedUserId);
      return;
    }

    if (!getRedisClient() || !token) {
      ws.close(4401, 'Требуется валидный токен');
      return;
    }

    void validateSessionAsync(token).then((uid) => {
      if (uid === null) {
        ws.close(4401, 'Требуется валидный токен');
        return;
      }
      activateConnection(uid);
    });
  });
}
