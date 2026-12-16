import { Router, type Response } from 'express';
import { buildSchema, graphql } from 'graphql';
import { requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { createChatMessage } from './chat.ts';
import { syncChat, syncChatMember } from './db/repository.ts';
import { logAction } from './logging.ts';
import {
  addChatMember,
  db,
  getChatMessages,
  getUserChatIds,
  isChatMember,
  nowIso,
} from './store.ts';
import { dispatchWebhook } from './webhooks.ts';

export const graphqlRouter = Router();

const schema = buildSchema(`
  type User {
    id: Int!
    username: String!
    display_name: String
    role: String!
  }

  type Chat {
    id: Int!
    kind: String!
    title: String
    topic: String
    is_archived: Int!
    created_at: String!
  }

  type Message {
    id: Int!
    chat_id: Int!
    sender_id: Int!
    sender_username: String
    body: String!
    msg_type: String
    file_id: Int
    reply_to: Int
    created_at: String!
  }

  type Stats {
    users_total: Int!
    chats_total: Int!
    messages_total: Int!
    files_total: Int!
  }

  type Query {
    me: User
    chats(archived: Int): [Chat!]!
    messages(chatId: Int!, limit: Int): [Message!]!
    stats: Stats
  }

  type Mutation {
    createChat(kind: String!, title: String!, topic: String): Chat!
    sendMessage(chatId: Int!, body: String!): Message!
  }
`);

graphqlRouter.post('/', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const query = String(req.body?.query || '');
  const variables = (req.body?.variables && typeof req.body.variables === 'object')
    ? req.body.variables as Record<string, unknown>
    : undefined;
  const operationName = req.body?.operationName ? String(req.body.operationName) : undefined;

  if (!query || query.length > 8192) {
    res.status(400).json({ errors: [{ message: 'Запрос query обязателен и не должен превышать 8 КБ' }] });
    return;
  }

  let depth = 0;
  let maxDepth = 0;
  for (const ch of query) {
    if (ch === '{') {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
    } else if (ch === '}') {
      depth -= 1;
    }
  }
  if (maxDepth > 8) {
    res.status(400).json({ errors: [{ message: 'Превышена допустимая глубина GraphQL-запроса' }] });
    return;
  }

  const rootValue = {
    me: () => {
      const u = db.users.get(userId);
      if (!u) return null;
      return { id: u.id, username: u.username, display_name: u.display_name, role: u.role };
    },
    chats: (args: { archived?: number }) => {
      const arch = args.archived ? 1 : 0;
      const chatIds = getUserChatIds(userId);
      return Array.from(chatIds)
        .map((id) => db.chats.get(id))
        .filter((c): c is NonNullable<typeof c> => Boolean(c && c.is_archived === arch));
    },
    messages: (args: { chatId: number; limit?: number }) => {
      const isAdmin = db.users.get(userId)?.role === 'admin';
      if (!isChatMember(args.chatId, userId) && !isAdmin) {
        throw new Error('Доступ запрещен');
      }
      const lim = Math.min(200, Math.max(1, args.limit || 50));
      return getChatMessages(args.chatId)
        .filter((m) => !m.is_deleted)
        .slice(-lim);
    },
    stats: () => {
      if (db.users.get(userId)?.role !== 'admin') {
        throw new Error('Требуются права администратора');
      }
      let activeMessages = 0;
      for (const m of db.messages.values()) {
        if (!m.is_deleted) activeMessages += 1;
      }
      return {
        users_total: db.users.size,
        chats_total: db.chats.size,
        messages_total: activeMessages,
        files_total: db.files.size,
      };
    },
    createChat: (args: { kind: string; title: string; topic?: string }) => {
      if (!['direct', 'group', 'topic'].includes(args.kind)) {
        throw new Error('Некорректный kind');
      }
      const title = sanitizeText(args.title);
      const topic = args.topic ? sanitizeText(args.topic) : null;
      const now = nowIso();
      const id = ++db.seq.chat;
      const chat = {
        id,
        kind: args.kind,
        title,
        description: null,
        topic,
        is_private: 0,
        is_archived: 0,
        pinned_message_id: null,
        pinned_message_ids: [],
        avatar_path: null,
        created_by: userId,
        created_at: now,
        updated_at: now,
      };
      db.chats.set(id, chat);
      syncChat(chat);
      const ownerMember = {
        chat_id: id,
        user_id: userId,
        role: 'owner',
        joined_at: now,
        last_read_at: null,
      };
      addChatMember(ownerMember);
      syncChatMember(ownerMember);
      schedulePersistenceFlush(true);
      logAction(userId, 'graphql_chat_created', `chat_id=${id}`);
      dispatchWebhook('chat_created', chat);
      return chat;
    },
    sendMessage: (args: { chatId: number; body: string }) => {
      return createChatMessage({
        chatId: args.chatId,
        userId,
        body: args.body,
      });
    },
  };

  const result = await graphql({
    schema,
    source: query,
    rootValue,
    variableValues: variables,
    operationName,
  });

  if (result.errors && result.errors.length > 0 && !result.data) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});
