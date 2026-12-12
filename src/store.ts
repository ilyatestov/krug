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
  pinned_message_id?: number | null;
}

export interface ChatMemberRecord {
  chat_id: number;
  user_id: number;
  role: string;
  joined_at: string;
  last_read_at: string | null;
  muted?: number;
}

export interface MessageRecord {
  id: number;
  chat_id: number;
  sender_id: number;
  body: string;
  msg_type: string;
  file_id: number | null;
  reply_to: number | null;
  forwarded_from?: number | null;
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
  stored_size: number;
  compressed: boolean;
  encrypted: boolean;
  key_id?: string;
  iv: Buffer;
  auth_tag: Buffer;
  checksum: string;
  scan_status: string;
  data: Buffer;
  created_at: string;
  expires_at: number | null;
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
  channel?: string;
  secret: string | null;
  is_active: number;
  created_by: number;
  created_at: string;
}

export interface WebhookDeliveryRecord {
  id: number;
  webhook_id: number;
  event: string;
  status_code: number | null;
  ok: boolean;
  error: string | null;
  created_at: string;
}

export const db = {
  users: new Map<number, UserRecord>(),
  usersByUsername: new Map<string, number>(),
  sessions: new Map<number, SessionRecord>(),
  sessionsByTokenHash: new Map<string, number>(),
  chats: new Map<number, ChatRecord>(),
  chatMembers: [] as ChatMemberRecord[],
  membersByChat: new Map<number, Map<number, ChatMemberRecord>>(),
  chatsByUser: new Map<number, Set<number>>(),
  messages: new Map<number, MessageRecord>(),
  messagesByChat: new Map<number, MessageRecord[]>(),
  messageEdits: [] as MessageEditRecord[],
  reactions: [] as ReactionRecord[],
  reactionsByMessage: new Map<number, ReactionRecord[]>(),
  files: new Map<number, FileRecord>(),
  notifications: [] as NotificationRecord[],
  presence: new Map<number, PresenceRecord>(),
  auditLog: [] as AuditLogRecord[],
  userGroups: new Map<number, UserGroupRecord>(),
  groupMembers: [] as GroupMemberRecord[],
  webhooks: new Map<number, WebhookRecord>(),
  webhookDeliveries: [] as WebhookDeliveryRecord[],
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
    webhookDelivery: 0,
  },
};

export function nowIso(): string {
  return new Date().toISOString();
}

export function addChatMember(record: ChatMemberRecord): void {
  let chatMap = db.membersByChat.get(record.chat_id);
  if (!chatMap) {
    chatMap = new Map<number, ChatMemberRecord>();
    db.membersByChat.set(record.chat_id, chatMap);
  }
  if (chatMap.has(record.user_id)) return;
  chatMap.set(record.user_id, record);
  db.chatMembers.push(record);

  let userSet = db.chatsByUser.get(record.user_id);
  if (!userSet) {
    userSet = new Set<number>();
    db.chatsByUser.set(record.user_id, userSet);
  }
  userSet.add(record.chat_id);
}

export function removeChatMember(chatId: number, userId: number): void {
  db.membersByChat.get(chatId)?.delete(userId);
  db.chatsByUser.get(userId)?.delete(chatId);
  db.chatMembers = db.chatMembers.filter((m) => !(m.chat_id === chatId && m.user_id === userId));
}

export function removeAllChatMembers(chatId: number): void {
  const members = db.membersByChat.get(chatId);
  if (members) {
    for (const userId of members.keys()) {
      db.chatsByUser.get(userId)?.delete(chatId);
    }
    db.membersByChat.delete(chatId);
  }
  db.chatMembers = db.chatMembers.filter((m) => m.chat_id !== chatId);
}

export function getChatMember(chatId: number, userId: number): ChatMemberRecord | undefined {
  return db.membersByChat.get(chatId)?.get(userId);
}

export function isChatMember(chatId: number, userId: number): boolean {
  return Boolean(db.membersByChat.get(chatId)?.has(userId));
}

export function getChatMembers(chatId: number): ChatMemberRecord[] {
  const m = db.membersByChat.get(chatId);
  return m ? Array.from(m.values()) : [];
}

export function getUserChatIds(userId: number): Set<number> {
  return db.chatsByUser.get(userId) || new Set<number>();
}

export function addMessage(msg: MessageRecord): void {
  db.messages.set(msg.id, msg);
  let list = db.messagesByChat.get(msg.chat_id);
  if (!list) {
    list = [];
    db.messagesByChat.set(msg.chat_id, list);
  }
  list.push(msg);
}

export function getChatMessages(chatId: number): MessageRecord[] {
  return db.messagesByChat.get(chatId) || [];
}

export function deleteChatMessages(chatId: number): void {
  const list = db.messagesByChat.get(chatId) || [];
  for (const m of list) {
    db.messages.delete(m.id);
    db.reactionsByMessage.delete(m.id);
  }
  db.messagesByChat.delete(chatId);
}

export function toggleMessageReaction(messageId: number, userId: number, emoji: string): boolean {
  const existingIdx = db.reactions.findIndex(
    (r) => r.message_id === messageId && r.user_id === userId && r.emoji === emoji
  );
  if (existingIdx >= 0) {
    db.reactions.splice(existingIdx, 1);
    const list = db.reactionsByMessage.get(messageId);
    if (list) {
      db.reactionsByMessage.set(
        messageId,
        list.filter((r) => !(r.user_id === userId && r.emoji === emoji))
      );
    }
    return false;
  }
  const rec: ReactionRecord = { message_id: messageId, user_id: userId, emoji, created_at: nowIso() };
  db.reactions.push(rec);
  let list = db.reactionsByMessage.get(messageId);
  if (!list) {
    list = [];
    db.reactionsByMessage.set(messageId, list);
  }
  list.push(rec);
  return true;
}

export function getMessageReactions(messageId: number): ReactionRecord[] {
  return db.reactionsByMessage.get(messageId) || [];
}

export function rebuildIndexes(): void {
  db.membersByChat.clear();
  db.chatsByUser.clear();
  for (const m of db.chatMembers) {
    let chatMap = db.membersByChat.get(m.chat_id);
    if (!chatMap) {
      chatMap = new Map();
      db.membersByChat.set(m.chat_id, chatMap);
    }
    chatMap.set(m.user_id, m);

    let userSet = db.chatsByUser.get(m.user_id);
    if (!userSet) {
      userSet = new Set();
      db.chatsByUser.set(m.user_id, userSet);
    }
    userSet.add(m.chat_id);
  }

  db.messagesByChat.clear();
  for (const msg of db.messages.values()) {
    let list = db.messagesByChat.get(msg.chat_id);
    if (!list) {
      list = [];
      db.messagesByChat.set(msg.chat_id, list);
    }
    list.push(msg);
  }

  db.reactionsByMessage.clear();
  for (const r of db.reactions) {
    let list = db.reactionsByMessage.get(r.message_id);
    if (!list) {
      list = [];
      db.reactionsByMessage.set(r.message_id, list);
    }
    list.push(r);
  }
}

export function resetStore(): void {
  db.users.clear();
  db.usersByUsername.clear();
  db.sessions.clear();
  db.sessionsByTokenHash.clear();
  db.chats.clear();
  db.chatMembers.length = 0;
  db.membersByChat.clear();
  db.chatsByUser.clear();
  db.messages.clear();
  db.messagesByChat.clear();
  db.messageEdits.length = 0;
  db.reactions.length = 0;
  db.reactionsByMessage.clear();
  db.files.clear();
  db.notifications.length = 0;
  db.presence.clear();
  db.auditLog.length = 0;
  db.userGroups.clear();
  db.groupMembers.length = 0;
  db.webhooks.clear();
  db.webhookDeliveries.length = 0;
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
    webhookDelivery: 0,
  };
}
