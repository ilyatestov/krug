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
  pinned_message_ids?: number[];
  avatar_path?: string | null;
  invite_token?: string | null;
}

export interface ChatMemberRecord {
  chat_id: number;
  user_id: number;
  role: string;
  joined_at: string;
  last_read_at: string | null;
  muted?: number;
  is_pinned?: number;
  pinned_at?: string | null;
}

export interface LinkPreviewRecord {
  url: string;
  title: string;
  description: string | null;
  image: string | null;
  site_name: string | null;
  fetched_at: string;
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
  link_preview?: LinkPreviewRecord | null;
  voice_duration_sec?: number | null;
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

export interface PushSubscriptionRecord {
  user_id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string;
  created_at: string;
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

export interface PollOptionRecord {
  id: number;
  text: string;
}

export interface PollVoteRecord {
  poll_id: number;
  user_id: number;
  option_id: number;
  created_at: string;
}

export interface PollRecord {
  id: number;
  chat_id: number;
  message_id: number;
  creator_id: number;
  question: string;
  options: PollOptionRecord[];
  allows_multiple: boolean;
  is_closed: boolean;
  created_at: string;
  closed_at: string | null;
}

export interface ScheduledMessageRecord {
  id: number;
  chat_id: number;
  sender_id: number;
  body: string;
  reply_to: number | null;
  send_at: string;
  status: 'pending' | 'sent' | 'failed';
  error: string | null;
  sent_message_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface ChatTaskRecord {
  id: number;
  chat_id: number;
  title: string;
  is_done: number;
  created_by: number;
  assignee_id: number | null;
  due_date: string | null;
  created_at: string;
  updated_at: string;
  completed_by: number | null;
  completed_at: string | null;
}

export type WorkspaceRole = 'owner' | 'admin' | 'member';

export interface WorkspaceRecord {
  id: number;
  name: string;
  description: string | null;
  color: string;
  owner_id: number;
  invite_code: string;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceMemberRecord {
  workspace_id: number;
  user_id: number;
  role: WorkspaceRole;
  joined_at: string;
}

export interface WorkspaceChatRecord {
  workspace_id: number;
  chat_id: number;
  added_by: number;
  added_at: string;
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
  threadRepliesByRoot: new Map<number, MessageRecord[]>(),
  messageChatIdsByFileId: new Map<number, Set<number>>(),
  messageEdits: [] as MessageEditRecord[],
  reactions: [] as ReactionRecord[],
  reactionsByMessage: new Map<number, ReactionRecord[]>(),
  files: new Map<number, FileRecord>(),
  filesByUser: new Map<number, Set<number>>(),
  filesByChat: new Map<number, Set<number>>(),
  userAvatarOwnersByFileId: new Map<number, Set<number>>(),
  chatAvatarOwnersByFileId: new Map<number, Set<number>>(),
  polls: new Map<number, PollRecord>(),
  pollsByMessage: new Map<number, PollRecord>(),
  pollVotes: [] as PollVoteRecord[],
  pollVotesByPoll: new Map<number, PollVoteRecord[]>(),
  pollVotesByPollUser: new Map<string, PollVoteRecord[]>(),
  notifications: [] as NotificationRecord[],
  notificationsByUser: new Map<number, NotificationRecord[]>(),
  unreadNotificationsByUser: new Map<number, number>(),
  presence: new Map<number, PresenceRecord>(),
  onlineUserIds: new Set<number>(),
  pushSubscriptions: new Map<string, PushSubscriptionRecord>(),
  auditLog: [] as AuditLogRecord[],
  auditLogByUser: new Map<number, AuditLogRecord[]>(),
  userGroups: new Map<number, UserGroupRecord>(),
  groupMembers: [] as GroupMemberRecord[],
  groupMembersByGroup: new Map<number, Set<number>>(),
  groupMembersByUser: new Map<number, Set<number>>(),
  webhooks: new Map<number, WebhookRecord>(),
  webhookDeliveries: [] as WebhookDeliveryRecord[],
  scheduledMessages: new Map<number, ScheduledMessageRecord>(),
  chatTasks: new Map<number, ChatTaskRecord>(),
  tasksByChat: new Map<number, Set<number>>(),
  workspaces: new Map<number, WorkspaceRecord>(),
  workspacesByInvite: new Map<string, number>(),
  workspaceMembers: new Map<number, Map<number, WorkspaceMemberRecord>>(),
  workspacesByUser: new Map<number, Set<number>>(),
  workspaceChats: new Map<number, Map<number, WorkspaceChatRecord>>(),
  workspacesByChat: new Map<number, Set<number>>(),
  activeMessagesCount: 0,
  seq: {
    user: 0,
    session: 0,
    chat: 0,
    message: 0,
    messageEdit: 0,
    file: 0,
    poll: 0,
    notification: 0,
    audit: 0,
    group: 0,
    webhook: 0,
    webhookDelivery: 0,
    scheduledMessage: 0,
    task: 0,
    workspace: 0,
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
  const prev = db.messages.get(msg.id);
  if (prev && !prev.is_deleted) {
    db.activeMessagesCount = Math.max(0, db.activeMessagesCount - 1);
  }
  db.messages.set(msg.id, msg);
  if (!msg.is_deleted) {
    db.activeMessagesCount += 1;
  }
  let list = db.messagesByChat.get(msg.chat_id);
  if (!list) {
    list = [];
    db.messagesByChat.set(msg.chat_id, list);
  }
  if (!prev) {
    list.push(msg);
    const rootId = resolveThreadRootId(msg);
    if (rootId !== null) {
      let threadList = db.threadRepliesByRoot.get(rootId);
      if (!threadList) {
        threadList = [];
        db.threadRepliesByRoot.set(rootId, threadList);
      }
      threadList.push(msg);
    }
  }
  if (msg.file_id && !msg.is_deleted) {
    let chatIds = db.messageChatIdsByFileId.get(msg.file_id);
    if (!chatIds) {
      chatIds = new Set<number>();
      db.messageChatIdsByFileId.set(msg.file_id, chatIds);
    }
    chatIds.add(msg.chat_id);
  }
}

export function resolveThreadRootId(msg: MessageRecord | undefined): number | null {
  if (!msg || !msg.reply_to) return null;
  let currentId: number | null = msg.reply_to;
  let rootId: number | null = null;
  const visited = new Set<number>([msg.id]);
  let hops = 0;
  while (currentId !== null && hops < 50) {
    if (visited.has(currentId)) break;
    visited.add(currentId);
    const parent = db.messages.get(currentId);
    if (!parent || parent.chat_id !== msg.chat_id) break;
    rootId = parent.id;
    currentId = parent.reply_to ?? null;
    hops += 1;
  }
  return rootId;
}

export function getThreadReplies(rootMessageId: number): MessageRecord[] {
  const list = db.threadRepliesByRoot.get(rootMessageId);
  if (!list || list.length === 0) return [];
  return list.filter((m) => !m.is_deleted);
}

export function setMessageDeletedFlag(msg: MessageRecord, isDeleted: number): void {
  const wasDeleted = Boolean(msg.is_deleted);
  const nextDeleted = Boolean(isDeleted);
  if (!wasDeleted && nextDeleted) {
    db.activeMessagesCount = Math.max(0, db.activeMessagesCount - 1);
  } else if (wasDeleted && !nextDeleted) {
    db.activeMessagesCount += 1;
  }
  msg.is_deleted = nextDeleted ? 1 : 0;
}

export function setPresenceRecord(userId: number, online: boolean, lastSeen: string): void {
  db.presence.set(userId, {
    user_id: userId,
    is_online: online ? 1 : 0,
    last_seen_at: lastSeen,
  });
  if (online) {
    db.onlineUserIds.add(userId);
  } else {
    db.onlineUserIds.delete(userId);
  }
}

export function getChatMessages(chatId: number): MessageRecord[] {
  return db.messagesByChat.get(chatId) || [];
}

export function getFileReferencingChatIds(fileId: number): Set<number> | undefined {
  return db.messageChatIdsByFileId.get(fileId);
}

export function extractAvatarFileId(avatarPath: string | null | undefined): number | null {
  if (!avatarPath) return null;
  const match = /^\/files\/(\d+)(?:$|\?)/.exec(String(avatarPath));
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function addAvatarOwnerIndex(map: Map<number, Set<number>>, fileId: number, ownerId: number): void {
  let owners = map.get(fileId);
  if (!owners) {
    owners = new Set<number>();
    map.set(fileId, owners);
  }
  owners.add(ownerId);
}

function removeAvatarOwnerIndex(map: Map<number, Set<number>>, fileId: number, ownerId: number): void {
  const owners = map.get(fileId);
  if (!owners) return;
  owners.delete(ownerId);
  if (owners.size === 0) {
    map.delete(fileId);
  }
}

export function setUserAvatarPath(user: UserRecord, nextPath: string | null): void {
  const prevFileId = extractAvatarFileId(user.avatar_path);
  if (prevFileId !== null) {
    removeAvatarOwnerIndex(db.userAvatarOwnersByFileId, prevFileId, user.id);
  }
  user.avatar_path = nextPath;
  const nextFileId = extractAvatarFileId(nextPath);
  if (nextFileId !== null) {
    addAvatarOwnerIndex(db.userAvatarOwnersByFileId, nextFileId, user.id);
  }
}

export function setChatAvatarPath(chat: ChatRecord, nextPath: string | null): void {
  const prevFileId = extractAvatarFileId(chat.avatar_path);
  if (prevFileId !== null) {
    removeAvatarOwnerIndex(db.chatAvatarOwnersByFileId, prevFileId, chat.id);
  }
  chat.avatar_path = nextPath;
  const nextFileId = extractAvatarFileId(nextPath);
  if (nextFileId !== null) {
    addAvatarOwnerIndex(db.chatAvatarOwnersByFileId, nextFileId, chat.id);
  }
}

export function hasActiveUserAvatarFile(fileId: number): boolean {
  const owners = db.userAvatarOwnersByFileId.get(fileId);
  if (!owners || owners.size === 0) return false;
  for (const uid of owners) {
    const u = db.users.get(uid);
    if (u && u.is_active) return true;
  }
  return false;
}

export function isAvatarFileReferenced(fileId: number): boolean {
  const uOwners = db.userAvatarOwnersByFileId.get(fileId);
  if (uOwners && uOwners.size > 0) return true;
  const cOwners = db.chatAvatarOwnersByFileId.get(fileId);
  return Boolean(cOwners && cOwners.size > 0);
}

export function getChatAvatarOwnerIds(fileId: number): Set<number> | undefined {
  return db.chatAvatarOwnersByFileId.get(fileId);
}

export function deleteChatMessages(chatId: number): void {
  const list = db.messagesByChat.get(chatId) || [];
  const removedPollIds = new Set<number>();
  for (const m of list) {
    if (!m.is_deleted) {
      db.activeMessagesCount = Math.max(0, db.activeMessagesCount - 1);
    }
    db.messages.delete(m.id);
    db.reactionsByMessage.delete(m.id);
    if (m.file_id) {
      const chatIds = db.messageChatIdsByFileId.get(m.file_id);
      if (chatIds) {
        chatIds.delete(chatId);
        if (chatIds.size === 0) {
          db.messageChatIdsByFileId.delete(m.file_id);
        }
      }
    }
    const poll = db.pollsByMessage.get(m.id);
    if (poll) {
      removedPollIds.add(poll.id);
      db.polls.delete(poll.id);
      db.pollsByMessage.delete(m.id);
      const pvList = db.pollVotesByPoll.get(poll.id) || [];
      for (const v of pvList) {
        db.pollVotesByPollUser.delete(`${poll.id}:${v.user_id}`);
      }
      db.pollVotesByPoll.delete(poll.id);
    }
  }
  if (removedPollIds.size > 0) {
    db.pollVotes = db.pollVotes.filter((v) => !removedPollIds.has(v.poll_id));
  }
  db.messagesByChat.delete(chatId);
}

export function indexFileRecord(f: FileRecord): void {
  let userSet = db.filesByUser.get(f.uploader_id);
  if (!userSet) {
    userSet = new Set<number>();
    db.filesByUser.set(f.uploader_id, userSet);
  }
  userSet.add(f.id);

  if (f.chat_id !== null) {
    let chatSet = db.filesByChat.get(f.chat_id);
    if (!chatSet) {
      chatSet = new Set<number>();
      db.filesByChat.set(f.chat_id, chatSet);
    }
    chatSet.add(f.id);
  }
}

export function unindexFileRecord(f: FileRecord): void {
  db.filesByUser.get(f.uploader_id)?.delete(f.id);
  if (f.chat_id !== null) {
    db.filesByChat.get(f.chat_id)?.delete(f.id);
  }
}

export function getUserFileIds(userId: number): Set<number> {
  return db.filesByUser.get(userId) || new Set<number>();
}

export function getChatFileIds(chatId: number): Set<number> {
  return db.filesByChat.get(chatId) || new Set<number>();
}

export function addPoll(poll: PollRecord): void {
  db.polls.set(poll.id, poll);
  db.pollsByMessage.set(poll.message_id, poll);
}

export function getPollByMessageId(messageId: number): PollRecord | undefined {
  return db.pollsByMessage.get(messageId);
}

export function getPollVotes(pollId: number): PollVoteRecord[] {
  return db.pollVotesByPoll.get(pollId) || [];
}

export function getPollUserVotes(pollId: number, userId: number): PollVoteRecord[] {
  return db.pollVotesByPollUser.get(`${pollId}:${userId}`) || [];
}

export function setPollVotesForUser(pollId: number, userId: number, optionIds: number[]): PollVoteRecord[] {
  const key = `${pollId}:${userId}`;
  const prevUserVotes = db.pollVotesByPollUser.get(key) || [];
  let currentForPoll = db.pollVotesByPoll.get(pollId) || [];
  if (prevUserVotes.length > 0) {
    db.pollVotes = db.pollVotes.filter((v) => !(v.poll_id === pollId && v.user_id === userId));
    currentForPoll = currentForPoll.filter((v) => v.user_id !== userId);
  }
  const now = nowIso();
  const created: PollVoteRecord[] = [];
  const uniqueIds = Array.from(new Set(optionIds));
  for (const optionId of uniqueIds) {
    const rec: PollVoteRecord = { poll_id: pollId, user_id: userId, option_id: optionId, created_at: now };
    db.pollVotes.push(rec);
    currentForPoll.push(rec);
    created.push(rec);
  }
  if (created.length > 0) {
    db.pollVotesByPollUser.set(key, created);
  } else {
    db.pollVotesByPollUser.delete(key);
  }
  db.pollVotesByPoll.set(pollId, currentForPoll);
  return created;
}

export function addNotification(n: NotificationRecord): void {
  db.notifications.push(n);
  let userList = db.notificationsByUser.get(n.user_id);
  if (!userList) {
    userList = [];
    db.notificationsByUser.set(n.user_id, userList);
  }
  userList.push(n);
  if (!n.is_read) {
    db.unreadNotificationsByUser.set(n.user_id, (db.unreadNotificationsByUser.get(n.user_id) || 0) + 1);
  }
}

export function getUserNotifications(userId: number): NotificationRecord[] {
  return db.notificationsByUser.get(userId) || [];
}

export function getUnreadNotificationCount(userId: number): number {
  return db.unreadNotificationsByUser.get(userId) || 0;
}

export function markNotificationReadInStore(n: NotificationRecord): void {
  if (!n.is_read) {
    n.is_read = 1;
    const prev = db.unreadNotificationsByUser.get(n.user_id) || 0;
    db.unreadNotificationsByUser.set(n.user_id, Math.max(0, prev - 1));
  }
}

export function addGroupMemberRecord(gm: GroupMemberRecord): boolean {
  let gSet = db.groupMembersByGroup.get(gm.group_id);
  if (!gSet) {
    gSet = new Set<number>();
    db.groupMembersByGroup.set(gm.group_id, gSet);
  }
  if (gSet.has(gm.user_id)) return false;
  gSet.add(gm.user_id);
  let uSet = db.groupMembersByUser.get(gm.user_id);
  if (!uSet) {
    uSet = new Set<number>();
    db.groupMembersByUser.set(gm.user_id, uSet);
  }
  uSet.add(gm.group_id);
  db.groupMembers.push(gm);
  return true;
}

export function removeGroupMemberRecord(groupId: number, userId: number): boolean {
  const gSet = db.groupMembersByGroup.get(groupId);
  if (!gSet || !gSet.has(userId)) return false;
  gSet.delete(userId);
  if (gSet.size === 0) db.groupMembersByGroup.delete(groupId);
  const uSet = db.groupMembersByUser.get(userId);
  if (uSet) {
    uSet.delete(groupId);
    if (uSet.size === 0) db.groupMembersByUser.delete(userId);
  }
  db.groupMembers = db.groupMembers.filter((m) => !(m.group_id === groupId && m.user_id === userId));
  return true;
}

export function isGroupMember(groupId: number, userId: number): boolean {
  return Boolean(db.groupMembersByGroup.get(groupId)?.has(userId));
}

export function getGroupMemberCount(groupId: number): number {
  return db.groupMembersByGroup.get(groupId)?.size || 0;
}

export function addAuditLogEntry(entry: AuditLogRecord, maxLen = 5000): void {
  db.auditLog.push(entry);
  if (entry.user_id !== null) {
    let list = db.auditLogByUser.get(entry.user_id);
    if (!list) {
      list = [];
      db.auditLogByUser.set(entry.user_id, list);
    }
    list.push(entry);
  }
  while (db.auditLog.length > maxLen) {
    const shifted = db.auditLog.shift();
    if (shifted && shifted.user_id !== null) {
      const list = db.auditLogByUser.get(shifted.user_id);
      if (list) {
        if (list[0] === shifted) {
          list.shift();
        } else {
          const idx = list.indexOf(shifted);
          if (idx >= 0) list.splice(idx, 1);
        }
        if (list.length === 0) {
          db.auditLogByUser.delete(shifted.user_id);
        }
      }
    }
  }
}

export function getRecentAuditEntries(limit = 100, userId?: number): AuditLogRecord[] {
  const safeLimit = Math.max(0, limit);
  if (safeLimit === 0) return [];
  const source =
    userId !== undefined ? db.auditLogByUser.get(userId) || [] : db.auditLog;
  return source.slice(-safeLimit).reverse();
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
  db.threadRepliesByRoot.clear();
  db.messageChatIdsByFileId.clear();
  db.activeMessagesCount = 0;
  for (const msg of db.messages.values()) {
    if (!msg.is_deleted) {
      db.activeMessagesCount += 1;
    }
    let list = db.messagesByChat.get(msg.chat_id);
    if (!list) {
      list = [];
      db.messagesByChat.set(msg.chat_id, list);
    }
    list.push(msg);
    if (msg.file_id && !msg.is_deleted) {
      let chatIds = db.messageChatIdsByFileId.get(msg.file_id);
      if (!chatIds) {
        chatIds = new Set<number>();
        db.messageChatIdsByFileId.set(msg.file_id, chatIds);
      }
      chatIds.add(msg.chat_id);
    }
  }
  for (const msg of db.messages.values()) {
    const rootId = resolveThreadRootId(msg);
    if (rootId !== null) {
      let threadList = db.threadRepliesByRoot.get(rootId);
      if (!threadList) {
        threadList = [];
        db.threadRepliesByRoot.set(rootId, threadList);
      }
      threadList.push(msg);
    }
  }
  for (const threadList of db.threadRepliesByRoot.values()) {
    threadList.sort((a, b) => a.id - b.id);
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

  db.filesByUser.clear();
  db.filesByChat.clear();
  for (const f of db.files.values()) {
    indexFileRecord(f);
  }

  db.userAvatarOwnersByFileId.clear();
  for (const u of db.users.values()) {
    const fileId = extractAvatarFileId(u.avatar_path);
    if (fileId !== null) {
      addAvatarOwnerIndex(db.userAvatarOwnersByFileId, fileId, u.id);
    }
  }

  db.chatAvatarOwnersByFileId.clear();
  for (const c of db.chats.values()) {
    const fileId = extractAvatarFileId(c.avatar_path);
    if (fileId !== null) {
      addAvatarOwnerIndex(db.chatAvatarOwnersByFileId, fileId, c.id);
    }
  }

  db.pollsByMessage.clear();
  for (const p of db.polls.values()) {
    db.pollsByMessage.set(p.message_id, p);
  }

  db.pollVotesByPoll.clear();
  db.pollVotesByPollUser.clear();
  for (const v of db.pollVotes) {
    let list = db.pollVotesByPoll.get(v.poll_id);
    if (!list) {
      list = [];
      db.pollVotesByPoll.set(v.poll_id, list);
    }
    list.push(v);
    const k = `${v.poll_id}:${v.user_id}`;
    let userList = db.pollVotesByPollUser.get(k);
    if (!userList) {
      userList = [];
      db.pollVotesByPollUser.set(k, userList);
    }
    userList.push(v);
  }

  db.notificationsByUser.clear();
  db.unreadNotificationsByUser.clear();
  for (const n of db.notifications) {
    let list = db.notificationsByUser.get(n.user_id);
    if (!list) {
      list = [];
      db.notificationsByUser.set(n.user_id, list);
    }
    list.push(n);
    if (!n.is_read) {
      db.unreadNotificationsByUser.set(n.user_id, (db.unreadNotificationsByUser.get(n.user_id) || 0) + 1);
    }
  }
  for (const list of db.notificationsByUser.values()) {
    list.sort((a, b) => a.id - b.id);
  }

  db.onlineUserIds.clear();
  for (const [uid, p] of db.presence.entries()) {
    if (p.is_online === 1) {
      db.onlineUserIds.add(uid);
    }
  }

  db.groupMembersByGroup.clear();
  db.groupMembersByUser.clear();
  for (const gm of db.groupMembers) {
    let gSet = db.groupMembersByGroup.get(gm.group_id);
    if (!gSet) {
      gSet = new Set<number>();
      db.groupMembersByGroup.set(gm.group_id, gSet);
    }
    gSet.add(gm.user_id);
    let uSet = db.groupMembersByUser.get(gm.user_id);
    if (!uSet) {
      uSet = new Set<number>();
      db.groupMembersByUser.set(gm.user_id, uSet);
    }
    uSet.add(gm.group_id);
  }

  db.auditLog.sort((a, b) => a.id - b.id);
  db.auditLogByUser.clear();
  for (const entry of db.auditLog) {
    if (entry.user_id !== null) {
      let list = db.auditLogByUser.get(entry.user_id);
      if (!list) {
        list = [];
        db.auditLogByUser.set(entry.user_id, list);
      }
      list.push(entry);
    }
  }
  db.tasksByChat.clear();
  for (const t of db.chatTasks.values()) {
    let set = db.tasksByChat.get(t.chat_id);
    if (!set) {
      set = new Set<number>();
      db.tasksByChat.set(t.chat_id, set);
    }
    set.add(t.id);
  }
  db.workspacesByInvite.clear();
  for (const ws of db.workspaces.values()) {
    if (ws.invite_code) db.workspacesByInvite.set(ws.invite_code, ws.id);
  }
  db.workspacesByUser.clear();
  for (const [wsId, membersMap] of db.workspaceMembers.entries()) {
    for (const userId of membersMap.keys()) {
      let uSet = db.workspacesByUser.get(userId);
      if (!uSet) {
        uSet = new Set<number>();
        db.workspacesByUser.set(userId, uSet);
      }
      uSet.add(wsId);
    }
  }
  db.workspacesByChat.clear();
  for (const [wsId, chatsMap] of db.workspaceChats.entries()) {
    for (const chatId of chatsMap.keys()) {
      let cSet = db.workspacesByChat.get(chatId);
      if (!cSet) {
        cSet = new Set<number>();
        db.workspacesByChat.set(chatId, cSet);
      }
      cSet.add(wsId);
    }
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
  db.threadRepliesByRoot.clear();
  db.messageChatIdsByFileId.clear();
  db.activeMessagesCount = 0;
  db.messageEdits.length = 0;
  db.reactions.length = 0;
  db.reactionsByMessage.clear();
  db.files.clear();
  db.filesByUser.clear();
  db.filesByChat.clear();
  db.userAvatarOwnersByFileId.clear();
  db.chatAvatarOwnersByFileId.clear();
  db.polls.clear();
  db.pollsByMessage.clear();
  db.pollVotes.length = 0;
  db.pollVotesByPoll.clear();
  db.pollVotesByPollUser.clear();
  db.notifications.length = 0;
  db.notificationsByUser.clear();
  db.unreadNotificationsByUser.clear();
  db.presence.clear();
  db.onlineUserIds.clear();
  db.pushSubscriptions.clear();
  db.auditLog.length = 0;
  db.auditLogByUser.clear();
  db.userGroups.clear();
  db.groupMembers.length = 0;
  db.groupMembersByGroup.clear();
  db.groupMembersByUser.clear();
  db.webhooks.clear();
  db.webhookDeliveries.length = 0;
  db.scheduledMessages.clear();
  db.chatTasks.clear();
  db.tasksByChat.clear();
  db.workspaces.clear();
  db.workspacesByInvite.clear();
  db.workspaceMembers.clear();
  db.workspacesByUser.clear();
  db.workspaceChats.clear();
  db.workspacesByChat.clear();
  db.seq = {
    user: 0,
    session: 0,
    chat: 0,
    message: 0,
    messageEdit: 0,
    file: 0,
    poll: 0,
    notification: 0,
    audit: 0,
    group: 0,
    webhook: 0,
    webhookDelivery: 0,
    scheduledMessage: 0,
    task: 0,
    workspace: 0,
  };
}
