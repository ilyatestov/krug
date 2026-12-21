import { Router, type Response } from 'express';
import { requireUser, type AuthenticatedRequest } from './auth.ts';
import { ensureChatMemberAsync, MAX_MESSAGE_LENGTH } from './chatService.ts';
import { isChatMember, nowIso } from './store.ts';
import { sendToUser } from './ws.ts';

export interface UserDraftRecord {
  chat_id: number;
  text: string;
  updated_at: string;
}

const draftsByUser = new Map<number, Map<number, UserDraftRecord>>();

function parseValidTimestamp(raw: unknown): string {
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return nowIso();
}

export function clearAllDraftsForTests(): void {
  draftsByUser.clear();
}

export function getUserDrafts(userId: number): UserDraftRecord[] {
  const map = draftsByUser.get(userId);
  if (!map) return [];
  const out: UserDraftRecord[] = [];
  for (const draft of map.values()) {
    if (draft.text.trim() && isChatMember(draft.chat_id, userId)) {
      out.push(draft);
    }
  }
  out.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  return out;
}

export const draftsRouter = Router();

draftsRouter.get('/drafts', requireUser, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  res.json({ drafts: getUserDrafts(userId) });
});

draftsRouter.put('/:chat_id/draft', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!Number.isInteger(chatId) || chatId <= 0) {
    res.status(400).json({ detail: 'Некорректный ID чата' });
    return;
  }
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  const rawText = typeof req.body?.text === 'string' ? req.body.text : '';
  if (rawText.length > MAX_MESSAGE_LENGTH) {
    res.status(400).json({ detail: `Черновик не должен превышать ${MAX_MESSAGE_LENGTH} символов` });
    return;
  }

  const clientId = typeof req.body?.client_id === 'string' ? req.body.client_id.slice(0, 64) : null;
  const incomingUpdatedAt = parseValidTimestamp(req.body?.updated_at);
  const incomingMs = Date.parse(incomingUpdatedAt);

  let userMap = draftsByUser.get(userId);
  if (!userMap) {
    userMap = new Map<number, UserDraftRecord>();
    draftsByUser.set(userId, userMap);
  }

  const existing = userMap.get(chatId);
  if (existing && Date.parse(existing.updated_at) > incomingMs) {
    res.json({ draft: existing, stale: true });
    return;
  }

  const trimmed = rawText.trim();
  const next: UserDraftRecord = {
    chat_id: chatId,
    text: trimmed ? rawText : '',
    updated_at: incomingUpdatedAt,
  };

  if (!trimmed) {
    userMap.delete(chatId);
    if (userMap.size === 0) draftsByUser.delete(userId);
  } else {
    userMap.set(chatId, next);
  }

  sendToUser(userId, {
    event: 'draft_updated',
    chat_id: chatId,
    text: next.text,
    updated_at: next.updated_at,
    client_id: clientId,
  });

  res.json({ draft: next, stale: false });
});

draftsRouter.delete('/:chat_id/draft', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const chatId = Number(req.params.chat_id);
  const userId = req.userId!;
  if (!Number.isInteger(chatId) || chatId <= 0) {
    res.status(400).json({ detail: 'Некорректный ID чата' });
    return;
  }
  if (!(await ensureChatMemberAsync(chatId, userId, res))) return;

  const clientId =
    typeof req.body?.client_id === 'string'
      ? req.body.client_id.slice(0, 64)
      : typeof req.query.client_id === 'string'
        ? req.query.client_id.slice(0, 64)
        : null;
  const updatedAt = nowIso();
  const userMap = draftsByUser.get(userId);
  if (userMap) {
    userMap.delete(chatId);
    if (userMap.size === 0) draftsByUser.delete(userId);
  }

  sendToUser(userId, {
    event: 'draft_updated',
    chat_id: chatId,
    text: '',
    updated_at: updatedAt,
    client_id: clientId,
  });

  res.json({ chat_id: chatId, text: '', updated_at: updatedAt });
});
