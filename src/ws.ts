import crypto from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Express, Request, Response } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import {
  consumeRealtimeTicketAsync,
  invalidateLocalSessionByHash,
  invalidateLocalUserSessions,
  isSafeSessionToken,
  parseCookies,
  tokenHash,
  validateSession,
  validateSessionAsync,
} from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { getRedisClient } from './cache.ts';
import { syncChatMember, syncMessage } from './db/repository.ts';
import { isAllowedOrigin, parseAllowedOriginsEnv } from './proxy.ts';
import { db, getChatMember, getChatMembers, isChatMember, nowIso } from './store.ts';

const activeConnections = new Map<number, Set<WebSocket>>();
const sseConnections = new Map<number, Set<Response>>();
const socketMeta = new WeakMap<WebSocket, { userId: number; tokenHash: string }>();
const sseMeta = new WeakMap<Response, { userId: number; tokenHash: string; cleanup: () => void }>();
const INSTANCE_ID = crypto.randomUUID();
const WS_PUBSUB_CHANNEL = 'krug:ws:broadcast';
const WS_MAX_PAYLOAD_BYTES = 64 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;
const SSE_HEARTBEAT_INTERVAL_MS = 20_000;
const PRESENCE_TTL_SECONDS = 90;
let subscribedClient: ReturnType<typeof getRedisClient> = null;

function parseCookieToken(cookieHeader: string | undefined): string {
  const token = parseCookies(cookieHeader)['krug_session'] || '';
  return isSafeSessionToken(token) ? token : '';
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

export interface DisconnectRealtimeOptions {
  userId?: number;
  tokenHash?: string;
  reason?: 'logout' | 'session_revoked' | 'user_blocked' | 'sessions_revoked';
  broadcast?: boolean;
}

function closeLocalRealtimeConnections(opts: {
  userId?: number;
  tokenHash?: string;
  reason?: string;
}): { closedWs: number; closedSse: number } {
  let closedWs = 0;
  let closedSse = 0;
  const affectedUserIds = new Set<number>();

  const targetUserIds =
    opts.userId !== undefined
      ? [opts.userId]
      : Array.from(new Set([...activeConnections.keys(), ...sseConnections.keys()]));

  for (const uid of targetUserIds) {
    const wsSet = activeConnections.get(uid);
    if (wsSet) {
      for (const ws of Array.from(wsSet)) {
        const meta = socketMeta.get(ws);
        if (opts.tokenHash && meta?.tokenHash !== opts.tokenHash) {
          continue;
        }
        wsSet.delete(ws);
        affectedUserIds.add(uid);
        closedWs += 1;
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(4401, 'Сессия завершена');
          } else {
            ws.terminate();
          }
        } catch {
          // Ignore close errors on half-open sockets
        }
      }
      if (wsSet.size === 0) {
        activeConnections.delete(uid);
      }
    }

    const sseSet = sseConnections.get(uid);
    if (sseSet) {
      for (const res of Array.from(sseSet)) {
        const meta = sseMeta.get(res);
        if (opts.tokenHash && meta?.tokenHash !== opts.tokenHash) {
          continue;
        }
        affectedUserIds.add(uid);
        closedSse += 1;
        try {
          if (!res.writableEnded && !res.destroyed) {
            res.write(
              `data: ${JSON.stringify({
                event: 'session_revoked',
                reason: opts.reason || 'session_revoked',
              })}\n\n`
            );
            res.end();
          }
        } catch {
          // Ignore stream errors on already closed responses
        }
        if (meta?.cleanup) {
          meta.cleanup();
        } else {
          sseSet.delete(res);
        }
      }
      if (sseSet.size === 0) {
        sseConnections.delete(uid);
      }
    }
  }

  for (const uid of affectedUserIds) {
    if (!hasAnyUserRealtimeConnection(uid)) {
      setPresence(uid, false);
    }
  }

  return { closedWs, closedSse };
}

export function disconnectRealtimeSessions(opts: DisconnectRealtimeOptions): {
  closedWs: number;
  closedSse: number;
} {
  const result = closeLocalRealtimeConnections({
    userId: opts.userId,
    tokenHash: opts.tokenHash,
    reason: opts.reason,
  });

  if (opts.broadcast !== false) {
    const client = getRedisClient();
    if (client) {
      void client
        .publish(
          WS_PUBSUB_CHANNEL,
          JSON.stringify({
            origin: INSTANCE_ID,
            type: 'revoke_realtime',
            userId: opts.userId,
            tokenHash: opts.tokenHash,
            reason: opts.reason || 'session_revoked',
          })
        )
        .catch(() => {});
    }
  }

  return result;
}

export function ensureWsPubSubSubscription(): void {
  const client = getRedisClient();
  if (!client || subscribedClient === client) return;
  subscribedClient = client;
  void client
    .subscribe(WS_PUBSUB_CHANNEL, (raw) => {
      try {
        const msg = JSON.parse(raw) as {
          origin?: string;
          type?: string;
          userId?: number;
          tokenHash?: string;
          reason?: string;
          chatId?: number;
          payload?: unknown;
          excludeUserId?: number;
        };
        if (msg.origin && msg.origin !== INSTANCE_ID) {
          if (msg.type === 'revoke_realtime') {
            if (msg.tokenHash) {
              invalidateLocalSessionByHash(msg.tokenHash);
            } else if (typeof msg.userId === 'number') {
              invalidateLocalUserSessions(msg.userId, msg.reason === 'user_blocked');
            }
            closeLocalRealtimeConnections({
              userId: msg.userId,
              tokenHash: msg.tokenHash,
              reason: msg.reason,
            });
          } else if (msg.chatId) {
            deliverChatLocal(msg.chatId, msg.payload, msg.excludeUserId || 0);
          }
        }
      } catch {
        // Ignore malformed Pub/Sub message
      }
    })
    .catch(() => {
      if (subscribedClient === client) {
        subscribedClient = null;
      }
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
    if (req.query.token !== undefined) {
      res.status(401).json({ detail: 'Передача токена в URL запрещена' });
      return;
    }

    let userId: number | null = null;
    let th = '';

    if (req.query.ticket !== undefined) {
      const ticket = typeof req.query.ticket === 'string' ? req.query.ticket.trim() : '';
      const consumed = await consumeRealtimeTicketAsync(ticket);
      if (!consumed) {
        res.status(401).json({ detail: 'Недействительный или истекший realtime-тикет' });
        return;
      }
      userId = consumed.userId;
      th = consumed.tokenHash;
    } else {
      const authHeader = req.headers.authorization || '';
      let token = '';
      if (authHeader.startsWith('Bearer ')) {
        token = authHeader.slice(7).trim();
      } else {
        token = parseCookieToken(req.headers.cookie);
      }

      if (!isSafeSessionToken(token)) {
        res.status(401).json({ detail: 'Требуется авторизация' });
        return;
      }

      userId = await validateSessionAsync(token);
      if (userId === null) {
        res.status(401).json({ detail: 'Недействительный токен' });
        return;
      }
      th = tokenHash(token);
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

    sseMeta.set(res, { userId, tokenHash: th, cleanup });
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
    if (url.searchParams.has('token')) {
      ws.close(4401, 'Передача токена в URL запрещена');
      return;
    }

    const hasTicket = url.searchParams.has('ticket');
    const rawTicket = hasTicket ? (url.searchParams.get('ticket') || '').trim() : '';
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const cookieToken = parseCookieToken(req.headers.cookie);
    const token = hasTicket ? '' : bearerToken || cookieToken;

    const earlyMessages: Array<Buffer | ArrayBuffer | Buffer[]> = [];
    let resolvedUserId: number | null = !hasTicket && isSafeSessionToken(token) ? validateSession(token) : null;
    let resolvedTokenHash = !hasTicket && token ? tokenHash(token) : '';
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

    const activateConnection = (userId: number, sessionTokenHash: string) => {
      if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return;
      initialized = true;
      resolvedUserId = userId;
      resolvedTokenHash = sessionTokenHash;
      socketUserIds.set(ws, userId);
      socketMeta.set(ws, { userId, tokenHash: sessionTokenHash });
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

    if (hasTicket) {
      if (!isSafeSessionToken(rawTicket)) {
        ws.close(4401, 'Требуется валидный тикет');
        return;
      }
      void consumeRealtimeTicketAsync(rawTicket).then((consumed) => {
        if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return;
        if (!consumed) {
          ws.close(4401, 'Недействительный или истекший realtime-тикет');
          return;
        }
        activateConnection(consumed.userId, consumed.tokenHash);
      });
      return;
    }

    if (resolvedUserId !== null) {
      activateConnection(resolvedUserId, resolvedTokenHash);
      return;
    }

    if (!isSafeSessionToken(token)) {
      ws.close(4401, 'Требуется валидный токен');
      return;
    }

    void validateSessionAsync(token).then((uid) => {
      if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return;
      if (uid === null) {
        ws.close(4401, 'Требуется валидный токен');
        return;
      }
      activateConnection(uid, resolvedTokenHash);
    });
  });
}
