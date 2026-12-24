import { WebSocket } from 'ws';
import { invalidateLocalSessionByHash, invalidateLocalUserSessions } from './auth.ts';
import { getRedisClient } from './cache.ts';
import { listChatMemberIdsFromDb } from './db/repository.ts';
import { getChatMembers } from './store.ts';
import { getCurrentTraceContext, startSpan } from './telemetry.ts';
import {
  activeConnections,
  evaluateBackpressure,
  hasAnyUserRealtimeConnection,
  INSTANCE_ID,
  realtimeStats,
  recordUserReplayEvent,
  setPresence,
  socketMeta,
  SSE_MAX_BUFFERED_BYTES,
  SSE_TYPING_BACKPRESSURE_BYTES,
  sseBackpressured,
  sseConnections,
  sseMeta,
  WS_MAX_BUFFERED_BYTES,
  WS_PUBSUB_CHANNEL,
  WS_TYPING_BACKPRESSURE_BYTES,
  type DisconnectRealtimeOptions,
} from './wsState.ts';

let subscribedClient: ReturnType<typeof getRedisClient> = null;

function deliverSerializedFrameToUser(
  userId: number,
  serialized: string,
  seq: number | null,
  isTyping: boolean
): void {
  const sockets = activeConnections.get(userId);
  if (sockets) {
    let closedSlowWs = false;
    for (const ws of Array.from(sockets)) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const buffered = typeof ws.bufferedAmount === 'number' ? ws.bufferedAmount : 0;
      const decision = evaluateBackpressure(
        buffered,
        isTyping,
        WS_TYPING_BACKPRESSURE_BYTES,
        WS_MAX_BUFFERED_BYTES
      );
      if (decision === 'drop_typing') {
        realtimeStats.droppedTypingWs += 1;
        continue;
      }
      if (decision === 'close_slow') {
        realtimeStats.slowClosedWs += 1;
        sockets.delete(ws);
        closedSlowWs = true;
        try {
          ws.close(4408, 'Медленный клиент (backpressure)');
        } catch {
          try {
            ws.terminate();
          } catch {
            // Ignore terminate errors
          }
        }
        continue;
      }
      ws.send(serialized);
    }
    if (sockets.size === 0) {
      activeConnections.delete(userId);
    }
    if (closedSlowWs && !hasAnyUserRealtimeConnection(userId)) {
      setPresence(userId, false);
    }
  }

  const streams = sseConnections.get(userId);
  if (streams) {
    const sseFrame = seq !== null ? `id: ${seq}\ndata: ${serialized}\n\n` : `data: ${serialized}\n\n`;
    for (const res of Array.from(streams)) {
      if (res.writableEnded || res.destroyed) continue;
      const writableLen =
        typeof (res as unknown as { writableLength?: number }).writableLength === 'number'
          ? (res as unknown as { writableLength: number }).writableLength
          : 0;
      if (isTyping && (sseBackpressured.has(res) || writableLen > SSE_TYPING_BACKPRESSURE_BYTES)) {
        realtimeStats.droppedTypingSse += 1;
        continue;
      }
      if (!isTyping && writableLen > SSE_MAX_BUFFERED_BYTES) {
        realtimeStats.slowClosedSse += 1;
        const meta = sseMeta.get(res);
        try {
          res.end();
        } catch {
          // Ignore close errors
        }
        meta?.cleanup();
        continue;
      }
      const ok = res.write(sseFrame);
      if (!ok) {
        sseBackpressured.add(res);
        res.once('drain', () => {
          sseBackpressured.delete(res);
        });
      }
    }
  }
}

export function sendToUser(userId: number, payload: unknown): void {
  const { serialized, seq, isTyping } = recordUserReplayEvent(userId, payload);
  deliverSerializedFrameToUser(userId, serialized, seq, isTyping);
}

async function deliverChatLocal(chatId: number, payload: unknown, excludeUserId = 0): Promise<void> {
  let memberIds: number[];
  try {
    const databaseMemberIds = await listChatMemberIdsFromDb(chatId);
    memberIds = databaseMemberIds ?? getChatMembers(chatId).map((member) => member.user_id);
  } catch {
    // Realtime delivery must fail closed when authoritative membership cannot be checked.
    return;
  }
  for (const userId of memberIds) {
    if (userId !== excludeUserId) sendToUser(userId, payload);
  }
}

const chatDeliveryQueues = new Map<number, Promise<void>>();

function enqueueChatDelivery(chatId: number, payload: unknown, excludeUserId = 0): void {
  const previous = chatDeliveryQueues.get(chatId) ?? Promise.resolve();
  const next = previous.then(() => deliverChatLocal(chatId, payload, excludeUserId)).catch(() => undefined);
  chatDeliveryQueues.set(chatId, next);
  void next.then(() => {
    if (chatDeliveryQueues.get(chatId) === next) chatDeliveryQueues.delete(chatId);
  });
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
        .catch(() => {
          realtimeStats.pubsubPublishErrors += 1;
        });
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
            enqueueChatDelivery(msg.chatId, msg.payload, msg.excludeUserId || 0);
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

export function broadcastChat(chatId: number, payload: unknown, excludeUserId = 0): void {
  const activeTrace = getCurrentTraceContext();
  const eventName =
    payload && typeof payload === 'object' && 'event' in payload && typeof (payload as { event?: unknown }).event === 'string'
      ? (payload as { event: string }).event
      : 'message';
  const span = activeTrace
    ? startSpan(`ws.broadcast:${eventName}`, 'PRODUCER', {
        'messaging.system': 'websocket',
        'krug.chat_id': chatId,
        'krug.event': eventName,
      })
    : null;
  try {
    enqueueChatDelivery(chatId, payload, excludeUserId);
    const client = getRedisClient();
    if (client) {
      void client
        .publish(
          WS_PUBSUB_CHANNEL,
          JSON.stringify({ origin: INSTANCE_ID, chatId, payload, excludeUserId })
        )
        .catch(() => {
          realtimeStats.pubsubPublishErrors += 1;
        });
    }
    span?.end('OK');
  } catch (err) {
    span?.setError(err);
    span?.end('ERROR');
    throw err;
  }
}

export function notifyNewMessage(chatId: number, message: unknown, senderId: number): void {
  broadcastChat(chatId, { event: 'new_message', chat_id: chatId, message }, senderId);
}
