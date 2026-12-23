import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { decryptAesGcmPayload, getFileEncryptionKeyById } from './cryptoKeys.ts';
import { markPushSubscriptionsRestored, persistPushSubscriptions } from './push.ts';
import { getEncryptedObject, getEncryptedObjectReadStream, getStorageDriver } from './storage.ts';
import {
  hasCustomBackupRestoreClientFactory,
  restorePreparedSnapshotToPostgres,
  type PreparedSnapshotState,
  type WikiPageSnapshotRecord,
  type WikiRevisionSnapshotRecord,
} from './db/backupRestore.ts';
import { markDbHydrated } from './db/repository.ts';
import { isPostgresScheduledPersistenceActive } from './db/scheduledRepository.ts';
import { isPostgresTaskPersistenceActive } from './db/taskRepository.ts';
import { isPostgresWorkspacePersistenceActive } from './db/workspaceRepository.ts';
import { isPostgresOrganizationPersistenceActive } from './db/organizationRepository.ts';
import { restoreOrganizationsSnapshotToMemory } from './organizations.ts';
import type { OrganizationSnapshot } from './db/organizationRepository.ts';
import type { WikiPageRecord, WikiRevision } from './wiki.ts';
import { restoreWikiSnapshot } from './wiki.ts';
import {
  db,
  rebuildIndexes,
  resetStore,
  type FileRecord,
  type PushSubscriptionRecord,
  type SessionRecord,
  type UserRecord,
  type WebhookRecord,
  type WorkspaceChatRecord,
  type WorkspaceMemberRecord,
} from './store.ts';
import {
  BACKUP_SECRETS_PURPOSE,
  REDACTED_SECRET,
  unwrapBackupPayload,
  type SealedBackupSecrets,
  type StoreSnapshot,
} from './backupCrypto.ts';

export function isPostgresBackupRestoreActive(): boolean {
  return (
    hasCustomBackupRestoreClientFactory() ||
    isPostgresScheduledPersistenceActive() ||
    isPostgresTaskPersistenceActive() ||
    isPostgresOrganizationPersistenceActive() ||
    isPostgresWorkspacePersistenceActive()
  );
}

export function isPostgresBackupRestoreUnsupported(): boolean {
  return false;
}

function prepareOrganizationSnapshot(
  raw: unknown,
  userIds: Set<number>,
  workspaceIds: Set<number>
): OrganizationSnapshot {
  if (raw === undefined) {
    return { organizations: [], members: [], workspaces: [], audit: [] };
  }
  if (!raw || typeof raw !== 'object') {
    throw new Error('Некорректный раздел организаций в резервной копии');
  }
  const candidate = raw as Partial<OrganizationSnapshot>;
  if (
    !Array.isArray(candidate.organizations) ||
    !Array.isArray(candidate.members) ||
    !Array.isArray(candidate.workspaces) ||
    !Array.isArray(candidate.audit)
  ) {
    throw new Error('Некорректная структура организаций в резервной копии');
  }

  const organizations: OrganizationSnapshot['organizations'] = [];
  const validOrganizationIds = new Set<number>();
  const seenSlugs = new Set<string>();
  const seenOrganizationIds = new Set<number>();
  for (const organization of candidate.organizations) {
    if (
      !organization || !Number.isSafeInteger(organization.id) || organization.id <= 0 ||
      typeof organization.slug !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,31}$/.test(organization.slug) ||
      typeof organization.name !== 'string' || !organization.name.trim() ||
      !Number.isSafeInteger(organization.owner_id) || !userIds.has(organization.owner_id) ||
      !Number.isSafeInteger(organization.storage_quota_mb) ||
      organization.storage_quota_mb < 10 || organization.storage_quota_mb > 102_400 ||
      !Number.isSafeInteger(organization.retention_days) ||
      organization.retention_days < 0 || organization.retention_days > 3650 ||
      seenSlugs.has(organization.slug) || seenOrganizationIds.has(organization.id)
    ) continue;
    seenSlugs.add(organization.slug);
    seenOrganizationIds.add(organization.id);
    validOrganizationIds.add(organization.id);
    organizations.push({
      ...organization,
      name: String(organization.name).slice(0, 80),
      description: typeof organization.description === 'string' ? organization.description.slice(0, 280) : null,
      created_at: String(organization.created_at || ''),
      updated_at: String(organization.updated_at || ''),
    });
  }

  const members: OrganizationSnapshot['members'] = [];
  const memberKeys = new Set<string>();
  for (const member of candidate.members) {
    if (
      !member || !Number.isSafeInteger(member.organization_id) || !validOrganizationIds.has(member.organization_id) ||
      !Number.isSafeInteger(member.user_id) || !userIds.has(member.user_id) ||
      !['owner', 'admin', 'member'].includes(member.role)
    ) continue;
    const organization = organizations.find((item) => item.id === member.organization_id)!;
    const key = `${member.organization_id}:${member.user_id}`;
    if (memberKeys.has(key)) continue;
    memberKeys.add(key);
    members.push({
      ...member,
      role: member.user_id === organization.owner_id ? 'owner' : member.role === 'owner' ? 'member' : member.role,
      joined_at: String(member.joined_at || organization.created_at),
    });
  }
  for (const organization of organizations) {
    const key = `${organization.id}:${organization.owner_id}`;
    if (memberKeys.has(key)) continue;
    memberKeys.add(key);
    members.push({
      organization_id: organization.id,
      user_id: organization.owner_id,
      role: 'owner',
      joined_at: organization.created_at,
    });
  }

  const linkedWorkspaceIds = new Set<number>();
  const workspaces: OrganizationSnapshot['workspaces'] = [];
  for (const link of candidate.workspaces) {
    if (
      !link || !Number.isSafeInteger(link.organization_id) || !validOrganizationIds.has(link.organization_id) ||
      !Number.isSafeInteger(link.workspace_id) || !workspaceIds.has(link.workspace_id) || link.workspace_id <= 0 ||
      linkedWorkspaceIds.has(link.workspace_id)
    ) continue;
    const organization = organizations.find((item) => item.id === link.organization_id)!;
    linkedWorkspaceIds.add(link.workspace_id);
    workspaces.push({
      ...link,
      linked_by: userIds.has(link.linked_by) ? link.linked_by : organization.owner_id,
      linked_at: String(link.linked_at || organization.created_at),
    });
  }

  const auditByOrganization = new Map<number, OrganizationSnapshot['audit']>();
  const auditIds = new Set<number>();
  for (const entry of candidate.audit) {
    if (
      !entry || !Number.isSafeInteger(entry.organization_id) || !validOrganizationIds.has(entry.organization_id) ||
      !Number.isSafeInteger(entry.id) || entry.id <= 0 || auditIds.has(entry.id) ||
      typeof entry.action !== 'string' || !entry.action.trim()
    ) continue;
    auditIds.add(entry.id);
    let entries = auditByOrganization.get(entry.organization_id);
    if (!entries) {
      entries = [];
      auditByOrganization.set(entry.organization_id, entries);
    }
    entries.push({
      ...entry,
      user_id: entry.user_id !== null && userIds.has(entry.user_id) ? entry.user_id : null,
      username: typeof entry.username === 'string' ? entry.username : null,
      action: String(entry.action),
      details: String(entry.details || '').replace(/[\r\n\0]+/g, ' ').trim().slice(0, 300),
      created_at: String(entry.created_at || ''),
    });
  }
  const audit: OrganizationSnapshot['audit'] = [];
  for (const entries of auditByOrganization.values()) {
    entries.sort((a, b) => a.id - b.id);
    audit.push(...entries.slice(-1000));
  }
  audit.sort((a, b) => a.id - b.id);

  return { organizations, members, workspaces, audit };
}

export function prepareSnapshotForRestore(raw: unknown): PreparedSnapshotState {
  const unwrapped = unwrapBackupPayload(raw);
  if (!unwrapped || typeof unwrapped !== 'object') {
    throw new Error('Некорректный формат резервной копии');
  }
  const snap = unwrapped as Partial<StoreSnapshot>;
  if (!Array.isArray(snap.users) || !Array.isArray(snap.chats) || !Array.isArray(snap.messages) || !snap.seq) {
    throw new Error('Отсутствуют обязательные разделы резервной копии');
  }

  // Decrypt sealed secrets BEFORE clearing live state or starting DB mutations so invalid/tampered snapshots fail closed
  let unsealedSecrets: SealedBackupSecrets | null = null;
  if (snap.sealed_secrets) {
    const plain = decryptAesGcmPayload(snap.sealed_secrets, BACKUP_SECRETS_PURPOSE).toString('utf-8');
    unsealedSecrets = JSON.parse(plain) as SealedBackupSecrets;
  } else {
    const hasRedactedUsers = snap.users.some(
      ([, u]) => u && (u.password_hash === REDACTED_SECRET || u.salt === REDACTED_SECRET)
    );
    if (hasRedactedUsers) {
      throw new Error('Отсутствует или повреждена защищённая секция секретов резервной копии');
    }
  }

  const userSecretMap = new Map<
    number,
    { password_hash: string; salt: string; two_factor_secret: string | null }
  >();
  if (unsealedSecrets && Array.isArray(unsealedSecrets.user_secrets)) {
    for (const entry of unsealedSecrets.user_secrets) {
      userSecretMap.set(entry.user_id, {
        password_hash: entry.password_hash,
        salt: entry.salt,
        two_factor_secret: entry.two_factor_secret,
      });
    }
  }

  const webhookSecretMap = new Map<number, string | null>();
  if (unsealedSecrets && Array.isArray(unsealedSecrets.webhook_secrets)) {
    for (const entry of unsealedSecrets.webhook_secrets) {
      webhookSecretMap.set(entry.webhook_id, entry.secret);
    }
  }

  const users: UserRecord[] = [];
  const userIds = new Set<number>();
  for (const [id, u] of snap.users) {
    if (!u) continue;
    const secret = userSecretMap.get(id);
    const restoredUser: UserRecord = {
      ...u,
      password_hash: secret ? secret.password_hash : u.password_hash,
      salt: secret ? secret.salt : u.salt,
      two_factor_secret: secret ? secret.two_factor_secret : u.two_factor_secret,
    };
    users.push(restoredUser);
    userIds.add(restoredUser.id);
  }

  const now = Date.now();
  let maxSessionId = Number(snap.seq.session || 0);
  const sessionsToRestore = unsealedSecrets
    ? unsealedSecrets.sessions || []
    : Array.isArray(snap.sessions)
      ? snap.sessions
      : [];

  const sessions: SessionRecord[] = [];
  const seenSessionHashes = new Set<string>();
  for (const [sid, s] of sessionsToRestore) {
    if (s && s.expires_at > now && userIds.has(s.user_id) && !seenSessionHashes.has(s.token_hash)) {
      sessions.push({ ...s });
      seenSessionHashes.add(s.token_hash);
      if (sid > maxSessionId) maxSessionId = sid;
    }
  }
  for (const [sid, s] of db.sessions.entries()) {
    if (s.expires_at > now && userIds.has(s.user_id) && !seenSessionHashes.has(s.token_hash)) {
      sessions.push({ ...s });
      seenSessionHashes.add(s.token_hash);
      if (sid > maxSessionId) maxSessionId = sid;
    }
  }

  const chats = snap.chats.filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1])).map(([, c]) => ({ ...c }));
  const chatMembers = Array.isArray(snap.chatMembers) ? snap.chatMembers.map((m) => ({ ...m })) : [];
  const messages = snap.messages.filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1])).map(([, m]) => ({ ...m }));
  const messageEdits = Array.isArray(snap.messageEdits) ? snap.messageEdits.map((e) => ({ ...e })) : [];
  const reactions = Array.isArray(snap.reactions) ? snap.reactions.map((r) => ({ ...r })) : [];

  const files: FileRecord[] = [];
  const externalStorageFileIds: number[] = [];
  if (Array.isArray(snap.files)) {
    for (const [fileId, f] of snap.files) {
      if (!f) continue;
      const { iv_b64, auth_tag_b64, data_b64, external_storage, ...rest } = f;
      const data = Buffer.from(data_b64 || '', 'base64');
      if (data.length === 0) {
        if (external_storage !== true || !Number.isInteger(fileId) || fileId <= 0 || !rest.checksum) {
          throw new Error(`Содержимое файла ${fileId} отсутствует в резервной копии и не отмечено как внешнее хранилище`);
        }
        externalStorageFileIds.push(fileId);
      }
      files.push({
        ...rest,
        iv: Buffer.from(iv_b64 || '', 'base64'),
        auth_tag: Buffer.from(auth_tag_b64 || '', 'base64'),
        data,
      });
    }
  }

  const polls = Array.isArray(snap.polls)
    ? snap.polls
        .filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1]))
        .map(([, p]) => ({ ...p, options: [...p.options] }))
    : [];
  const pollVotes = Array.isArray(snap.pollVotes) ? snap.pollVotes.map((v) => ({ ...v })) : [];
  const notifications = Array.isArray(snap.notifications) ? snap.notifications.map((n) => ({ ...n })) : [];
  const userGroups = Array.isArray(snap.userGroups)
    ? snap.userGroups
        .filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1]))
        .map(([, g]) => ({ ...g }))
    : [];
  const groupMembers = Array.isArray(snap.groupMembers) ? snap.groupMembers.map((gm) => ({ ...gm })) : [];

  const webhooks: WebhookRecord[] = [];
  if (Array.isArray(snap.webhooks)) {
    for (const [id, w] of snap.webhooks) {
      if (!w) continue;
      webhooks.push({
        ...w,
        secret: webhookSecretMap.has(id) ? (webhookSecretMap.get(id) ?? null) : w.secret,
      });
    }
  }

  const pushRaw = unsealedSecrets
    ? unsealedSecrets.push_subscriptions || []
    : Array.isArray(snap.pushSubscriptions)
      ? snap.pushSubscriptions.filter(
          (sub) => sub && sub.p256dh !== REDACTED_SECRET && sub.auth !== REDACTED_SECRET
        )
      : [];
  const pushSubscriptions: PushSubscriptionRecord[] = pushRaw
    .filter((sub) => sub && sub.endpoint && userIds.has(sub.user_id))
    .map((sub) => ({ ...sub }));

  const scheduledMessages = Array.isArray(snap.scheduledMessages)
    ? snap.scheduledMessages
        .filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1]))
        .map(([, sm]) => ({
          ...sm,
          // A processing lease belongs to the process that created the backup.
          // It cannot be resumed after restore, regardless of the target backend.
          status: sm.status === 'processing' ? 'pending' : sm.status,
          claim_token: null,
          lease_until: null,
          attempts: typeof sm.attempts === 'number' && Number.isInteger(sm.attempts) && sm.attempts >= 0
            ? sm.attempts
            : 0,
        }))
    : [];
  const chatTasks = Array.isArray(snap.chatTasks)
    ? snap.chatTasks
        .filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1]))
        .map(([, task]) => ({ ...task }))
    : [];
  const workspaces = Array.isArray(snap.workspaces)
    ? snap.workspaces
        .filter((entry): entry is [number, NonNullable<(typeof entry)[1]>] => Boolean(entry[1]))
        .map(([, ws]) => ({ ...ws }))
    : [];

  const workspaceMembers: WorkspaceMemberRecord[] = [];
  if (Array.isArray(snap.workspaceMembers)) {
    for (const [, membersList] of snap.workspaceMembers) {
      if (!Array.isArray(membersList)) continue;
      for (const m of membersList) {
        if (m && Number.isInteger(m.user_id)) {
          workspaceMembers.push({ ...m });
        }
      }
    }
  }

  // The workspace owner must always retain an owner membership. Older or
  // partially damaged snapshots may omit that relation or contain a weaker role.
  const uniqueWorkspaceMembers: WorkspaceMemberRecord[] = [];
  const workspaceMemberIndex = new Map<string, number>();
  for (const member of workspaceMembers) {
    const key = String(member.workspace_id) + ':' + String(member.user_id);
    if (workspaceMemberIndex.has(key)) continue;
    workspaceMemberIndex.set(key, uniqueWorkspaceMembers.length);
    uniqueWorkspaceMembers.push(member);
  }
  workspaceMembers.splice(0, workspaceMembers.length, ...uniqueWorkspaceMembers);

  for (const workspace of workspaces) {
    if (!userIds.has(workspace.owner_id)) continue;
    const key = String(workspace.id) + ':' + String(workspace.owner_id);
    const existingIndex = workspaceMemberIndex.get(key);
    if (existingIndex !== undefined) {
      workspaceMembers[existingIndex] = { ...workspaceMembers[existingIndex]!, role: 'owner' };
    } else {
      workspaceMemberIndex.set(key, workspaceMembers.length);
      workspaceMembers.push({
        workspace_id: workspace.id,
        user_id: workspace.owner_id,
        role: 'owner',
        joined_at: workspace.created_at,
      });
    }
  }

  const workspaceChats: WorkspaceChatRecord[] = [];
  if (Array.isArray(snap.workspaceChats)) {
    for (const [, chatsList] of snap.workspaceChats) {
      if (!Array.isArray(chatsList)) continue;
      for (const wc of chatsList) {
        if (wc && Number.isInteger(wc.chat_id)) {
          workspaceChats.push({ ...wc });
        }
      }
    }
  }

  const workspaceIds = new Set(workspaces.map((workspace) => workspace.id));
  const chatIds = new Set(chats.map((chat) => chat.id));
  const taskIds = new Set(chatTasks.map((task) => task.id));
  const wikiPageEntries = snap.wikiPages ?? [];
  if (!Array.isArray(wikiPageEntries)) throw new Error('Некорректный раздел страниц Wiki в резервной копии');
  const wikiPageById = new Map<number, WikiPageSnapshotRecord>();
  for (const entry of wikiPageEntries as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new Error('Некорректная запись страницы Wiki');
    const [key, rawPage] = entry as [number, unknown];
    if (!rawPage || typeof rawPage !== 'object') throw new Error('Некорректная запись страницы Wiki');
    const page = rawPage as Partial<WikiPageRecord>;
    if (
      !Number.isSafeInteger(key) || key <= 0 || page.id !== key ||
      !Number.isSafeInteger(page.workspace_id) || !workspaceIds.has(page.workspace_id!) ||
      (page.parent_id !== null && (!Number.isSafeInteger(page.parent_id) || page.parent_id! <= 0)) ||
      typeof page.title !== 'string' || !page.title.trim() || page.title.length > 120 ||
      typeof page.content !== 'string' || page.content.length > 50_000 ||
      !Number.isSafeInteger(page.version) || page.version! <= 0 ||
      !Number.isSafeInteger(page.created_by) || !userIds.has(page.created_by!) ||
      !Number.isSafeInteger(page.updated_by) || !userIds.has(page.updated_by!) ||
      typeof page.created_at !== 'string' || typeof page.updated_at !== 'string' ||
      !Array.isArray(page.linked_chat_ids) || !Array.isArray(page.linked_task_ids) ||
      wikiPageById.has(key)
    ) throw new Error('Некорректные данные страницы Wiki в резервной копии');
    wikiPageById.set(key, {
      id: key,
      workspace_id: page.workspace_id!,
      parent_id: page.parent_id ?? null,
      title: page.title,
      content: page.content,
      linked_chat_ids: [...new Set(page.linked_chat_ids.filter((id): id is number => Number.isSafeInteger(id) && id > 0 && chatIds.has(id)))].slice(0, 20),
      linked_task_ids: [...new Set(page.linked_task_ids.filter((id): id is number => Number.isSafeInteger(id) && id > 0 && taskIds.has(id)))].slice(0, 20),
      version: page.version!,
      created_by: page.created_by!,
      updated_by: page.updated_by!,
      created_at: page.created_at,
      updated_at: page.updated_at,
    });
  }
  for (const page of wikiPageById.values()) {
    if (page.parent_id !== null) {
      const parent = wikiPageById.get(page.parent_id);
      if (!parent || parent.workspace_id !== page.workspace_id) {
        throw new Error('Родительская страница Wiki отсутствует или находится в другом пространстве');
      }
    }
  }
  const wikiPages: WikiPageSnapshotRecord[] = [];
  const visitingWikiPages = new Set<number>();
  const visitedWikiPages = new Set<number>();
  for (const startId of wikiPageById.keys()) {
    if (visitedWikiPages.has(startId)) continue;
    const chain: number[] = [];
    let currentId: number | null = startId;
    while (currentId !== null && !visitedWikiPages.has(currentId)) {
      if (visitingWikiPages.has(currentId)) {
        throw new Error('Обнаружен цикл в дереве страниц Wiki резервной копии');
      }
      const current = wikiPageById.get(currentId);
      if (!current) throw new Error('Родительская страница Wiki отсутствует в резервной копии');
      visitingWikiPages.add(currentId);
      chain.push(currentId);
      currentId = current.parent_id;
    }
    while (chain.length > 0) {
      const pageId = chain.pop()!;
      visitingWikiPages.delete(pageId);
      visitedWikiPages.add(pageId);
      wikiPages.push(wikiPageById.get(pageId)!);
    }
  }

  const wikiRevisionEntries = snap.wikiRevisions ?? [];
  if (!Array.isArray(wikiRevisionEntries)) throw new Error('Некорректный раздел ревизий Wiki в резервной копии');
  const wikiRevisions: WikiRevisionSnapshotRecord[] = [];
  let maxWikiRevisionId = 0;
  const seenWikiRevisionIds = new Set<number>();
  const seenWikiRevisionVersions = new Set<string>();
  for (const entry of wikiRevisionEntries as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2 || !Array.isArray(entry[1])) {
      throw new Error('Некорректная запись истории Wiki в резервной копии');
    }
    const [pageId, rawRevisions] = entry as [number, unknown[]];
    const page = wikiPageById.get(pageId);
    if (!page) throw new Error('История Wiki ссылается на отсутствующую страницу');
    const validForPage: WikiRevisionSnapshotRecord[] = [];
    for (const rawRevision of rawRevisions) {
      if (!rawRevision || typeof rawRevision !== 'object') throw new Error('Некорректная ревизия Wiki');
      const revision = rawRevision as Partial<WikiRevision>;
      const versionKey = `${pageId}:${revision.version}`;
      if (
        !Number.isSafeInteger(revision.id) || revision.id! <= 0 ||
        revision.page_id !== pageId ||
        !Number.isSafeInteger(revision.version) || revision.version! <= 0 || revision.version! > page.version ||
        typeof revision.title !== 'string' || !revision.title.trim() || revision.title.length > 120 ||
        typeof revision.content !== 'string' || revision.content.length > 50_000 ||
        !Number.isSafeInteger(revision.editor_id) || !userIds.has(revision.editor_id!) ||
        typeof revision.created_at !== 'string' ||
        seenWikiRevisionIds.has(revision.id!) || seenWikiRevisionVersions.has(versionKey)
      ) throw new Error('Некорректные данные ревизии Wiki в резервной копии');
      seenWikiRevisionIds.add(revision.id!);
      maxWikiRevisionId = Math.max(maxWikiRevisionId, revision.id!);
      seenWikiRevisionVersions.add(versionKey);
      validForPage.push({
        id: revision.id!, page_id: pageId, version: revision.version!,
        title: revision.title, content: revision.content,
        editor_id: revision.editor_id!, created_at: revision.created_at,
      });
    }
    validForPage.sort((a, b) => a.version - b.version || a.id - b.id);
    wikiRevisions.push(...validForPage.slice(-50));
  }
  const wikiPageSeq = wikiPages.reduce((maxId, page) => Math.max(maxId, page.id), Number(snap.seq.wikiPage || 0));
  const wikiRevisionSeq = Math.max(maxWikiRevisionId, Number(snap.seq.wikiRevision || 0));

  const organizations = prepareOrganizationSnapshot(snap.organizations, userIds, new Set(workspaces.map((workspace) => workspace.id)));
  const auditLog = Array.isArray(snap.auditLog) ? snap.auditLog.map((a) => ({ ...a })) : [];
  const seq = {
    user: Number(snap.seq.user || 0),
    session: maxSessionId,
    chat: Number(snap.seq.chat || 0),
    message: Number(snap.seq.message || 0),
    messageEdit: Number(snap.seq.messageEdit || 0),
    file: Number(snap.seq.file || 0),
    poll: Number(snap.seq.poll || 0),
    notification: Number(snap.seq.notification || 0),
    audit: Number(snap.seq.audit || 0),
    group: Number(snap.seq.group || 0),
    webhook: Number(snap.seq.webhook || 0),
    webhookDelivery: Number(snap.seq.webhookDelivery || 0),
    scheduledMessage: Number((snap.seq as { scheduledMessage?: number }).scheduledMessage || 0),
    task: Number((snap.seq as { task?: number }).task || 0),
    workspace: Number((snap.seq as { workspace?: number }).workspace || 0),
    wikiPage: wikiPageSeq,
    wikiRevision: wikiRevisionSeq,
  };

  return {
    users,
    sessions,
    chats,
    chatMembers,
    messages,
    messageEdits,
    reactions,
    files,
    externalStorageFileIds,
    polls,
    pollVotes,
    notifications,
    userGroups,
    groupMembers,
    webhooks,
    pushSubscriptions,
    scheduledMessages,
    chatTasks,
    workspaces,
    workspaceMembers,
    workspaceChats,
    wikiPages,
    wikiRevisions,
    organizations,
    auditLog,
    seq,
  };
}

function applyPreparedSnapshotToMemDb(prepared: PreparedSnapshotState): {
  restored_users: number;
  restored_chats: number;
  restored_messages: number;
} {
  resetStore();

  for (const u of prepared.users) {
    db.users.set(u.id, { ...u });
    db.usersByUsername.set(u.username, u.id);
  }
  for (const s of prepared.sessions) {
    db.sessions.set(s.id, { ...s });
    db.sessionsByTokenHash.set(s.token_hash, s.id);
  }
  for (const c of prepared.chats) {
    db.chats.set(c.id, { ...c });
  }
  db.chatMembers.push(...prepared.chatMembers.map((m) => ({ ...m })));
  for (const m of prepared.messages) {
    db.messages.set(m.id, { ...m });
  }
  db.messageEdits.push(...prepared.messageEdits.map((e) => ({ ...e })));
  db.reactions.push(...prepared.reactions.map((r) => ({ ...r })));
  for (const f of prepared.files) {
    db.files.set(f.id, { ...f });
  }
  for (const p of prepared.polls) {
    db.polls.set(p.id, { ...p, options: [...p.options] });
  }
  db.pollVotes.push(...prepared.pollVotes.map((v) => ({ ...v })));
  db.notifications.push(...prepared.notifications.map((n) => ({ ...n })));
  for (const g of prepared.userGroups) {
    db.userGroups.set(g.id, { ...g });
  }
  db.groupMembers.push(...prepared.groupMembers.map((gm) => ({ ...gm })));
  for (const w of prepared.webhooks) {
    db.webhooks.set(w.id, { ...w });
  }
  for (const sub of prepared.pushSubscriptions) {
    db.pushSubscriptions.set(sub.endpoint, { ...sub });
  }
  markPushSubscriptionsRestored();
  if (prepared.pushSubscriptions.length > 0) {
    persistPushSubscriptions();
  }
  for (const sm of prepared.scheduledMessages) {
    db.scheduledMessages.set(sm.id, { ...sm });
  }
  for (const task of prepared.chatTasks) {
    db.chatTasks.set(task.id, { ...task });
  }
  for (const ws of prepared.workspaces) {
    db.workspaces.set(ws.id, { ...ws });
  }
  for (const m of prepared.workspaceMembers) {
    let map = db.workspaceMembers.get(m.workspace_id);
    if (!map) {
      map = new Map<number, WorkspaceMemberRecord>();
      db.workspaceMembers.set(m.workspace_id, map);
    }
    map.set(m.user_id, { ...m });
  }
  for (const wc of prepared.workspaceChats) {
    let map = db.workspaceChats.get(wc.workspace_id);
    if (!map) {
      map = new Map<number, WorkspaceChatRecord>();
      db.workspaceChats.set(wc.workspace_id, map);
    }
    map.set(wc.chat_id, { ...wc });
  }
  db.auditLog.push(...prepared.auditLog.map((a) => ({ ...a })));
  restoreOrganizationsSnapshotToMemory(prepared.organizations);
  restoreWikiSnapshot({
    pages: prepared.wikiPages.map((page) => [page.id, page]),
    revisions: prepared.wikiRevisions.reduce<Array<[number, WikiRevision[]]>>((groups, revision) => {
      const existing = groups.find(([pageId]) => pageId === revision.page_id);
      if (existing) existing[1].push(revision);
      else groups.push([revision.page_id, [revision]]);
      return groups;
    }, []),
    pageSeq: prepared.seq.wikiPage,
    revisionSeq: prepared.seq.wikiRevision,
  });
  db.seq = { ...prepared.seq };
  rebuildIndexes();

  return {
    restored_users: db.users.size,
    restored_chats: db.chats.size,
    restored_messages: db.messages.size,
  };
}

export function restoreStoreSnapshot(raw: unknown): {
  restored_users: number;
  restored_chats: number;
  restored_messages: number;
} {
  if (isPostgresBackupRestoreActive()) {
    throw new Error('Для PostgreSQL используйте асинхронное восстановление резервной копии');
  }
  const prepared = prepareSnapshotForRestore(raw);
  for (const fileId of prepared.externalStorageFileIds) {
    const file = prepared.files.find((item) => item.id === fileId);
    if (!file) {
      throw new Error(`Файл ${fileId} отсутствует в подготовленном состоянии восстановления`);
    }
    if (getStorageDriver() !== 'fs') {
      throw new Error('Синхронное восстановление не может проверить внешнее хранилище; используйте асинхронное восстановление');
    }
    const legacyStorageKey = `file_${file.id}_${file.checksum.slice(0, 12)}.enc`;
    const storageKey = file.storage_key || legacyStorageKey;
    let stream = getEncryptedObjectReadStream(storageKey);
    if (!stream && storageKey !== legacyStorageKey) {
      stream = getEncryptedObjectReadStream(legacyStorageKey);
      if (stream) file.storage_key = legacyStorageKey;
    }
    if (!stream) {
      throw new Error(`Внешнее содержимое файла ${fileId} недоступно; восстановление отменено до изменения данных`);
    }
    stream.destroy();
  }
  return applyPreparedSnapshotToMemDb(prepared);
}

export async function restoreStoreSnapshotAsync(raw: unknown): Promise<{
  restored_users: number;
  restored_chats: number;
  restored_messages: number;
  restored_backend: 'postgres' | 'memory';
}> {
  const prepared = prepareSnapshotForRestore(raw);
  for (const fileId of prepared.externalStorageFileIds) {
    const file = prepared.files.find((item) => item.id === fileId);
    if (!file) {
      throw new Error(`Файл ${fileId} отсутствует в подготовленном состоянии восстановления`);
    }
    const legacyStorageKey = `file_${file.id}_${file.checksum.slice(0, 12)}.enc`;
    const storageKey = file.storage_key || legacyStorageKey;
    try {
      let stored = await getEncryptedObject(storageKey);
      if (!stored && storageKey !== legacyStorageKey) {
        stored = await getEncryptedObject(legacyStorageKey);
        if (stored) file.storage_key = legacyStorageKey;
      }
      if (!stored || stored.length === 0) {
        throw new Error('объект не найден или пуст');
      }
      if (file.stored_size > 0 && stored.length !== file.stored_size) {
        throw new Error('размер зашифрованного объекта не совпадает с метаданными');
      }
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        getFileEncryptionKeyById(file.key_id || 'v1'),
        file.iv
      );
      decipher.setAuthTag(file.auth_tag);
      const decrypted = Buffer.concat([decipher.update(stored), decipher.final()]);
      const plain = file.compressed ? zlib.gunzipSync(decrypted) : decrypted;
      const checksum = crypto.createHash('sha256').update(plain).digest('hex');
      if (plain.length !== file.size || checksum !== file.checksum) {
        throw new Error('контрольная сумма или размер исходного файла не совпадает');
      }
    } catch (error) {
      throw new Error(`Внешнее содержимое файла ${fileId} повреждено или недоступно; восстановление отменено до изменения данных: ${error instanceof Error ? error.message : 'ошибка чтения'}`, { cause: error });
    }
  }
  if (isPostgresBackupRestoreActive()) {
    await restorePreparedSnapshotToPostgres(prepared);
    const stats = applyPreparedSnapshotToMemDb(prepared);
    markDbHydrated(true);
    return { ...stats, restored_backend: 'postgres' };
  }
  const stats = applyPreparedSnapshotToMemDb(prepared);
  return { ...stats, restored_backend: 'memory' };
}
