import { db as pgDb } from './index.ts';
import { createDrizzleTxContext, runDbTransaction, runWriteBehind } from './repoContext.ts';
import type { UserSyncExtra } from './repoTypes.ts';
import { auditLog, webhookDeliveries } from './schema.ts';
import {
  nowIso,
  type AuditLogRecord,
  type ChatMemberRecord,
  type ChatRecord,
  type FileRecord,
  type GroupMemberRecord,
  type MessageEditRecord,
  type MessageRecord,
  type NotificationRecord,
  type PollRecord,
  type PollVoteRecord,
  type UserGroupRecord,
  type UserRecord,
  type WebhookDeliveryRecord,
  type WebhookRecord,
} from '../store.ts';

export function syncUser(user: UserRecord, extra?: UserSyncExtra): void {
  runWriteBehind('syncUser', () => createDrizzleTxContext(pgDb).upsertUser(user, extra));
}

export function syncSession(id: number, userId: number, hash: string, expiresAtMs: number, ip: string, ua: string): void {
  runWriteBehind('syncSession', () =>
    createDrizzleTxContext(pgDb).insertSession({
      id,
      user_id: userId,
      token_hash: hash,
      created_at: nowIso(),
      expires_at: expiresAtMs,
      ip_address: ip,
      user_agent: ua,
    })
  );
}

export function deleteSessionInDb(tokenHashStr: string): void {
  runWriteBehind('deleteSession', () => createDrizzleTxContext(pgDb).deleteSessionByHash(tokenHashStr));
}

export function deleteUserSessionsInDb(userId: number): void {
  runWriteBehind('deleteUserSessions', () => createDrizzleTxContext(pgDb).deleteSessionsByUserId(userId));
}

export function syncChat(chat: ChatRecord): void {
  runWriteBehind('syncChat', () => createDrizzleTxContext(pgDb).upsertChat(chat));
}

export function deleteChatInDb(chatId: number): void {
  runWriteBehind('deleteChat', () => createDrizzleTxContext(pgDb).deleteChat(chatId));
}

export function syncChatMember(member: ChatMemberRecord): void {
  runWriteBehind('syncChatMember', () => createDrizzleTxContext(pgDb).upsertChatMember(member));
}

export function deleteChatMemberInDb(chatId: number, userId: number): void {
  runWriteBehind('deleteChatMember', () => createDrizzleTxContext(pgDb).deleteChatMember(chatId, userId));
}

export function syncMessage(msg: MessageRecord): void {
  runWriteBehind('syncMessage', () => createDrizzleTxContext(pgDb).upsertMessage(msg));
}

export function syncMessageEdit(edit: MessageEditRecord): void {
  runWriteBehind('syncMessageEdit', () => createDrizzleTxContext(pgDb).insertMessageEdit(edit));
}

export function syncReaction(messageId: number, userId: number, emoji: string, added: boolean): void {
  runWriteBehind('syncReaction', () => createDrizzleTxContext(pgDb).syncReaction(messageId, userId, emoji, added));
}

export function syncPoll(poll: PollRecord): void {
  runWriteBehind('syncPoll', () => createDrizzleTxContext(pgDb).upsertPoll(poll));
}

export function syncPollVotes(pollId: number, userId: number, votes: PollVoteRecord[]): void {
  runWriteBehind('syncPollVotes', () => createDrizzleTxContext(pgDb).replacePollVotes(pollId, userId, votes));
}

export function syncFile(file: FileRecord, storageKey?: string | null): void {
  runWriteBehind('syncFile', () => createDrizzleTxContext(pgDb).upsertFile(file, storageKey || null));
}

export function deleteFileInDb(fileId: number): void {
  runWriteBehind('deleteFile', async () => {
    await runDbTransaction(async (tx) => {
      if (tx.deleteFileReturning) {
        await tx.deleteFileReturning(fileId);
      } else {
        await tx.deleteFile(fileId);
      }
    });
  });
}

export function syncNotification(n: NotificationRecord): void {
  runWriteBehind('syncNotification', () => createDrizzleTxContext(pgDb).upsertNotification(n));
}

export function syncUserGroup(group: UserGroupRecord): void {
  runWriteBehind('syncUserGroup', () => createDrizzleTxContext(pgDb).upsertUserGroup(group));
}

export function syncGroupMember(member: GroupMemberRecord): void {
  runWriteBehind('syncGroupMember', () => createDrizzleTxContext(pgDb).insertGroupMember(member));
}

export function deleteGroupMemberInDb(groupId: number, userId: number): void {
  runWriteBehind('deleteGroupMember', () => createDrizzleTxContext(pgDb).deleteGroupMember(groupId, userId));
}

export function syncWebhook(w: WebhookRecord, channel?: string): void {
  runWriteBehind('syncWebhook', () => createDrizzleTxContext(pgDb).upsertWebhook(w, channel));
}

export function deleteWebhookInDb(id: number): void {
  runWriteBehind('deleteWebhook', () => createDrizzleTxContext(pgDb).deleteWebhook(id));
}

export function syncWebhookDelivery(d: WebhookDeliveryRecord): void {
  runWriteBehind('syncWebhookDelivery', async () => {
    await pgDb
      .insert(webhookDeliveries)
      .values({
        id: d.id,
        webhookId: d.webhook_id,
        event: d.event,
        statusCode: d.status_code,
        ok: d.ok,
        error: d.error,
        createdAt: new Date(d.created_at),
      })
      .onConflictDoNothing();
  });
}

export function syncAuditLog(entry: AuditLogRecord): void {
  runWriteBehind('syncAuditLog', async () => {
    await pgDb
      .insert(auditLog)
      .values({
        id: entry.id,
        userId: entry.user_id,
        action: entry.action,
        details: entry.details,
        ipAddress: entry.ip_address,
        createdAt: new Date(entry.created_at),
      })
      .onConflictDoNothing();
  });
}
