import { Router, type Response } from 'express';
import { requireUser, type AuthenticatedRequest } from './auth.ts';
import { isSystemAdmin, resolveChatTitleForViewer } from './chatService.ts';
import {
  fetchChatAndMembersFromDb,
  fetchFileFromDb,
  isChatMemberOrAdminFromDb,
  isDbPersistenceActive,
  queryChatMessagesFromDb,
} from './db/repository.ts';
import {
  getWorkspaceDetailFromPostgres,
  getWorkspaceFromPostgres,
  getWorkspaceRoleFromPostgres,
  isPostgresWorkspacePersistenceActive,
  isSystemAdminFromPostgres,
} from './db/workspaceRepository.ts';
import { extractAllHttpUrls } from './linkPreview.ts';
import {
  db,
  getChatMembers,
  getChatMessages,
  isChatMember,
  type FileRecord,
  type MessageRecord,
} from './store.ts';

export const workspaceMediaRouter = Router();

const MAX_POSTGRES_WORKSPACE_MEDIA_MESSAGES = 10_000;

export type WorkspaceMediaKind = 'media' | 'files' | 'voice' | 'links';

export interface WorkspaceMediaItem {
  id: string;
  chat_id: number;
  chat_title: string;
  message_id: number;
  kind: WorkspaceMediaKind;
  created_at: string;
  sender_id: number;
  sender_username: string | null;
  body: string;
  file: { id: number; filename: string; mime_type: string; size: number } | null;
  voice_duration_sec: number | null;
  url: string | null;
  link_preview: MessageRecord['link_preview'];
}

function isImageFile(mimeType: string, filename: string): boolean {
  return (
    (mimeType || '').toLowerCase().startsWith('image/') ||
    /\.(png|jpe?g|gif|webp|bmp)$/i.test(filename || '')
  );
}

function matchesSearchQuery(item: WorkspaceMediaItem, queryLower: string): boolean {
  if (!queryLower) return true;
  return (
    (item.file?.filename || '').toLowerCase().includes(queryLower) ||
    (item.body || '').toLowerCase().includes(queryLower) ||
    (item.url || '').toLowerCase().includes(queryLower) ||
    (item.chat_title || '').toLowerCase().includes(queryLower) ||
    (item.sender_username || '').toLowerCase().includes(queryLower)
  );
}

function getSenderName(senderId: number): string | null {
  const sender = db.users.get(senderId);
  return sender ? sender.display_name || sender.username : null;
}

workspaceMediaRouter.get('/:workspace_id/media', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const wsId = Number(req.params.workspace_id);
  const userId = req.userId!;
  if (!Number.isInteger(wsId) || wsId <= 0) {
    res.status(404).json({ detail: 'Рабочее пространство не найдено' });
    return;
  }

  let linkedChatIds: number[] = [];
  let viewerIsSystemAdmin = false;

  if (isPostgresWorkspacePersistenceActive()) {
    try {
      const [ws, role, sysAdmin] = await Promise.all([
        getWorkspaceFromPostgres(wsId),
        getWorkspaceRoleFromPostgres(wsId, userId),
        isSystemAdminFromPostgres(userId),
      ]);
      if (!ws) {
        res.status(404).json({ detail: 'Рабочее пространство не найдено' });
        return;
      }
      if (!role && !sysAdmin) {
        res.status(403).json({ detail: 'Нет доступа к этому рабочему пространству' });
        return;
      }
      viewerIsSystemAdmin = sysAdmin;
      const detail = await getWorkspaceDetailFromPostgres(wsId, userId);
      linkedChatIds = (detail?.chats || []).map((c) => Number(c.chat_id)).filter((id) => id > 0);
    } catch {
      res.status(503).json({ detail: 'Сервис рабочих пространств временно недоступен' });
      return;
    }
  } else {
    const ws = db.workspaces.get(wsId);
    if (!ws) {
      res.status(404).json({ detail: 'Рабочее пространство не найдено' });
      return;
    }
    viewerIsSystemAdmin = isSystemAdmin(userId);
    const isMember = Boolean(db.workspaceMembers.get(wsId)?.get(userId));
    if (!isMember && !viewerIsSystemAdmin) {
      res.status(403).json({ detail: 'Нет доступа к этому рабочему пространству' });
      return;
    }
    const wsChats = db.workspaceChats.get(wsId);
    linkedChatIds = wsChats ? Array.from(wsChats.keys()).filter((id) => db.chats.has(id)) : [];
  }

  const rawTab = String(req.query.tab || 'all').toLowerCase();
  const tab = ['all', 'media', 'files', 'voice', 'links'].includes(rawTab) ? rawTab : 'all';
  const queryLower = String(req.query.q || '').trim().toLowerCase().slice(0, 120);
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 80)));

  const counts = { media: 0, files: 0, voice: 0, links: 0 };
  const collected: WorkspaceMediaItem[] = [];
  let accessibleChatCount = 0;
  let scannedMessageCount = 0;
  let scanTruncated = false;
  const fileMetadataCache = new Map<number, NonNullable<Awaited<ReturnType<typeof fetchFileFromDb>>> | null>();

  for (const chatId of linkedChatIds) {
    if (isDbPersistenceActive() && !db.chats.has(chatId)) {
      await fetchChatAndMembersFromDb(chatId);
    }
    const chat = db.chats.get(chatId);
    if (!chat) continue;
    // Re-check chat membership in PostgreSQL so a stale replica cache cannot expose revoked content.
    let databaseAccess: boolean | null;
    try {
      databaseAccess = await isChatMemberOrAdminFromDb(chatId, userId);
    } catch {
      res.status(503).json({ detail: 'Не удалось проверить доступ к материалам рабочего пространства' });
      return;
    }
    if (!(databaseAccess ?? isChatMember(chatId, userId)) && !viewerIsSystemAdmin) continue;
    accessibleChatCount += 1;

    const chatTitle = resolveChatTitleForViewer(chat, getChatMembers(chatId), userId) || `Чат #${chatId}`;
    let messages: MessageRecord[];
    if (isDbPersistenceActive()) {
      messages = [];
      let beforeId: number | null = null;
      while (scannedMessageCount < MAX_POSTGRES_WORKSPACE_MEDIA_MESSAGES) {
        const pageLimit = Math.min(200, MAX_POSTGRES_WORKSPACE_MEDIA_MESSAGES - scannedMessageCount);
        let page: MessageRecord[] | null;
        try {
          page = await queryChatMessagesFromDb({
            chatId, limit: pageLimit, beforeId, order: 'desc',
          });
        } catch {
          res.status(503).json({ detail: 'Не удалось получить материалы рабочего пространства' });
          return;
        }
        if (page === null) {
          res.status(503).json({ detail: 'Не удалось получить материалы рабочего пространства' });
          return;
        }
        messages.push(...page);
        scannedMessageCount += page.length;
        if (page.length > 0) beforeId = page[page.length - 1]!.id;
        if (page.length < pageLimit) break;
      }
      if (scannedMessageCount >= MAX_POSTGRES_WORKSPACE_MEDIA_MESSAGES) scanTruncated = true;
    } else {
      messages = getChatMessages(chatId);
    }

    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.is_deleted) continue;
      let file: FileRecord | null = null;
      if (m.file_id) {
        if (fileMetadataCache.has(m.file_id)) {
          file = fileMetadataCache.get(m.file_id) ?? null;
        } else if (isDbPersistenceActive()) {
          try {
            const databaseFile = await fetchFileFromDb(m.file_id);
            if (databaseFile === undefined) {
              res.status(503).json({ detail: 'Не удалось получить метаданные файлов рабочего пространства' });
              return;
            }
            file = databaseFile;
            fileMetadataCache.set(m.file_id, file);
          } catch {
            res.status(503).json({ detail: 'Не удалось получить метаданные файлов рабочего пространства' });
            return;
          }
        } else {
          file = db.files.get(m.file_id) ?? null;
          fileMetadataCache.set(m.file_id, file);
        }
      }
      const fileMeta = file
        ? { id: file.id, filename: file.filename, mime_type: file.mime_type, size: file.size }
        : null;
      const senderName = getSenderName(m.sender_id);

      const pushIfMatch = (item: WorkspaceMediaItem) => {
        if (!matchesSearchQuery(item, queryLower)) return;
        counts[item.kind] += 1;
        if (tab === 'all' || tab === item.kind) {
          collected.push(item);
        }
      };

      if (m.msg_type === 'voice') {
        pushIfMatch({
          id: `voice-${chatId}-${m.id}`,
          chat_id: chatId,
          chat_title: chatTitle,
          message_id: m.id,
          kind: 'voice',
          created_at: m.created_at,
          sender_id: m.sender_id,
          sender_username: senderName,
          body: m.body,
          file: fileMeta,
          voice_duration_sec: m.voice_duration_sec ?? null,
          url: null,
          link_preview: null,
        });
      } else if (file && isImageFile(file.mime_type, file.filename)) {
        pushIfMatch({
          id: `media-${chatId}-${m.id}`,
          chat_id: chatId,
          chat_title: chatTitle,
          message_id: m.id,
          kind: 'media',
          created_at: m.created_at,
          sender_id: m.sender_id,
          sender_username: senderName,
          body: m.body,
          file: fileMeta,
          voice_duration_sec: null,
          url: null,
          link_preview: null,
        });
      } else if (file) {
        pushIfMatch({
          id: `files-${chatId}-${m.id}`,
          chat_id: chatId,
          chat_title: chatTitle,
          message_id: m.id,
          kind: 'files',
          created_at: m.created_at,
          sender_id: m.sender_id,
          sender_username: senderName,
          body: m.body,
          file: fileMeta,
          voice_duration_sec: null,
          url: null,
          link_preview: null,
        });
      }

      const urls = extractAllHttpUrls(m.body);
      if (urls.length > 0) {
        urls.forEach((url, idx) => {
          pushIfMatch({
            id: `links-${chatId}-${m.id}-${idx}`,
            chat_id: chatId,
            chat_title: chatTitle,
            message_id: m.id,
            kind: 'links',
            created_at: m.created_at,
            sender_id: m.sender_id,
            sender_username: senderName,
            body: m.body,
            file: null,
            voice_duration_sec: null,
            url,
            link_preview: idx === 0 && m.link_preview?.url === url ? m.link_preview : null,
          });
        });
      }
    }
  }

  collected.sort((a, b) => {
    const tA = Date.parse(a.created_at || '') || 0;
    const tB = Date.parse(b.created_at || '') || 0;
    if (tB !== tA) return tB - tA;
    return b.message_id - a.message_id;
  });

  res.json({
    workspace_id: wsId,
    tab,
    q: queryLower,
    chat_count: accessibleChatCount,
    items: collected.slice(0, limit),
    counts,
    ...(isDbPersistenceActive() ? { truncated: scanTruncated } : {}),
  });
});
