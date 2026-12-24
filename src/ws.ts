import type { Server as HttpServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import {
  consumeRealtimeTicketAsync,
  isSafeSessionToken,
  tokenHash,
  validateSession,
  validateSessionAsync,
} from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { handleCallWsEvent, removeUserFromAllCalls, type CallWsInboundPayload } from './calls.ts';
import { isChatMemberOrAdminFromDb, syncChatMember, syncMessage } from './db/repository.ts';
import { db, getChatMember, isChatMember, nowIso } from './store.ts';
import { withSpanSync } from './telemetry.ts';
import {
  activeConnections,
  computeUserReplay,
  evaluateBackpressure,
  getRealtimeInstanceId,
  getRealtimeStats,
  getSseConnectionCount,
  getWsConnectionCount,
  hasAnyUserRealtimeConnection,
  INSTANCE_ID,
  isWsOriginAllowed,
  MAX_USER_REPLAY_EVENTS,
  parseCookieToken,
  parseSinceSeqParam,
  resetRealtimeStateForTests,
  setPresence,
  socketMeta,
  SSE_MAX_BUFFERED_BYTES,
  SSE_TYPING_BACKPRESSURE_BYTES,
  WS_HEARTBEAT_INTERVAL_MS,
  WS_MAX_BUFFERED_BYTES,
  WS_MAX_PAYLOAD_BYTES,
  WS_TYPING_BACKPRESSURE_BYTES,
  type DisconnectRealtimeOptions,
} from './wsState.ts';
import {
  broadcastChat,
  disconnectRealtimeSessions,
  ensureWsPubSubSubscription,
  notifyNewMessage,
  sendToUser,
} from './wsDelivery.ts';
import { attachSseRoutes } from './wsSse.ts';

export {
  attachSseRoutes,
  broadcastChat,
  computeUserReplay,
  disconnectRealtimeSessions,
  ensureWsPubSubSubscription,
  evaluateBackpressure,
  getRealtimeInstanceId,
  getRealtimeStats,
  getSseConnectionCount,
  getWsConnectionCount,
  isWsOriginAllowed,
  MAX_USER_REPLAY_EVENTS,
  notifyNewMessage,
  resetRealtimeStateForTests,
  sendToUser,
  SSE_MAX_BUFFERED_BYTES,
  SSE_TYPING_BACKPRESSURE_BYTES,
  WS_MAX_BUFFERED_BYTES,
  WS_TYPING_BACKPRESSURE_BYTES,
  type DisconnectRealtimeOptions,
};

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

    const sinceSeq = parseSinceSeqParam(url.searchParams.get('since_seq'));
    const clientInstanceId = url.searchParams.get('instance_id') || undefined;

    const earlyMessages: Array<Buffer | ArrayBuffer | Buffer[]> = [];
    let inboundQueue: Promise<void> = Promise.resolve();
    let resolvedUserId: number | null = !hasTicket && isSafeSessionToken(token) ? validateSession(token) : null;
    let resolvedTokenHash = !hasTicket && token ? tokenHash(token) : '';
    let initialized = false;

    const handleInboundMessage = async (raw: Buffer | ArrayBuffer | Buffer[], userId: number) => {
      let data: {
        event?: string;
        chat_id?: number;
        message_ids?: number[];
        activity?: string;
        since_seq?: number | string;
        instance_id?: string;
      };
      try {
        data = JSON.parse(raw.toString());
      } catch {
        ws.send(JSON.stringify({ event: 'error', detail: 'Ожидается JSON' }));
        return;
      }

      const chatScopedEvent = data.event === 'typing' || data.event === 'read' ||
        (typeof data.event === 'string' && data.event.startsWith('call_'));
      const requestedChatId = Number(data.chat_id);
      let authoritativeChatAccess: boolean | null = null;
      let authoritativeRecipientId: number | undefined;
      if (chatScopedEvent && Number.isInteger(requestedChatId) && requestedChatId > 0) {
        try {
          authoritativeChatAccess = await isChatMemberOrAdminFromDb(requestedChatId, userId);
          if (data.event === 'call_signal') {
            const recipientId = Number((data as CallWsInboundPayload).to_user_id);
            if (Number.isInteger(recipientId) && recipientId > 0) {
              const recipientAccess = await isChatMemberOrAdminFromDb(requestedChatId, recipientId);
              if (recipientAccess === false) {
                ws.send(JSON.stringify({ event: 'error', detail: 'Получатель не является участником этого чата' }));
                return;
              }
              if (recipientAccess === true) authoritativeRecipientId = recipientId;
            }
          }
        } catch {
          ws.send(JSON.stringify({ event: 'error', detail: 'Не удалось проверить доступ к чату' }));
          return;
        }
        if (authoritativeChatAccess === false && data.event !== 'call_leave') {
          ws.send(JSON.stringify({ event: 'error', detail: 'Доступ к чату запрещен' }));
          return;
        }
      }

      const eventName = typeof data.event === 'string' && /^[a-z0-9_:-]{1,40}$/i.test(data.event) ? data.event : 'unknown';
      withSpanSync(
        `ws.inbound:${eventName}`,
        'CONSUMER',
        {
          'messaging.system': 'websocket',
          'messaging.operation': 'receive',
          'krug.event': eventName,
        },
        () => {
          const isMemberOrAdmin = (chatId: number) =>
            (authoritativeChatAccess === true && requestedChatId === chatId) ||
            db.users.get(userId)?.role === 'admin' || isChatMember(chatId, userId);

          if (data.event === 'ping') {
        setPresence(userId, true);
        ws.send(JSON.stringify({ event: 'pong' }));
      } else if (data.event === 'resume') {
        const requestedSeq = parseSinceSeqParam(
          data.since_seq !== undefined ? String(data.since_seq) : undefined
        );
        const replay = computeUserReplay(userId, requestedSeq, data.instance_id);
        ws.send(
          JSON.stringify({
            event: 'resumed',
            instance_id: INSTANCE_ID,
            latest_seq: replay.latestSeq,
            replayed_count: replay.events.length,
            replay_gap: replay.replayGap,
          })
        );
        for (const entry of replay.events) {
          if (ws.readyState !== WebSocket.OPEN) break;
          ws.send(JSON.stringify(entry.payload));
        }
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
      } else if (
        handleCallWsEvent(
          userId,
          data as CallWsInboundPayload,
          (payload) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify(payload));
            }
          },
          { broadcastChat, sendToUser },
          authoritativeChatAccess === true || data.event === 'call_leave' ? requestedChatId : undefined,
          authoritativeRecipientId
        )
      ) {
        return;
          } else {
            ws.send(JSON.stringify({ event: 'error', detail: `Неизвестное событие: ${data.event}` }));
          }
        }
      );
    };

    const enqueueInboundMessage = (raw: Buffer | ArrayBuffer | Buffer[], userId: number) => {
      inboundQueue = inboundQueue.then(() => handleInboundMessage(raw, userId)).catch(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ event: 'error', detail: 'Не удалось обработать событие realtime' }));
        }
      });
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

      const replay = computeUserReplay(userId, sinceSeq, clientInstanceId);
      ws.send(
        JSON.stringify({
          event: 'connected',
          user_id: userId,
          transport: 'ws',
          instance_id: INSTANCE_ID,
          latest_seq: replay.latestSeq,
          replayed_count: replay.events.length,
          replay_gap: replay.replayGap,
        })
      );
      for (const entry of replay.events) {
        if (ws.readyState !== WebSocket.OPEN) break;
        ws.send(JSON.stringify(entry.payload));
      }
      while (earlyMessages.length > 0) {
        const buffered = earlyMessages.shift();
        if (buffered !== undefined) {
          enqueueInboundMessage(buffered, userId);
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
      enqueueInboundMessage(raw, resolvedUserId);
    });

    ws.on('close', () => {
      if (resolvedUserId === null) return;
      const userSockets = activeConnections.get(resolvedUserId);
      if (userSockets) {
        userSockets.delete(ws);
        if (userSockets.size === 0) {
          activeConnections.delete(resolvedUserId);
          removeUserFromAllCalls(resolvedUserId, { broadcastChat, sendToUser });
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
