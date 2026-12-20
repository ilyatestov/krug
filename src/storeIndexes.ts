import { db } from './storeState.ts';
import type { FileRecord, MessageRecord } from './storeTypes.ts';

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

export function extractAvatarFileId(avatarPath: string | null | undefined): number | null {
  if (!avatarPath) return null;
  const match = /^\/files\/(\d+)(?:$|\?)/.exec(String(avatarPath));
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function addAvatarOwnerIndex(map: Map<number, Set<number>>, fileId: number, ownerId: number): void {
  let owners = map.get(fileId);
  if (!owners) {
    owners = new Set<number>();
    map.set(fileId, owners);
  }
  owners.add(ownerId);
}

export function removeAvatarOwnerIndex(map: Map<number, Set<number>>, fileId: number, ownerId: number): void {
  const owners = map.get(fileId);
  if (!owners) return;
  owners.delete(ownerId);
  if (owners.size === 0) {
    map.delete(fileId);
  }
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
