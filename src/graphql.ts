import { Router, type Response } from 'express';
import {
  buildSchema,
  execute,
  GraphQLError,
  Kind,
  NoSchemaIntrospectionCustomRule,
  parse,
  specifiedRules,
  validate,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type SelectionSetNode,
  type ValidationRule,
} from 'graphql';
import { requireUser, sanitizeText, type AuthenticatedRequest } from './auth.ts';
import { schedulePersistenceFlush } from './backup.ts';
import { createChatMessage } from './chat.ts';
import { createChatWithMembersTx, hydrateChatsForUserFromDb, isDbPersistenceActive } from './db/repository.ts';
import { logAction } from './logging.ts';
import {
  db,
  getChatMessages,
  getUserChatIds,
  isChatMember,
} from './store.ts';
import { dispatchWebhook } from './webhooks.ts';

export const graphqlRouter = Router();

export const MAX_GRAPHQL_QUERY_LENGTH = 8192;
export const MAX_GRAPHQL_TOKENS = 1024;
export const MAX_GRAPHQL_DEPTH = 8;
export const MAX_GRAPHQL_ALIASES = 15;
export const MAX_GRAPHQL_FIELDS = 80;
export const MAX_GRAPHQL_COST = 100;

export interface GraphqlSecurityLimits {
  maxDepth?: number;
  maxAliases?: number;
  maxFields?: number;
  maxCost?: number;
  maxTokens?: number;
  allowIntrospection?: boolean;
  variables?: Record<string, unknown>;
  operationName?: string;
}

export interface GraphqlAstMetrics {
  maxDepth: number;
  aliasCount: number;
  fieldCount: number;
  cost: number;
}

export type GraphqlValidationResult =
  | { ok: true; document: DocumentNode; metrics: GraphqlAstMetrics }
  | { ok: false; errors: Array<{ message: string }> };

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

export function isGraphqlIntrospectionAllowed(): boolean {
  const flag = (process.env['KRUG_GRAPHQL_INTROSPECTION'] ?? '').trim().toLowerCase();
  if (flag === '1' || flag === 'true') return true;
  if (flag === '0' || flag === 'false') return false;
  return process.env['NODE_ENV'] !== 'production';
}

function getNumericArgValue(
  field: FieldNode,
  argName: string,
  variables?: Record<string, unknown>,
): number | undefined {
  const arg = field.arguments?.find((item) => item.name.value === argName);
  if (!arg) return undefined;
  if (arg.value.kind === Kind.INT) {
    const parsed = Number.parseInt(arg.value.value, 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (arg.value.kind === Kind.VARIABLE && variables) {
    const raw = variables[arg.value.name.value];
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw;
    }
  }
  return undefined;
}

function getFieldCost(field: FieldNode, variables?: Record<string, unknown>): number {
  const name = field.name.value;
  if (name === 'chats') {
    return 10;
  }
  if (name === 'messages') {
    const requestedLimit = getNumericArgValue(field, 'limit', variables);
    const effectiveLimit = requestedLimit !== undefined
      ? Math.min(200, Math.max(1, Math.trunc(requestedLimit)))
      : 50;
    return 10 + Math.ceil(effectiveLimit / 25);
  }
  if (name === 'stats' || name === 'createChat' || name === 'sendMessage') {
    return 5;
  }
  if (name === '__schema' || name === '__type') {
    return 10;
  }
  return field.selectionSet ? 2 : 1;
}

class GraphqlLimitError extends Error {}

export function analyzeGraphqlDocument(
  document: DocumentNode,
  limits: GraphqlSecurityLimits = {},
): GraphqlAstMetrics {
  const maxDepthLimit = limits.maxDepth ?? MAX_GRAPHQL_DEPTH;
  const maxAliasesLimit = limits.maxAliases ?? MAX_GRAPHQL_ALIASES;
  const maxFieldsLimit = limits.maxFields ?? MAX_GRAPHQL_FIELDS;
  const maxCostLimit = limits.maxCost ?? MAX_GRAPHQL_COST;

  const fragments = new Map<string, FragmentDefinitionNode>();
  const operations: OperationDefinitionNode[] = [];

  for (const def of document.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(def.name.value, def);
    } else if (def.kind === Kind.OPERATION_DEFINITION) {
      operations.push(def);
    }
  }

  const metrics: GraphqlAstMetrics = {
    maxDepth: 0,
    aliasCount: 0,
    fieldCount: 0,
    cost: 0,
  };

  const inspectSelectionSet = (
    selectionSet: SelectionSetNode,
    currentDepth: number,
    visitedFragments: Set<string>,
  ): void => {
    for (const selection of selectionSet.selections) {
      if (selection.kind === Kind.FIELD) {
        const nextDepth = currentDepth + 1;
        if (nextDepth > metrics.maxDepth) {
          metrics.maxDepth = nextDepth;
        }
        if (metrics.maxDepth > maxDepthLimit) {
          throw new GraphqlLimitError(
            `Превышена допустимая глубина GraphQL-запроса (максимум ${maxDepthLimit})`,
          );
        }

        metrics.fieldCount += 1;
        if (metrics.fieldCount > maxFieldsLimit) {
          throw new GraphqlLimitError(
            `Превышено допустимое количество полей в GraphQL-запросе (максимум ${maxFieldsLimit})`,
          );
        }

        if (selection.alias) {
          metrics.aliasCount += 1;
          if (metrics.aliasCount > maxAliasesLimit) {
            throw new GraphqlLimitError(
              `Превышено допустимое количество алиасов в GraphQL-запросе (максимум ${maxAliasesLimit})`,
            );
          }
        }

        metrics.cost += getFieldCost(selection, limits.variables);
        if (metrics.cost > maxCostLimit) {
          throw new GraphqlLimitError(
            `Превышена допустимая сложность GraphQL-запроса (максимум ${maxCostLimit})`,
          );
        }

        if (selection.selectionSet) {
          inspectSelectionSet(selection.selectionSet, nextDepth, visitedFragments);
        }
        continue;
      }

      if (selection.kind === Kind.INLINE_FRAGMENT) {
        inspectSelectionSet(selection.selectionSet, currentDepth, visitedFragments);
        continue;
      }

      if (selection.kind === Kind.FRAGMENT_SPREAD) {
        const fragName = selection.name.value;
        if (visitedFragments.has(fragName)) {
          throw new GraphqlLimitError(`Обнаружен циклический фрагмент "${fragName}"`);
        }
        const fragment = fragments.get(fragName);
        if (!fragment) {
          continue;
        }
        const nextVisited = new Set(visitedFragments);
        nextVisited.add(fragName);
        inspectSelectionSet(fragment.selectionSet, currentDepth, nextVisited);
      }
    }
  };

  for (const op of operations) {
    inspectSelectionSet(op.selectionSet, 0, new Set<string>());
  }

  return metrics;
}

export function validateGraphqlQuery(
  query: string,
  opts: GraphqlSecurityLimits = {},
): GraphqlValidationResult {
  const maxTokens = opts.maxTokens ?? MAX_GRAPHQL_TOKENS;
  let document: DocumentNode;
  try {
    document = parse(query, { maxTokens });
  } catch (err) {
    const message = err instanceof GraphQLError
      ? err.message
      : 'Некорректный синтаксис GraphQL-запроса';
    return { ok: false, errors: [{ message }] };
  }

  const allowIntrospection = opts.allowIntrospection ?? isGraphqlIntrospectionAllowed();
  const validationRules: readonly ValidationRule[] = allowIntrospection
    ? specifiedRules
    : [...specifiedRules, NoSchemaIntrospectionCustomRule];

  const validationErrors = validate(schema, document, validationRules);
  if (validationErrors.length > 0) {
    return {
      ok: false,
      errors: validationErrors.map((err) => ({ message: err.message })),
    };
  }

  try {
    const metrics = analyzeGraphqlDocument(document, opts);
    return { ok: true, document, metrics };
  } catch (err) {
    const message = err instanceof Error
      ? err.message
      : 'GraphQL-запрос превышает допустимые ограничения сложности';
    return { ok: false, errors: [{ message }] };
  }
}

graphqlRouter.post('/', requireUser, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.userId!;
  const rawQuery = req.body?.query;
  const query = typeof rawQuery === 'string' ? rawQuery : '';

  if (!query.trim() || query.length > MAX_GRAPHQL_QUERY_LENGTH) {
    res.status(400).json({ errors: [{ message: 'Запрос query обязателен и не должен превышать 8 КБ' }] });
    return;
  }

  const rawVariables = req.body?.variables;
  if (
    rawVariables !== undefined &&
    rawVariables !== null &&
    (typeof rawVariables !== 'object' || Array.isArray(rawVariables))
  ) {
    res.status(400).json({ errors: [{ message: 'Поле variables должно быть JSON-объектом' }] });
    return;
  }
  const variables = (rawVariables && typeof rawVariables === 'object')
    ? rawVariables as Record<string, unknown>
    : undefined;

  const rawOperationName = req.body?.operationName;
  if (rawOperationName !== undefined && rawOperationName !== null && typeof rawOperationName !== 'string') {
    res.status(400).json({ errors: [{ message: 'Поле operationName должно быть строкой' }] });
    return;
  }
  const operationName = typeof rawOperationName === 'string' && rawOperationName.trim()
    ? rawOperationName
    : undefined;

  const validated = validateGraphqlQuery(query, { variables, operationName });
  if (!validated.ok) {
    res.status(400).json({ errors: validated.errors });
    return;
  }

  const rootValue = {
    me: () => {
      const u = db.users.get(userId);
      if (!u) return null;
      return { id: u.id, username: u.username, display_name: u.display_name, role: u.role };
    },
    chats: async (args: { archived?: number }) => {
      if (isDbPersistenceActive()) {
        await hydrateChatsForUserFromDb(userId);
      }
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
      return {
        users_total: db.users.size,
        chats_total: db.chats.size,
        messages_total: db.activeMessagesCount,
        files_total: db.files.size,
      };
    },
    createChat: async (args: { kind: string; title: string; topic?: string }) => {
      if (!['direct', 'group', 'topic'].includes(args.kind)) {
        throw new Error('Некорректный kind');
      }
      const title = sanitizeText(args.title);
      const topic = args.topic ? sanitizeText(args.topic) : null;
      const { chat } = await createChatWithMembersTx({
        kind: args.kind,
        title,
        description: null,
        topic,
        isPrivate: 0,
        userId,
      });
      schedulePersistenceFlush(true);
      logAction(userId, 'graphql_chat_created', `chat_id=${chat.id}`);
      dispatchWebhook('chat_created', chat);
      return chat;
    },
    sendMessage: async (args: { chatId: number; body: string }) => {
      return createChatMessage({
        chatId: args.chatId,
        userId,
        body: args.body,
      });
    },
  };

  const result = await execute({
    schema,
    document: validated.document,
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
