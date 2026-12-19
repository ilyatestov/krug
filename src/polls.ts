import { Router, type Response } from 'express';
import { getClientIp, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { closePollTx, DatabasePersistenceError, votePollTx } from './db/repository.ts';
import { logAction } from './logging.ts';
import {
  db,
  getPollUserVotes,
  getPollVotes,
  nowIso,
  type PollRecord,
} from './store.ts';
import { broadcastChat } from './ws.ts';

export interface PollView {
  id: number;
  chat_id: number;
  message_id: number;
  creator_id: number;
  question: string;
  allows_multiple: boolean;
  is_closed: boolean;
  created_at: string;
  closed_at: string | null;
  total_votes: number;
  total_voters: number;
  my_option_ids: number[];
  options: Array<{ id: number; text: string; votes: number }>;
}

export function buildPollView(poll: PollRecord, viewerUserId?: number): PollView {
  const votes = getPollVotes(poll.id);
  const counts = new Map<number, number>();
  const uniqueVoters = new Set<number>();
  const myOptionIds: number[] = [];
  for (const v of votes) {
    counts.set(v.option_id, (counts.get(v.option_id) || 0) + 1);
    uniqueVoters.add(v.user_id);
    if (viewerUserId !== undefined && v.user_id === viewerUserId) {
      myOptionIds.push(v.option_id);
    }
  }
  return {
    id: poll.id,
    chat_id: poll.chat_id,
    message_id: poll.message_id,
    creator_id: poll.creator_id,
    question: poll.question,
    allows_multiple: poll.allows_multiple,
    is_closed: poll.is_closed,
    created_at: poll.created_at,
    closed_at: poll.closed_at,
    total_votes: votes.length,
    total_voters: uniqueVoters.size,
    my_option_ids: myOptionIds,
    options: poll.options.map((opt) => ({
      id: opt.id,
      text: opt.text,
      votes: counts.get(opt.id) || 0,
    })),
  };
}

export interface ParsedPollPayload {
  question: string;
  options: string[];
  allowsMultiple: boolean;
}

export function parsePollCreatePayload(rawBody: unknown): ParsedPollPayload {
  const body = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  const question = sanitizeText(String(body.question || '')).trim();
  if (!question || question.length > 300) {
    throw new Error('Укажите вопрос опроса (до 300 символов)');
  }
  const rawOptions = Array.isArray(body.options) ? body.options : [];
  const seen = new Set<string>();
  const options: string[] = [];
  for (const item of rawOptions) {
    const text = sanitizeText(String(item || '')).trim();
    if (!text) continue;
    if (text.length > 120) {
      throw new Error('Вариант ответа не должен превышать 120 символов');
    }
    const key = text.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      options.push(text);
    }
  }
  if (options.length < 2 || options.length > 10) {
    throw new Error('Укажите от 2 до 10 уникальных вариантов ответа');
  }
  return {
    question,
    options,
    allowsMultiple: Boolean(body.allows_multiple),
  };
}

export interface PollRouterDeps {
  requireUser: (req: AuthenticatedRequest, res: Response, next: () => void) => void;
  ensureChatMember: (chatId: number, userId: number, res: Response) => boolean | Promise<boolean>;
  getChatRole: (chatId: number, userId: number) => string | null;
  isSystemAdmin: (userId: number) => boolean;
  invalidateChatCache: (chatId: number) => void;
  createPollMessage: (params: {
    chatId: number;
    userId: number;
    question: string;
    options: string[];
    allowsMultiple: boolean;
  }) => Promise<Record<string, unknown> & { poll?: { id?: number } | null }>;
  getActionErrorStatus: (err: unknown) => number | null;
}

export function createPollRouter(deps: PollRouterDeps): Router {
  const router = Router({ mergeParams: true });

  router.post('/', deps.requireUser, async (req: AuthenticatedRequest, res: Response) => {
    const chatId = Number(req.params.chat_id);
    const userId = req.userId!;
    if (!(await deps.ensureChatMember(chatId, userId, res))) return;

    try {
      const parsed = parsePollCreatePayload(req.body);
      const payload = await deps.createPollMessage({
        chatId,
        userId,
        question: parsed.question,
        options: parsed.options,
        allowsMultiple: parsed.allowsMultiple,
      });
      logAction(userId, 'poll_created', `chat_id=${chatId} poll_id=${payload.poll?.id ?? 0}`, getClientIp(req));
      res.json(payload);
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      const actionStatus = deps.getActionErrorStatus(err);
      if (actionStatus) {
        res.status(actionStatus).json({ detail: (err as Error).message });
        return;
      }
      res.status(400).json({ detail: err instanceof Error ? err.message : 'Ошибка создания опроса' });
    }
  });

  router.post('/:poll_id/vote', deps.requireUser, async (req: AuthenticatedRequest, res: Response) => {
    const chatId = Number(req.params.chat_id);
    const pollId = Number(req.params.poll_id);
    const userId = req.userId!;
    if (!(await deps.ensureChatMember(chatId, userId, res))) return;

    const poll = db.polls.get(pollId);
    if (!poll || poll.chat_id !== chatId) {
      res.status(404).json({ detail: 'Опрос не найден' });
      return;
    }
    if (poll.is_closed) {
      res.status(400).json({ detail: 'Голосование в этом опросе уже закрыто' });
      return;
    }

    const validOptionIds = new Set(poll.options.map((o) => o.id));
    const currentUserVotes = getPollUserVotes(pollId, userId).map((v) => v.option_id);

    let nextOptionIds: number[] = [];
    if (Array.isArray(req.body?.option_ids)) {
      const requested = req.body.option_ids.map(Number).filter((id: number) => Number.isInteger(id));
      for (const oid of requested) {
        if (!validOptionIds.has(oid)) {
          res.status(400).json({ detail: 'Указан несуществующий вариант ответа' });
          return;
        }
      }
      nextOptionIds = Array.from(new Set(requested));
      if (!poll.allows_multiple && nextOptionIds.length > 1) {
        res.status(400).json({ detail: 'В этом опросе можно выбрать только один вариант' });
        return;
      }
    } else {
      const optionId = Number(req.body?.option_id);
      if (!Number.isInteger(optionId) || !validOptionIds.has(optionId)) {
        res.status(400).json({ detail: 'Укажите корректный option_id' });
        return;
      }
      if (poll.allows_multiple) {
        const nextSet = new Set(currentUserVotes);
        if (nextSet.has(optionId)) nextSet.delete(optionId);
        else nextSet.add(optionId);
        nextOptionIds = Array.from(nextSet);
      } else {
        nextOptionIds = currentUserVotes.includes(optionId) && currentUserVotes.length === 1 ? [] : [optionId];
      }
    }

    try {
      await votePollTx(pollId, userId, nextOptionIds, nowIso());
      deps.invalidateChatCache(chatId);
      schedulePersistenceFlush();

      broadcastChat(
        chatId,
        {
          event: 'poll_updated',
          chat_id: chatId,
          message_id: poll.message_id,
          poll: buildPollView(poll),
          voter_id: userId,
          voter_option_ids: nextOptionIds,
        },
        0
      );

      res.json({ poll: buildPollView(poll, userId) });
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      res.status(500).json({ detail: 'Ошибка голосования в опросе' });
    }
  });

  router.post('/:poll_id/close', deps.requireUser, async (req: AuthenticatedRequest, res: Response) => {
    const chatId = Number(req.params.chat_id);
    const pollId = Number(req.params.poll_id);
    const userId = req.userId!;
    if (!(await deps.ensureChatMember(chatId, userId, res))) return;

    const poll = db.polls.get(pollId);
    if (!poll || poll.chat_id !== chatId) {
      res.status(404).json({ detail: 'Опрос не найден' });
      return;
    }

    const role = deps.getChatRole(chatId, userId);
    const canClose = poll.creator_id === userId || role === 'owner' || role === 'admin' || deps.isSystemAdmin(userId);
    if (!canClose) {
      res.status(403).json({ detail: 'Недостаточно прав для закрытия опроса' });
      return;
    }

    try {
      if (!poll.is_closed) {
        await closePollTx(poll, nowIso());
        deps.invalidateChatCache(chatId);
        schedulePersistenceFlush();
      }

      broadcastChat(
        chatId,
        { event: 'poll_updated', chat_id: chatId, message_id: poll.message_id, poll: buildPollView(poll) },
        0
      );
      res.json({ poll: buildPollView(poll, userId) });
    } catch (err) {
      if (err instanceof DatabasePersistenceError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      res.status(500).json({ detail: 'Ошибка закрытия опроса' });
    }
  });

  return router;
}
