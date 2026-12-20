import type { Express, Request, Response } from 'express';
import {
  consumeRealtimeTicketAsync,
  isSafeSessionToken,
  tokenHash,
  validateSessionAsync,
} from './auth.ts';
import {
  computeUserReplay,
  hasAnyUserRealtimeConnection,
  INSTANCE_ID,
  parseCookieToken,
  parseSinceSeqParam,
  setPresence,
  SSE_HEARTBEAT_INTERVAL_MS,
  sseBackpressured,
  sseConnections,
  sseMeta,
} from './wsState.ts';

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

    const sinceSeq = parseSinceSeqParam(req.query.since_seq, req.headers['last-event-id']);
    const clientInstanceId = typeof req.query.instance_id === 'string' ? req.query.instance_id : undefined;
    const replay = computeUserReplay(userId, sinceSeq, clientInstanceId);

    const connectedPayload = {
      event: 'connected',
      user_id: userId,
      transport: 'sse',
      instance_id: INSTANCE_ID,
      latest_seq: replay.latestSeq,
      replayed_count: replay.events.length,
      replay_gap: replay.replayGap,
    };
    const connectedIdLine = replay.latestSeq > 0 ? `id: ${replay.latestSeq}\n` : '';
    res.write(`${connectedIdLine}data: ${JSON.stringify(connectedPayload)}\n\n`);

    for (const entry of replay.events) {
      if (res.writableEnded || res.destroyed) break;
      const ok = res.write(`id: ${entry.seq}\ndata: ${JSON.stringify(entry.payload)}\n\n`);
      if (!ok) {
        sseBackpressured.add(res);
        res.once('drain', () => {
          sseBackpressured.delete(res);
        });
      }
    }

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
