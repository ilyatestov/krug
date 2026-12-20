import { db, nowIso, resetStore } from './storeState.ts';
import {
  addAvatarOwnerIndex,
  extractAvatarFileId,
  getChatFileIds,
  getThreadReplies,
  getUserFileIds,
  indexFileRecord,
  rebuildIndexes,
  removeAvatarOwnerIndex,
  resolveThreadRootId,
  unindexFileRecord,
} from './storeIndexes.ts';
import type {
  AuditLogRecord,
  ChatMemberRecord,
  ChatRecord,
  ChatTaskRecord,
  FileRecord,
  GroupMemberRecord,
  LinkPreviewRecord,
  MessageEditRecord,
  MessageRecord,
  NotificationRecord,
  PollOptionRecord,
  PollRecord,
  PollVoteRecord,
  PresenceRecord,
  PushSubscriptionRecord,
  ReactionRecord,
  ScheduledMessageRecord,
  SessionRecord,
  UserGroupRecord,
  UserRecord,
  WebhookDeliveryRecord,
  WebhookRecord,
  WorkspaceChatRecord,
  WorkspaceMemberRecord,
  WorkspaceRecord,
  WorkspaceRole,
} from './storeTypes.ts';

export {
  db,
  nowIso,
  resetStore,
  extractAvatarFileId,
  getChatFileIds,
  getThreadReplies,
  getUserFileIds,
  indexFileRecord,
  rebuildIndexes,
  resolveThreadRootId,
  unindexFileRecord,
};

export type {
  AuditLogRecord,
  ChatMemberRecord,
  ChatRecord,
  ChatTaskRecord,
  FileRecord,
  GroupMemberRecord,
  LinkPreviewRecord,
  MessageEditRecord,
  MessageRecord,
  NotificationRecord,
  PollOptionRecord,
  PollRecord,
  PollVoteRecord,
  PresenceRecord,
  PushSubscriptionRecord,
  ReactionRecord,
  ScheduledMessageRecord,
  SessionRecord,
  UserGroupRecord,
  UserRecord,
  WebhookDeliveryRecord,
  WebhookRecord,
  WorkspaceChatRecord,
  WorkspaceMemberRecord,
  WorkspaceRecord,
  WorkspaceRole,
};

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

