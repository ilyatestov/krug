import crypto from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Express, Request, Response } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { validateSession, validateSessionAsync } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { getRedisClient } from './cache.ts';
import { syncChatMember, syncMessage } from './db/repository.ts';
import { isAllowedOrigin, parseAllowedOriginsEnv } from './proxy.ts';
import { db, getChatMember, getChatMembers, isChatMember, nowIso } from './store.ts';

const activeConnections = new Map<number, Set<WebSocket>>();
const sseConnections = new Map<number, Set<Response>>();
const INSTANCE_ID = crypto.randomUUID();
const WS_PUBSUB_CHANNEL = 'krug:ws:broadcast';
const WS_MAX_PAYLOAD_BYTES = 64 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;
const SSE_HEARTBEAT_INTERVAL_MS = 20_000;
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

export function isWsOriginAllowed(origin: string | undefined, req: IncomingMessage): boolean {
  if (!origin) return true;
  const allowedOrigins = parseAllowedOriginsEnv(process.env['KRUG_ALLOWED_ORIGINS']);
  return isAllowedOrigin(origin, req.headers, allowedOrigins);
}

function hasAnyUserRealtimeConnection(userId: number): boolean {
  const wsSet = activeConnections.get(userId);
  const sseSet = sseConnections.get(userId);
  return Boolean((wsSet && wsSet.size > 0) || (sseSet && sseSet.size > 0));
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

export function sendToUser(userId: number, payload: unknown): void {
  const serialized = JSON.stringify(payload);
  const sockets = activeConnections.get(userId);
  if (sockets) {
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }
  const streams = sseConnections.get(userId);
  if (streams) {
    const sseFrame = `data: ${serialized}\n\n`;
    for (const res of streams) {
      if (!res.writableEnded && !res.destroyed) {
        res.write(sseFrame);
      }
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

export function getSseConnectionCount(): number {
  let total = 0;
  for (const set of sseConnections.values()) {
    total += set.size;
  }
  return total;
}

export function attachSseRoutes(app: Express): void {
  app.get('/events', async (req: Request, res: Response) => {
    const authHeader = req.headers.authorization || '';
    let token = '';
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else if (typeof req.query.token === 'string' && req.query.token.trim()) {
      token = req.query.token.trim();
    } else {
      token = parseCookieToken(req.headers.cookie);
    }

    if (!token) {
      res.status(401).json({ detail: 'Требуется авторизация' });
      return;
    }

    const userId = await validateSessionAsync(token);
    if (userId === null) {
      res.status(401).json({ detail: 'Недействительный токен' });
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const wasOnline = hasAnyUserRealtimeConnection(userId);
    let streams = sseConnections.get(userId);
    if (!streams) {
      streams = new Set();
      sseConnections.set(userId, streams);
    }
    streams.add(res);
    if (!wasOnline) {
      setPresence(userId, true);
    }

    res.write(
      `data: ${JSON.stringify({
        event: 'connected',
        user_id: userId,
        transport: 'sse',
        instance_id: INSTANCE_ID,
      })}\n\n`
    );

    const keepalive = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      res.write(': ping\n\n');
      setPresence(userId, true);
    }, SSE_HEARTBEAT_INTERVAL_MS);
    keepalive.unref();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(keepalive);
      const userStreams = sseConnections.get(userId);
      if (userStreams) {
        userStreams.delete(res);
        if (userStreams.size === 0) {
          sseConnections.delete(userId);
        }
      }
      if (!hasAnyUserRealtimeConnection(userId)) {
        setPresence(userId, false);
      }
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
  });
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
      let data: { event?: string; chat_id?: number; message_ids?: number[]; activity?: string };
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
        const activity = data.activity === 'recording_voice' ? 'recording_voice' : 'typing';
        broadcastChat(
          chatId,
          {
            event: 'typing',
            chat_id: chatId,
            user_id: userId,
            username: sender ? sender.display_name || sender.username : '',
            activity,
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
        let maxMsgCreatedAt = '';
        for (const mid of data.message_ids) {
          const msg = db.messages.get(Number(mid));
          if (msg && msg.chat_id === chatId && !msg.is_deleted) {
            if (msg.created_at > maxMsgCreatedAt) maxMsgCreatedAt = msg.created_at;
            if (msg.sender_id !== userId && !msg.read_at) {
              msg.read_at = now;
              syncMessage(msg);
              marked += 1;
            }
          }
        }
        const member = getChatMember(chatId, userId);
        const effectiveLastRead = maxMsgCreatedAt && maxMsgCreatedAt > now ? maxMsgCreatedAt : now;
        if (member) {
          if (!member.last_read_at || effectiveLastRead > member.last_read_at) {
            member.last_read_at = effectiveLastRead;
          }
          syncChatMember(member);
        }
        if (marked > 0 || member) {
          schedulePersistenceFlush();
        }
        ws.send(JSON.stringify({ event: 'read_ok', marked }));
        broadcastChat(
          chatId,
          {
            event: 'messages_read',
            chat_id: chatId,
            reader_id: userId,
            message_ids: data.message_ids,
            last_read_at: member?.last_read_at || effectiveLastRead,
          },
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
      const wasOnline = hasAnyUserRealtimeConnection(userId);
      let sockets = activeConnections.get(userId);
      if (!sockets) {
        sockets = new Set();
        activeConnections.set(userId, sockets);
      }
      sockets.add(ws);
      if (!wasOnline) {
        setPresence(userId, true);
      }

      ws.send(JSON.stringify({ event: 'connected', user_id: userId, transport: 'ws', instance_id: INSTANCE_ID }));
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
          if (!hasAnyUserRealtimeConnection(resolvedUserId)) {
            setPresence(resolvedUserId, false);
          }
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
