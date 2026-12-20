import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Response } from 'express';
import type { WebSocket } from 'ws';
import { isSafeSessionToken, parseCookies } from './auth.ts';
import { getRedisClient } from './cache.ts';
import { isAllowedOrigin, parseAllowedOriginsEnv } from './proxy.ts';
import { nowIso, setPresenceRecord } from './store.ts';

export const MAX_USER_REPLAY_EVENTS = 200;
export const WS_TYPING_BACKPRESSURE_BYTES = 64 * 1024;
export const WS_MAX_BUFFERED_BYTES = 512 * 1024;
export const SSE_TYPING_BACKPRESSURE_BYTES = 64 * 1024;
export const SSE_MAX_BUFFERED_BYTES = 512 * 1024;

export const INSTANCE_ID = crypto.randomUUID();
export const WS_PUBSUB_CHANNEL = 'krug:ws:broadcast';
export const WS_MAX_PAYLOAD_BYTES = 64 * 1024;
export const WS_HEARTBEAT_INTERVAL_MS = 30_000;
export const SSE_HEARTBEAT_INTERVAL_MS = 20_000;
export const PRESENCE_TTL_SECONDS = 90;

export interface ReplayEntry {
  seq: number;
  payload: Record<string, unknown>;
}

export interface DisconnectRealtimeOptions {
  userId?: number;
  tokenHash?: string;
  reason?: 'logout' | 'session_revoked' | 'user_blocked' | 'sessions_revoked';
  broadcast?: boolean;
}

export const activeConnections = new Map<number, Set<WebSocket>>();
export const sseConnections = new Map<number, Set<Response>>();
export const socketMeta = new WeakMap<WebSocket, { userId: number; tokenHash: string }>();
export const sseMeta = new WeakMap<Response, { userId: number; tokenHash: string; cleanup: () => void }>();
export const sseBackpressured = new WeakSet<Response>();
export const userSeq = new Map<number, number>();
export const userReplayBuffers = new Map<number, ReplayEntry[]>();

export const realtimeStats = {
  replayedEvents: 0,
  replayGaps: 0,
  droppedTypingWs: 0,
  droppedTypingSse: 0,
  slowClosedWs: 0,
  slowClosedSse: 0,
  pubsubPublishErrors: 0,
};

export function getRealtimeInstanceId(): string {
  return INSTANCE_ID;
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

export function getRealtimeStats() {
  return {
    ...realtimeStats,
    ws_connections: getWsConnectionCount(),
    sse_connections: getSseConnectionCount(),
    buffered_users: userReplayBuffers.size,
  };
}

export function resetRealtimeStateForTests(): void {
  userSeq.clear();
  userReplayBuffers.clear();
  realtimeStats.replayedEvents = 0;
  realtimeStats.replayGaps = 0;
  realtimeStats.droppedTypingWs = 0;
  realtimeStats.droppedTypingSse = 0;
  realtimeStats.slowClosedWs = 0;
  realtimeStats.slowClosedSse = 0;
  realtimeStats.pubsubPublishErrors = 0;
}

export function parseSinceSeqParam(rawSeq: unknown, rawLastEventId?: unknown): number | null {
  const candidate =
    typeof rawSeq === 'string' && rawSeq.trim() !== ''
      ? rawSeq.trim()
      : typeof rawLastEventId === 'string' && rawLastEventId.trim() !== ''
        ? rawLastEventId.trim()
        : '';
  if (!candidate) return null;
  const parsed = Number(candidate);
  if (!Number.isInteger(parsed) || parsed < 0) return null;
  return parsed;
}

export function computeUserReplay(
  userId: number,
  sinceSeq: number | null,
  clientInstanceId?: string
): {
  latestSeq: number;
  events: ReplayEntry[];
  replayGap: boolean;
} {
  const latestSeq = userSeq.get(userId) || 0;
  if (sinceSeq === null) {
    return { latestSeq, events: [], replayGap: false };
  }
  const cleanClientInstance = typeof clientInstanceId === 'string' ? clientInstanceId.trim() : '';
  if (cleanClientInstance && cleanClientInstance !== INSTANCE_ID) {
    realtimeStats.replayGaps += 1;
    return { latestSeq, events: [], replayGap: true };
  }
  if (sinceSeq > latestSeq) {
    realtimeStats.replayGaps += 1;
    return { latestSeq, events: [], replayGap: true };
  }
  if (sinceSeq === latestSeq) {
    return { latestSeq, events: [], replayGap: false };
  }
  const buf = userReplayBuffers.get(userId) || [];
  const missed = buf.filter((entry) => entry.seq > sinceSeq);
  const earliestInBuf = buf.length > 0 ? buf[0].seq : null;
  const replayGap = earliestInBuf === null || earliestInBuf > sinceSeq + 1;
  if (replayGap) {
    realtimeStats.replayGaps += 1;
  }
  if (missed.length > 0) {
    realtimeStats.replayedEvents += missed.length;
  }
  return {
    latestSeq,
    events: missed,
    replayGap,
  };
}

export function parseCookieToken(cookieHeader: string | undefined): string {
  const token = parseCookies(cookieHeader)['krug_session'] || '';
  return isSafeSessionToken(token) ? token : '';
}

export function isWsOriginAllowed(origin: string | undefined, req: IncomingMessage): boolean {
  if (!origin) return true;
  const allowedOrigins = parseAllowedOriginsEnv(process.env['KRUG_ALLOWED_ORIGINS']);
  return isAllowedOrigin(origin, req.headers, allowedOrigins);
}

export function hasAnyUserRealtimeConnection(userId: number): boolean {
  const wsSet = activeConnections.get(userId);
  const sseSet = sseConnections.get(userId);
  return Boolean((wsSet && wsSet.size > 0) || (sseSet && sseSet.size > 0));
}

export function setPresence(userId: number, online: boolean): void {
  const lastSeen = nowIso();
  setPresenceRecord(userId, online, lastSeen);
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

export function isEphemeralEventName(eventName: string): boolean {
  return (
    eventName === 'typing' ||
    eventName === 'pong' ||
    eventName === 'read_ok' ||
    eventName === 'error' ||
    eventName === 'connected' ||
    eventName === 'resumed' ||
    eventName === 'session_revoked'
  );
}

export function recordUserReplayEvent(userId: number, payload: unknown): {
  serialized: string;
  seq: number | null;
  isTyping: boolean;
} {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { serialized: JSON.stringify(payload), seq: null, isTyping: false };
  }
  const obj = payload as Record<string, unknown>;
  const eventName = typeof obj.event === 'string' ? obj.event : '';
  const isTyping = eventName === 'typing';
  if (isEphemeralEventName(eventName)) {
    return { serialized: JSON.stringify(obj), seq: null, isTyping };
  }
  const seq = (userSeq.get(userId) || 0) + 1;
  userSeq.set(userId, seq);
  const stamped: Record<string, unknown> = {
    ...obj,
    seq,
    instance_id: INSTANCE_ID,
  };
  let buf = userReplayBuffers.get(userId);
  if (!buf) {
    buf = [];
    userReplayBuffers.set(userId, buf);
  }
  buf.push({ seq, payload: stamped });
  if (buf.length > MAX_USER_REPLAY_EVENTS) {
    buf.shift();
  }
  return { serialized: JSON.stringify(stamped), seq, isTyping };
}

export function evaluateBackpressure(
  bufferedBytes: number,
  isTyping: boolean,
  typingThresholdBytes: number,
  maxBufferedBytes: number
): 'send' | 'drop_typing' | 'close_slow' {
  if (isTyping && bufferedBytes > typingThresholdBytes) {
    return 'drop_typing';
  }
  if (!isTyping && bufferedBytes > maxBufferedBytes) {
    return 'close_slow';
  }
  return 'send';
}
