import { isDatabaseConfigured, type db as pgDb } from './index.ts';
import type {
  ChatMemberRecord,
  ChatRecord,
  FileRecord,
  GroupMemberRecord,
  MessageEditRecord,
  MessageRecord,
  NotificationRecord,
  PollRecord,
  PollVoteRecord,
  SessionRecord,
  UserGroupRecord,
  UserRecord,
  WebhookRecord,
} from '../store.ts';

export class DatabasePersistenceError extends Error {
  statusCode: number;

  constructor(message = 'Ошибка сохранения в базу данных', statusCode = 503, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DatabasePersistenceError';
    this.statusCode = statusCode;
  }
}

export class DuplicateUsernameError extends Error {
  constructor(message = 'Пользователь с таким именем уже существует') {
    super(message);
    this.name = 'DuplicateUsernameError';
  }
}

export type SeqTableName =
  | 'users'
  | 'sessions'
  | 'chats'
  | 'chat_members'
  | 'messages'
  | 'message_edits'
  | 'files'
  | 'polls'
  | 'notifications'
  | 'user_groups'
  | 'webhooks'
  | 'webhook_deliveries'
  | 'audit_log';

export interface UserSyncExtra {
  uid?: string;
  oauthProvider?: string;
  oauthSubject?: string;
}

export interface DbMessagesQueryOptions {
  chatId: number;
  limit: number;
  offset?: number;
  beforeId?: number | null;
  afterId?: number | null;
  order?: 'asc' | 'desc';
  senderId?: number | null;
  dateFrom?: string | null;
  dateTo?: string | null;
}

export interface DbTxContext {
  nextId(table: SeqTableName): Promise<number>;
  findUserByUsername(username: string): Promise<UserRecord | null>;
  findUserById(userId: number): Promise<UserRecord | null>;
  upsertUser(user: UserRecord, extra?: UserSyncExtra): Promise<void>;
  insertSession(session: SessionRecord): Promise<void>;
  deleteSessionByHash(tokenHashStr: string): Promise<void>;
  deleteSessionsByUserId(userId: number): Promise<void>;
  findChatById(chatId: number): Promise<ChatRecord | null>;
  getChatPostAccessForShare?(chatId: number, userId: number): Promise<{
    isActiveUser: boolean;
    isSystemAdmin: boolean;
    isChatMember: boolean;
    chatKind: string;
    memberRole: string | null;
  } | null>;
  getFileUploadAccessForShare?(chatId: number, userId: number): Promise<{
    isActiveUser: boolean;
    isSystemAdmin: boolean;
    isChatMember: boolean;
  } | null>;
  markScheduledMessageSent?(input: {
    id: number;
    claimToken: string;
    chatId: number;
    senderId: number;
    messageId: number;
    now: string;
  }): Promise<boolean>;
  listChatMembers(chatId: number): Promise<ChatMemberRecord[]>;
  listChatMembersForShare?(chatId: number): Promise<ChatMemberRecord[]>;
  listUserChatIds(userId: number): Promise<number[]>;
  findFirstActiveWelcomeChat(): Promise<ChatRecord | null>;
  upsertChat(chat: ChatRecord): Promise<void>;
  deleteChat(chatId: number): Promise<void>;
  upsertChatMember(member: ChatMemberRecord): Promise<void>;
  deleteChatMember(chatId: number, userId: number): Promise<void>;
  findMessageById(messageId: number): Promise<MessageRecord | null>;
  queryChatMessages?(opts: DbMessagesQueryOptions): Promise<MessageRecord[]>;
  upsertMessage(msg: MessageRecord): Promise<void>;
  insertMessageEdit(edit: MessageEditRecord): Promise<void>;
  syncReaction(messageId: number, userId: number, emoji: string, added: boolean): Promise<void>;
  upsertPoll(poll: PollRecord): Promise<void>;
  replacePollVotes(pollId: number, userId: number, votes: PollVoteRecord[]): Promise<void>;
  insertFileWithinQuota?(
    file: FileRecord,
    actorUserId: number,
    storageKey: string | null,
    userQuotaBytes: number,
    chatQuotaBytes: number,
    now: Date
  ): Promise<'inserted' | 'user_quota' | 'chat_quota'>;
  upsertFile(file: FileRecord, storageKey: string | null): Promise<void>;
  updateFileIfUnchanged?(
    file: FileRecord,
    expected: { storageKey: string | null; keyId: string; ivB64: string; authTagB64: string; checksum: string },
    storageKey: string | null
  ): Promise<boolean>;
  deleteFileWithAccessReturning?(fileId: number, actorUserId: number): Promise<{ storageKey: string | null; checksum: string } | null>;
  deleteFileReturning?(fileId: number): Promise<{ storageKey: string | null; checksum: string } | null>;
  deleteFileIfUnreferencedReturning?(fileId: number): Promise<{ storageKey: string | null; checksum: string } | null>;
  processNextFileStorageGc?(deleteObject: (storageKey: string) => Promise<void>, now: Date): Promise<'deleted' | 'active' | 'empty' | 'retry'>;
  deleteFile(fileId: number): Promise<void>;
  insertNotifications(notifs: NotificationRecord[]): Promise<void>;
  upsertNotification(notif: NotificationRecord): Promise<void>;
  upsertUserGroup(group: UserGroupRecord): Promise<void>;
  insertGroupMember(member: GroupMemberRecord): Promise<void>;
  deleteGroupMember(groupId: number, userId: number): Promise<void>;
  upsertWebhook(w: WebhookRecord, channel?: string): Promise<void>;
  deleteWebhook(id: number): Promise<void>;
}

export interface DbBackend {
  transaction<T>(fn: (tx: DbTxContext) => Promise<T>): Promise<T>;
  read<T>(fn: (ctx: DbTxContext) => Promise<T>): Promise<T>;
}

export type DrizzleExecutor = Pick<typeof pgDb, 'select' | 'insert' | 'update' | 'delete' | 'execute'>;

let customDbBackendForTests: DbBackend | null = null;

export function getCustomDbBackendForTests(): DbBackend | null {
  return customDbBackendForTests;
}

export function setDbBackendForTests(backend: DbBackend | null): void {
  customDbBackendForTests = backend;
}

export function buildUserUpsertConflictSet(user: UserRecord, extra?: UserSyncExtra) {
  return {
    username: user.username,
    passwordHash: user.password_hash,
    salt: user.salt,
    role: user.role,
    displayName: user.display_name,
    avatarPath: user.avatar_path,
    bio: user.bio,
    email: user.email,
    phone: user.phone,
    privacyShowEmail: user.privacy_show_email,
    privacyShowPhone: user.privacy_show_phone,
    privacyOnlineVisible: user.privacy_online_visible,
    theme: user.theme,
    notifyEnabled: user.notify_enabled,
    notifyPush: user.notify_push,
    notifyEmail: user.notify_email,
    twoFactorSecret: user.two_factor_secret,
    twoFactorEnabled: user.two_factor_enabled,
    oauthProvider: extra?.oauthProvider || undefined,
    oauthSubject: extra?.oauthSubject || undefined,
    lastLoginAt: user.last_login_at ? new Date(user.last_login_at) : null,
    isActive: user.is_active,
  };
}

export function isDbPersistenceActive(): boolean {
  if (customDbBackendForTests) return true;
  if (!isDatabaseConfigured()) return false;
  if (process.env['KRUG_DISABLE_DB'] === '1') return false;
  if (process.env['KRUG_ENABLE_DB_TESTS'] === '1') return true;
  if (process.argv.some((arg) => arg.includes('.test.'))) return false;
  return true;
}
