export interface UserRecord {
  id: number;
  username: string;
  password_hash: string;
  salt: string;
  role: string;
  display_name: string | null;
  avatar_path: string | null;
  bio: string | null;
  email: string | null;
  phone: string | null;
  privacy_show_email: number;
  privacy_show_phone: number;
  privacy_online_visible: number;
  theme: string;
  notify_enabled: number;
  notify_push: number;
  notify_email: number;
  two_factor_secret: string | null;
  two_factor_enabled: number;
  created_at: string;
  last_login_at: string | null;
  is_active: number;
}

export interface SessionRecord {
  id: number;
  user_id: number;
  token_hash: string;
  created_at: string;
  expires_at: number;
  ip_address: string;
  user_agent: string;
}

export interface ChatRecord {
  id: number;
  kind: string;
  title: string | null;
  description: string | null;
  topic: string | null;
  is_private: number;
  is_archived: number;
  created_by: number;
  created_at: string;
  updated_at: string | null;
}

export interface ChatMemberRecord {
  chat_id: number;
  user_id: number;
  role: string;
  joined_at: string;
  last_read_at: string | null;
}

export interface MessageRecord {
  id: number;
  chat_id: number;
  sender_id: number;
  body: string;
  msg_type: string;
  file_id: number | null;
  reply_to: number | null;
  created_at: string;
  edited_at: string | null;
  read_at: string | null;
  delivered_at: string | null;
  is_deleted: number;
  deleted_by: number | null;
}

export interface MessageEditRecord {
  id: number;
  message_id: number;
  old_body: string;
  edited_at: string;
}

export interface ReactionRecord {
  message_id: number;
  user_id: number;
  emoji: string;
  created_at: string;
}

export interface FileRecord {
  id: number;
  uploader_id: number;
  chat_id: number | null;
  filename: string;
  mime_type: string;
  size: number;
  checksum: string;
  scan_status: string;
  data: Buffer;
  created_at: string;
}

export interface NotificationRecord {
  id: number;
  user_id: number;
  type: string;
  chat_id: number | null;
  message_id: number | null;
  text: string;
  is_read: number;
  created_at: string;
}

export interface PresenceRecord {
  user_id: number;
  is_online: number;
  last_seen_at: string;
}

export interface AuditLogRecord {
  id: number;
  user_id: number | null;
  action: string;
  details: string;
  ip_address: string;
  created_at: string;
}

export interface UserGroupRecord {
  id: number;
  name: string;
  description: string | null;
  created_by: number;
  created_at: string;
}

export interface GroupMemberRecord {
  group_id: number;
  user_id: number;
  joined_at: string;
}

export interface WebhookRecord {
  id: number;
  url: string;
  event: string;
  secret: string | null;
  is_active: number;
  created_by: number;
  created_at: string;
}

export const db = {
  users: new Map<number, UserRecord>(),
  usersByUsername: new Map<string, number>(),
  sessions: new Map<number, SessionRecord>(),
  sessionsByTokenHash: new Map<string, number>(),
  chats: new Map<number, ChatRecord>(),
  chatMembers: [] as ChatMemberRecord[],
  messages: new Map<number, MessageRecord>(),
  messageEdits: [] as MessageEditRecord[],
  reactions: [] as ReactionRecord[],
  files: new Map<number, FileRecord>(),
  notifications: [] as NotificationRecord[],
  presence: new Map<number, PresenceRecord>(),
  auditLog: [] as AuditLogRecord[],
  userGroups: new Map<number, UserGroupRecord>(),
  groupMembers: [] as GroupMemberRecord[],
  webhooks: new Map<number, WebhookRecord>(),
  seq: {
    user: 0,
    session: 0,
    chat: 0,
    message: 0,
    messageEdit: 0,
    file: 0,
    notification: 0,
    audit: 0,
    group: 0,
    webhook: 0,
  },
};

export function nowIso(): string {
  return new Date().toISOString();
}

export function resetStore(): void {
  db.users.clear();
  db.usersByUsername.clear();
  db.sessions.clear();
  db.sessionsByTokenHash.clear();
  db.chats.clear();
  db.chatMembers.length = 0;
  db.messages.clear();
  db.messageEdits.length = 0;
  db.reactions.length = 0;
  db.files.clear();
  db.notifications.length = 0;
  db.presence.clear();
  db.auditLog.length = 0;
  db.userGroups.clear();
  db.groupMembers.length = 0;
  db.webhooks.clear();
  db.seq = {
    user: 0,
    session: 0,
    chat: 0,
    message: 0,
    messageEdit: 0,
    file: 0,
    notification: 0,
    audit: 0,
    group: 0,
    webhook: 0,
  };
}
