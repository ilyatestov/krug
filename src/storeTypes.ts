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
  /** Active immutable object key; null/undefined means legacy deterministic key. */
  storage_key?: string | null;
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
  payload_json?: string | null;
  retried_from?: number | null;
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
  status: 'pending' | 'processing' | 'sent' | 'failed';
  error: string | null;
  sent_message_id: number | null;
  claim_token?: string | null;
  lease_until?: string | null;
  attempts?: number;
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
