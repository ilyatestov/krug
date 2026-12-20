import type {
  AuditLogRecord,
  ChatMemberRecord,
  ChatRecord,
  ChatTaskRecord,
  FileRecord,
  GroupMemberRecord,
  MessageEditRecord,
  MessageRecord,
  NotificationRecord,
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
} from './storeTypes.ts';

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
