import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { requireUser, type AuthenticatedRequest } from './auth.ts';
import { ensureChatMemberAsync, isSystemAdmin } from './chatService.ts';
import { isChatMemberOrAdminFromDb } from './db/repository.ts';
import { db, isChatMember, nowIso } from './store.ts';

export interface CallTransport {
  broadcastChat: (chatId: number, payload: unknown, excludeUserId?: number) => void;
  sendToUser: (userId: number, payload: unknown) => void;
}

export const callsRouter = Router();

export type CallMode = 'audio' | 'video';

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface CallParticipantState {
  user_id: number;
  username: string;
  display_name: string | null;
  avatar_path: string | null;
  audio: boolean;
  video: boolean;
  screen: boolean;
  joined_at: string;
}

export interface CallRoom {
  call_id: string;
  chat_id: number;
  mode: CallMode;
  created_by: number;
  started_at: string;
  participants: Map<number, CallParticipantState>;
}

export interface CallWsInboundPayload {
  event?: string;
  chat_id?: number;
  to_user_id?: number;
  mode?: string;
  audio?: boolean;
  video?: boolean;
  screen?: boolean;
  signal_type?: string;
  payload?: unknown;
}

const MAX_SIGNAL_PAYLOAD_BYTES = 64 * 1024;
const VALID_SIGNAL_TYPES = new Set(['offer', 'answer', 'candidate']);
const DEFAULT_ICE_SERVERS: IceServerConfig[] = [{ urls: 'stun:stun.l.google.com:19302' }];
export const DEFAULT_ADAPTIVE_BITRATE = {
  audio_bps: 32_000,
  video_low_bps: 250_000,
  video_mid_bps: 650_000,
  video_high_bps: 1_500_000,
};

const activeCallRooms = new Map<number, CallRoom>();

export function resetCallRoomsForTests(): void {
  activeCallRooms.clear();
}

export function isValidIceUrl(url: string): boolean {
  return /^(?:stun|turns?):[A-Za-z0-9.:[\]-]+(?:\?.*)?$/i.test(url.trim());
}

export function resolveIceTransportPolicy(raw = process.env['KRUG_WEBRTC_ICE_TRANSPORT_POLICY']): 'all' | 'relay' {
  return String(raw || '').trim().toLowerCase() === 'relay' ? 'relay' : 'all';
}

export function resolveTurnTtlSeconds(raw = process.env['KRUG_TURN_TTL_SECONDS']): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 3600;
  return Math.min(86_400, Math.max(60, Math.floor(parsed)));
}

export function buildTurnCredentials(
  userId: number,
  options: {
    urlsRaw?: string;
    secret?: string;
    ttlSeconds?: number;
    nowSeconds?: number;
  } = {}
): IceServerConfig | null {
  const rawUrls = String(options.urlsRaw ?? process.env['KRUG_TURN_URLS'] ?? '').trim();
  const secret = String(options.secret ?? process.env['KRUG_TURN_SECRET'] ?? '').trim();
  if (!rawUrls || !secret) return null;

  const urls = rawUrls
    .split(',')
    .map((u) => u.trim())
    .filter((u) => /^turns?:/i.test(u) && isValidIceUrl(u));
  if (urls.length === 0) return null;

  const ttl = resolveTurnTtlSeconds(options.ttlSeconds !== undefined ? String(options.ttlSeconds) : undefined);
  const nowSec = options.nowSeconds !== undefined ? Math.floor(options.nowSeconds) : Math.floor(Date.now() / 1000);
  const expiresAt = nowSec + ttl;
  const safeUid = Number.isInteger(userId) && userId > 0 ? userId : 0;
  const username = `${expiresAt}:${safeUid}`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');

  return {
    urls: urls.length === 1 ? urls[0] : urls,
    username,
    credential,
  };
}

export function hasTurnServer(servers: IceServerConfig[]): boolean {
  return servers.some((s) => {
    const list = Array.isArray(s.urls) ? s.urls : [s.urls];
    return list.some((u) => /^turns?:/i.test(String(u).trim()));
  });
}

export function parseConfiguredIceServers(rawEnv = process.env['KRUG_WEBRTC_ICE_SERVERS']): IceServerConfig[] {
  const raw = String(rawEnv || '').trim();
  if (!raw) return DEFAULT_ICE_SERVERS;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_ICE_SERVERS;
    const valid: IceServerConfig[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const urlsRaw = obj.urls;
      let urls: string | string[] | null = null;
      if (typeof urlsRaw === 'string' && isValidIceUrl(urlsRaw)) {
        urls = urlsRaw.trim();
      } else if (Array.isArray(urlsRaw)) {
        const cleanUrls = urlsRaw
          .filter((u): u is string => typeof u === 'string' && isValidIceUrl(u))
          .map((u) => u.trim());
        if (cleanUrls.length > 0) urls = cleanUrls;
      }
      if (!urls) continue;
      const entry: IceServerConfig = { urls };
      if (typeof obj.username === 'string' && obj.username.length <= 256) {
        entry.username = obj.username;
      }
      if (typeof obj.credential === 'string' && obj.credential.length <= 512) {
        entry.credential = obj.credential;
      }
      valid.push(entry);
    }
    return valid.length > 0 ? valid : DEFAULT_ICE_SERVERS;
  } catch {
    return DEFAULT_ICE_SERVERS;
  }
}

export function buildEffectiveCallConfig(userId: number) {
  const baseServers = parseConfiguredIceServers();
  const turnEntry = buildTurnCredentials(userId);
  const iceServers = turnEntry ? [...baseServers, turnEntry] : baseServers;
  const ttlSeconds = resolveTurnTtlSeconds();
  return {
    ice_servers: iceServers,
    ice_transport_policy: resolveIceTransportPolicy(),
    turn_configured: hasTurnServer(iceServers),
    ice_ttl_seconds: ttlSeconds,
    adaptive_bitrate: DEFAULT_ADAPTIVE_BITRATE,
  };
}

export function serializeCallRoom(room: CallRoom | undefined, chatId: number) {
  if (!room) {
    return {
      active: false,
      chat_id: chatId,
      call_id: null,
      mode: null,
      created_by: null,
      started_at: null,
      participants: [] as CallParticipantState[],
    };
  }
  return {
    active: true,
    chat_id: room.chat_id,
    call_id: room.call_id,
    mode: room.mode,
    created_by: room.created_by,
    started_at: room.started_at,
    participants: Array.from(room.participants.values()).sort((a, b) =>
      a.joined_at.localeCompare(b.joined_at)
    ),
  };
}

function getParticipantMeta(userId: number) {
  const user = db.users.get(userId);
  return {
    user_id: userId,
    username: user?.username || `user_${userId}`,
    display_name: user?.display_name || null,
    avatar_path: user?.avatar_path || null,
  };
}

function canAccessChat(chatId: number, userId: number): boolean {
  if (!Number.isInteger(chatId) || chatId <= 0) return false;
  if (!db.chats.has(chatId)) return false;
  return isChatMember(chatId, userId) || isSystemAdmin(userId);
}

function leaveCallRoomInternal(
  chatId: number,
  userId: number,
  transport: CallTransport,
  reason: 'left' | 'disconnected' = 'left'
): boolean {
  const room = activeCallRooms.get(chatId);
  if (!room || !room.participants.has(userId)) return false;

  room.participants.delete(userId);
  transport.broadcastChat(chatId, {
    event: 'call_participant_left',
    chat_id: chatId,
    call_id: room.call_id,
    user_id: userId,
    reason,
  });

  if (room.participants.size === 0) {
    activeCallRooms.delete(chatId);
    transport.broadcastChat(chatId, {
      event: 'call_ended',
      chat_id: chatId,
      call_id: room.call_id,
      reason,
    });
    transport.broadcastChat(chatId, {
      event: 'call_state',
      ...serializeCallRoom(undefined, chatId),
    });
  } else {
    transport.broadcastChat(chatId, {
      event: 'call_state',
      ...serializeCallRoom(room, chatId),
    });
  }
  return true;
}

export function removeUserFromAllCalls(userId: number, transport: CallTransport): number {
  let removed = 0;
  for (const chatId of Array.from(activeCallRooms.keys())) {
    if (leaveCallRoomInternal(chatId, userId, transport, 'disconnected')) {
      removed += 1;
    }
  }
  return removed;
}

export function getActiveCallSnapshot(chatId: number) {
  return serializeCallRoom(activeCallRooms.get(chatId), chatId);
}

export function handleCallWsEvent(
  userId: number,
  data: CallWsInboundPayload,
  sendJson: (payload: unknown) => void,
  transport: CallTransport,
  authorizedChatId?: number,
  authorizedRecipientId?: number
): boolean {
  const evt = String(data.event || '');
  if (!evt.startsWith('call_')) return false;

  const chatId = Number(data.chat_id);
  if (authorizedChatId !== chatId && !canAccessChat(chatId, userId)) {
    sendJson({ event: 'error', detail: 'Доступ к звонку в этом чате запрещен' });
    return true;
  }

  if (evt === 'call_join') {
    const mode: CallMode = data.mode === 'video' ? 'video' : 'audio';
    const audio = data.audio !== false;
    const video = data.video !== undefined ? Boolean(data.video) : mode === 'video';
    const screen = Boolean(data.screen);

    let room = activeCallRooms.get(chatId);
    let created = false;
    if (!room) {
      created = true;
      room = {
        call_id: crypto.randomUUID(),
        chat_id: chatId,
        mode,
        created_by: userId,
        started_at: nowIso(),
        participants: new Map(),
      };
      activeCallRooms.set(chatId, room);
    } else if (mode === 'video' && room.mode === 'audio') {
      room.mode = 'video';
    }

    const alreadyJoined = room.participants.has(userId);
    const meta = getParticipantMeta(userId);
    const participant: CallParticipantState = {
      ...meta,
      audio,
      video,
      screen,
      joined_at: room.participants.get(userId)?.joined_at || nowIso(),
    };
    room.participants.set(userId, participant);

    const statePayload = serializeCallRoom(room, chatId);
    sendJson({ event: 'call_state', ...statePayload });
    transport.broadcastChat(chatId, { event: 'call_state', ...statePayload });

    if (!alreadyJoined) {
      transport.broadcastChat(
        chatId,
        {
          event: 'call_participant_joined',
          chat_id: chatId,
          call_id: room.call_id,
          participant,
        },
        userId
      );
    }
    if (created) {
      transport.broadcastChat(
        chatId,
        {
          event: 'call_incoming',
          chat_id: chatId,
          call_id: room.call_id,
          mode: room.mode,
          from_user: meta,
          started_at: room.started_at,
        },
        userId
      );
    }
    return true;
  }

  if (evt === 'call_leave') {
    const left = leaveCallRoomInternal(chatId, userId, transport, 'left');
    if (!left) {
      sendJson({ event: 'call_state', ...serializeCallRoom(activeCallRooms.get(chatId), chatId) });
    }
    return true;
  }

  if (evt === 'call_media_state') {
    const room = activeCallRooms.get(chatId);
    const existing = room?.participants.get(userId);
    if (!room || !existing) {
      sendJson({ event: 'error', detail: 'Вы не участвуете в активном звонке' });
      return true;
    }
    if (typeof data.audio === 'boolean') existing.audio = data.audio;
    if (typeof data.video === 'boolean') existing.video = data.video;
    if (typeof data.screen === 'boolean') existing.screen = data.screen;
    if (existing.video || existing.screen) room.mode = 'video';
    transport.broadcastChat(chatId, { event: 'call_state', ...serializeCallRoom(room, chatId) });
    return true;
  }

  if (evt === 'call_decline') {
    const room = activeCallRooms.get(chatId);
    if (!room) return true;
    transport.broadcastChat(
      chatId,
      {
        event: 'call_declined',
        chat_id: chatId,
        call_id: room.call_id,
        user_id: userId,
      },
      userId
    );
    return true;
  }

  if (evt === 'call_signal') {
    const room = activeCallRooms.get(chatId);
    if (!room || !room.participants.has(userId)) {
      sendJson({ event: 'error', detail: 'Сначала присоединитесь к звонку' });
      return true;
    }
    const toUserId = Number(data.to_user_id);
    if (!Number.isInteger(toUserId) || toUserId <= 0 || toUserId === userId) {
      sendJson({ event: 'error', detail: 'Некорректный получатель сигнала' });
      return true;
    }
    if (!room.participants.has(toUserId) ||
        (authorizedRecipientId !== toUserId && !canAccessChat(chatId, toUserId))) {
      sendJson({ event: 'error', detail: 'Получатель не участвует в этом звонке' });
      return true;
    }
    const signalType = String(data.signal_type || '');
    if (!VALID_SIGNAL_TYPES.has(signalType)) {
      sendJson({ event: 'error', detail: 'Неподдерживаемый тип WebRTC-сигнала' });
      return true;
    }
    const serialized = JSON.stringify(data.payload ?? null);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SIGNAL_PAYLOAD_BYTES) {
      sendJson({ event: 'error', detail: 'Слишком большой размер WebRTC-сигнала' });
      return true;
    }
    transport.sendToUser(toUserId, {
      event: 'call_signal',
      chat_id: chatId,
      call_id: room.call_id,
      from_user_id: userId,
      to_user_id: toUserId,
      signal_type: signalType,
      payload: data.payload ?? null,
    });
    return true;
  }

  if (evt === 'call_invite') {
    const room = activeCallRooms.get(chatId);
    if (!room || !room.participants.has(userId)) {
      sendJson({ event: 'error', detail: 'Нет активного звонка для приглашения' });
      return true;
    }
    transport.broadcastChat(
      chatId,
      {
        event: 'call_incoming',
        chat_id: chatId,
        call_id: room.call_id,
        mode: room.mode,
        from_user: getParticipantMeta(userId),
        started_at: room.started_at,
      },
      userId
    );
    return true;
  }

  sendJson({ event: 'error', detail: `Неизвестное событие звонка: ${evt}` });
  return true;
}

callsRouter.get('/calls/config', requireUser, (req: AuthenticatedRequest, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(buildEffectiveCallConfig(req.userId!));
});

callsRouter.get('/calls/active', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const calls = [];
  try {
    for (const [chatId, room] of activeCallRooms.entries()) {
      const databaseAccess = await isChatMemberOrAdminFromDb(chatId, userId);
      const allowed = databaseAccess ?? (isChatMember(chatId, userId) || isSystemAdmin(userId));
      if (allowed) calls.push(serializeCallRoom(room, chatId));
    }
  } catch {
    res.status(503).json({ detail: 'Не удалось проверить доступ к активным звонкам' });
    return;
  }
  res.json({ calls });
});

callsRouter.get('/chats/:chat_id/call', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  if (!(await ensureChatMemberAsync(chatId, req.userId!, res))) return;
  res.json(getActiveCallSnapshot(chatId));
});
