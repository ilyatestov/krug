import { relations, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').unique(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  salt: text('salt').notNull(),
  role: text('role').notNull().default('member'),
  displayName: text('display_name'),
  avatarPath: text('avatar_path'),
  bio: text('bio'),
  email: text('email'),
  phone: text('phone'),
  privacyShowEmail: integer('privacy_show_email').notNull().default(0),
  privacyShowPhone: integer('privacy_show_phone').notNull().default(0),
  privacyOnlineVisible: integer('privacy_online_visible').notNull().default(1),
  theme: text('theme').notNull().default('light'),
  notifyEnabled: integer('notify_enabled').notNull().default(1),
  notifyPush: integer('notify_push').notNull().default(1),
  notifyEmail: integer('notify_email').notNull().default(0),
  twoFactorSecret: text('two_factor_secret'),
  twoFactorEnabled: integer('two_factor_enabled').notNull().default(0),
  oauthProvider: text('oauth_provider'),
  oauthSubject: text('oauth_subject'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  isActive: integer('is_active').notNull().default(1),
}, (table) => [index('users_email_idx').on(table.email)]);

export const sessions = pgTable(
  'sessions',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ipAddress: text('ip_address').notNull().default(''),
    userAgent: text('user_agent').notNull().default(''),
  },
  (table) => [index('sessions_user_idx').on(table.userId)]
);

export const chats = pgTable('chats', {
  id: serial('id').primaryKey(),
  kind: text('kind').notNull().default('group'),
  title: text('title'),
  description: text('description'),
  topic: text('topic'),
  isPrivate: integer('is_private').notNull().default(0),
  isArchived: integer('is_archived').notNull().default(0),
  pinnedMessageId: integer('pinned_message_id'),
  pinnedMessageIds: text('pinned_message_ids'),
  avatarPath: text('avatar_path'),
  inviteToken: text('invite_token'),
  createdBy: integer('created_by')
    .notNull()
    .references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }),
}, (table) => [
  index('chats_title_idx').on(table.title),
  index('chats_invite_token_idx').on(table.inviteToken),
]);

export const chatMembers = pgTable(
  'chat_members',
  {
    id: serial('id').primaryKey(),
    chatId: integer('chat_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('member'),
    muted: integer('muted').notNull().default(0),
    isPinned: integer('is_pinned').notNull().default(0),
    pinnedAt: timestamp('pinned_at', { withTimezone: true }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
    lastReadAt: timestamp('last_read_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('chat_members_chat_user_uidx').on(table.chatId, table.userId),
    index('chat_members_user_idx').on(table.userId),
  ]
);

export const files = pgTable(
  'files',
  {
    id: serial('id').primaryKey(),
    uploaderId: integer('uploader_id')
      .notNull()
      .references(() => users.id),
    chatId: integer('chat_id').references(() => chats.id, { onDelete: 'set null' }),
    filename: text('filename').notNull(),
    mimeType: text('mime_type').notNull(),
    size: integer('size').notNull(),
    storedSize: integer('stored_size').notNull(),
    compressed: boolean('compressed').notNull().default(false),
    encrypted: boolean('encrypted').notNull().default(true),
    keyId: text('key_id').notNull().default('v1'),
    ivB64: text('iv_b64').notNull(),
    authTagB64: text('auth_tag_b64').notNull(),
    checksum: text('checksum').notNull(),
    scanStatus: text('scan_status').notNull().default('clean'),
    storageKey: text('storage_key'),
    dataB64: text('data_b64'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
  },
  (table) => [index('files_chat_idx').on(table.chatId), index('files_uploader_idx').on(table.uploaderId)]
);

export const messages = pgTable(
  'messages',
  {
    id: serial('id').primaryKey(),
    chatId: integer('chat_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    senderId: integer('sender_id')
      .notNull()
      .references(() => users.id),
    body: text('body').notNull(),
    msgType: text('msg_type').notNull().default('text'),
    fileId: integer('file_id').references(() => files.id, { onDelete: 'set null' }),
    replyTo: integer('reply_to'),
    forwardedFrom: integer('forwarded_from'),
    linkPreviewJson: text('link_preview_json'),
    voiceDurationSec: integer('voice_duration_sec'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    editedAt: timestamp('edited_at', { withTimezone: true }),
    readAt: timestamp('read_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    isDeleted: integer('is_deleted').notNull().default(0),
    deletedBy: integer('deleted_by'),
  },
  (table) => [
    index('messages_chat_created_idx').on(table.chatId, table.createdAt),
    index('messages_file_id_idx').on(table.fileId),
    index('messages_body_ru_gin_idx').using('gin', sql`to_tsvector('russian', ${table.body})`),
  ]
);

export const messageEdits = pgTable(
  'message_edits',
  {
    id: serial('id').primaryKey(),
    messageId: integer('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    oldBody: text('old_body').notNull(),
    editedAt: timestamp('edited_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('message_edits_msg_idx').on(table.messageId)]
);

export const reactions = pgTable(
  'reactions',
  {
    id: serial('id').primaryKey(),
    messageId: integer('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    emoji: text('emoji').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('reactions_msg_user_emoji_uidx').on(table.messageId, table.userId, table.emoji)]
);

export const notifications = pgTable(
  'notifications',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    chatId: integer('chat_id'),
    messageId: integer('message_id'),
    text: text('text').notNull(),
    isRead: integer('is_read').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('notifications_user_idx').on(table.userId)]
);

export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('push_subscriptions_user_idx').on(table.userId)]
);

export const userGroups = pgTable('user_groups', {
  id: serial('id').primaryKey(),
  name: text('name').notNull().unique(),
  description: text('description'),
  createdBy: integer('created_by')
    .notNull()
    .references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const groupMembers = pgTable(
  'group_members',
  {
    id: serial('id').primaryKey(),
    groupId: integer('group_id')
      .notNull()
      .references(() => userGroups.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('group_members_group_user_uidx').on(table.groupId, table.userId)]
);

export const webhooks = pgTable('webhooks', {
  id: serial('id').primaryKey(),
  url: text('url').notNull(),
  event: text('event').notNull(),
  channel: text('channel').notNull().default('generic'),
  secret: text('secret'),
  isActive: integer('is_active').notNull().default(1),
  createdBy: integer('created_by')
    .notNull()
    .references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: serial('id').primaryKey(),
    webhookId: integer('webhook_id')
      .notNull()
      .references(() => webhooks.id, { onDelete: 'cascade' }),
    event: text('event').notNull(),
    statusCode: integer('status_code'),
    ok: boolean('ok').notNull().default(false),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('webhook_deliveries_hook_idx').on(table.webhookId)]
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id'),
    action: text('action').notNull(),
    details: text('details').notNull().default(''),
    ipAddress: text('ip_address').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('audit_log_user_idx').on(table.userId)]
);

export const polls = pgTable(
  'polls',
  {
    id: serial('id').primaryKey(),
    chatId: integer('chat_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    messageId: integer('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    creatorId: integer('creator_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    question: text('question').notNull(),
    optionsJson: text('options_json').notNull(),
    allowsMultiple: boolean('allows_multiple').notNull().default(false),
    isClosed: boolean('is_closed').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (table) => [
    index('polls_chat_idx').on(table.chatId),
    uniqueIndex('polls_message_uidx').on(table.messageId),
  ]
);

export const pollVotes = pgTable(
  'poll_votes',
  {
    id: serial('id').primaryKey(),
    pollId: integer('poll_id')
      .notNull()
      .references(() => polls.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    optionId: integer('option_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('poll_votes_poll_user_opt_uidx').on(table.pollId, table.userId, table.optionId),
    index('poll_votes_poll_idx').on(table.pollId),
  ]
);

export const chatTasks = pgTable(
  'chat_tasks',
  {
    id: serial('id').primaryKey(),
    chatId: integer('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    isDone: integer('is_done').notNull().default(0),
    createdBy: integer('created_by').notNull().references(() => users.id),
    assigneeId: integer('assignee_id').references(() => users.id, { onDelete: 'set null' }),
    dueDate: date('due_date', { mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    completedBy: integer('completed_by').references(() => users.id, { onDelete: 'set null' }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    check('chat_tasks_is_done_check', sql`${table.isDone} IN (0, 1)`),
    index('chat_tasks_chat_done_id_idx').on(table.chatId, table.isDone, table.id),
    index('chat_tasks_assignee_due_idx').on(table.assigneeId, table.dueDate),
  ]
);
export const workspaces = pgTable(
  'workspaces',
  {
    id: serial('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description'),
    color: text('color').notNull(),
    ownerId: integer('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    inviteCode: text('invite_code').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('workspaces_invite_code_uidx').on(table.inviteCode),
    index('workspaces_owner_idx').on(table.ownerId),
  ]
);

export const workspaceMembers = pgTable(
  'workspace_members',
  {
    workspaceId: integer('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('member'),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('workspace_members_role_check', sql`${table.role} IN ('owner', 'admin', 'member')`),
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    index('workspace_members_user_idx').on(table.userId),
  ]
);

export const workspaceChats = pgTable(
  'workspace_chats',
  {
    workspaceId: integer('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
    chatId: integer('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
    addedBy: integer('added_by').notNull().references(() => users.id),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.chatId] }),
    index('workspace_chats_chat_idx').on(table.chatId),
  ]
);

export const scheduledMessages = pgTable(
  'scheduled_messages',
  {
    id: serial('id').primaryKey(),
    chatId: integer('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
    senderId: integer('sender_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    replyTo: integer('reply_to'),
    sendAt: timestamp('send_at', { withTimezone: true }).notNull(),
    status: text('status').notNull().default('pending'),
    error: text('error'),
    sentMessageId: integer('sent_message_id'),
    claimToken: text('claim_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('scheduled_messages_status_v2_check', sql`${table.status} IN ('pending', 'processing', 'sent', 'failed')`),
    index('scheduled_messages_status_send_at_idx').on(table.status, table.sendAt),
    index('scheduled_messages_processing_lease_idx').on(table.status, table.leaseUntil),
    index('scheduled_messages_chat_sender_status_idx').on(table.chatId, table.senderId, table.status, table.sendAt),
  ]
);


export const organizations = pgTable(
  'organizations',
  {
    id: serial('id').primaryKey(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    ownerId: integer('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    storageQuotaMb: integer('storage_quota_mb').notNull().default(1024),
    retentionDays: integer('retention_days').notNull().default(365),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('organizations_slug_uidx').on(table.slug),
    index('organizations_owner_idx').on(table.ownerId),
    check('organizations_storage_quota_mb_check', sql`${table.storageQuotaMb} BETWEEN 10 AND 102400`),
    check('organizations_retention_days_check', sql`${table.retentionDays} BETWEEN 0 AND 3650`),
  ]
);

export const organizationMembers = pgTable(
  'organization_members',
  {
    organizationId: integer('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('member'),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.userId] }),
    check('organization_members_role_check', sql`${table.role} IN ('owner', 'admin', 'member')`),
    index('organization_members_user_idx').on(table.userId),
  ]
);

export const organizationWorkspaces = pgTable(
  'organization_workspaces',
  {
    organizationId: integer('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    workspaceId: integer('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
    linkedBy: integer('linked_by').notNull().references(() => users.id),
    linkedAt: timestamp('linked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.workspaceId] }),
    uniqueIndex('organization_workspaces_workspace_uidx').on(table.workspaceId),
    index('organization_workspaces_org_idx').on(table.organizationId),
  ]
);

export const organizationAudit = pgTable(
  'organization_audit',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    username: text('username'),
    action: text('action').notNull(),
    details: text('details').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('organization_audit_org_id_id_idx').on(table.organizationId, table.id),
    index('organization_audit_user_idx').on(table.userId),
  ]
);

export const fileStorageGc = pgTable(
  'file_storage_gc',
  {
    storageKey: text('storage_key').primaryKey(),
    notBefore: timestamp('not_before', { withTimezone: true }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('file_storage_gc_due_idx').on(table.nextAttemptAt, table.notBefore, table.createdAt),
  ]
);


export const wikiPages = pgTable(
  'wiki_pages',
  {
    id: serial('id').primaryKey(),
    workspaceId: integer('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
    parentId: integer('parent_id').references((): AnyPgColumn => wikiPages.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    content: text('content').notNull().default(''),
    linkedChatIdsJson: text('linked_chat_ids_json').notNull().default('[]'),
    linkedTaskIdsJson: text('linked_task_ids_json').notNull().default('[]'),
    version: integer('version').notNull().default(1),
    createdBy: integer('created_by').notNull().references(() => users.id, { onDelete: 'restrict' }),
    updatedBy: integer('updated_by').notNull().references(() => users.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('wiki_pages_title_length_check', sql`char_length(${table.title}) BETWEEN 1 AND 120`),
    check('wiki_pages_content_length_check', sql`char_length(${table.content}) <= 50000`),
    check('wiki_pages_version_check', sql`${table.version} > 0`),
    check('wiki_pages_linked_chat_ids_json_check', sql`jsonb_typeof(${table.linkedChatIdsJson}::jsonb) = 'array'`),
    check('wiki_pages_linked_task_ids_json_check', sql`jsonb_typeof(${table.linkedTaskIdsJson}::jsonb) = 'array'`),
    index('wiki_pages_workspace_parent_idx').on(table.workspaceId, table.parentId, table.id),
    index('wiki_pages_workspace_title_idx').on(table.workspaceId, table.title, table.id),
  ]
);

export const wikiRevisions = pgTable(
  'wiki_revisions',
  {
    id: serial('id').primaryKey(),
    pageId: integer('page_id').notNull().references(() => wikiPages.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    title: text('title').notNull(),
    content: text('content').notNull(),
    editorId: integer('editor_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('wiki_revisions_version_check', sql`${table.version} > 0`),
    check('wiki_revisions_title_length_check', sql`char_length(${table.title}) BETWEEN 1 AND 120`),
    check('wiki_revisions_content_length_check', sql`char_length(${table.content}) <= 50000`),
    uniqueIndex('wiki_revisions_page_version_uidx').on(table.pageId, table.version),
    index('wiki_revisions_page_created_idx').on(table.pageId, table.createdAt, table.id),
  ]
);

export const schemaMigrations = pgTable('schema_migrations', {
  version: text('version').primaryKey(),
  description: text('description').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
});

export const usersRelations = relations(users, ({ many }) => ({
  sessions: many(sessions),
  memberships: many(chatMembers),
  messages: many(messages),
  notifications: many(notifications),
  pushSubscriptions: many(pushSubscriptions),
}));

export const chatsRelations = relations(chats, ({ many }) => ({
  members: many(chatMembers),
  messages: many(messages),
}));

export const messagesRelations = relations(messages, ({ one, many }) => ({
  chat: one(chats, { fields: [messages.chatId], references: [chats.id] }),
  sender: one(users, { fields: [messages.senderId], references: [users.id] }),
  edits: many(messageEdits),
  reactions: many(reactions),
}));
