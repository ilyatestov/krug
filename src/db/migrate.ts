import { sql } from 'drizzle-orm';
import { db, isDatabaseConfigured } from './index.ts';
import { schemaMigrations } from './schema.ts';

export interface MigrationDef {
  version: string;
  description: string;
  checkExists: () => Promise<boolean>;
  up: () => Promise<void>;
}

async function indexExists(indexName: string): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = ${indexName} LIMIT 1`
  );
  return Array.isArray(res.rows) && res.rows.length > 0;
}

async function columnExists(tableName: string, columnName: string): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${tableName} AND column_name = ${columnName} LIMIT 1`
  );
  return Array.isArray(res.rows) && res.rows.length > 0;
}

async function tableExists(tableName: string): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ${tableName} LIMIT 1`
  );
  return Array.isArray(res.rows) && res.rows.length > 0;
}

async function constraintExists(constraintName: string | string[], tableName = 'chat_tasks'): Promise<boolean> {
  const names = Array.isArray(constraintName) ? constraintName : [constraintName];
  for (const name of names) {
    const res = await db.execute(
      sql`SELECT 1 FROM pg_constraint WHERE conname = ${name} AND conrelid = to_regclass('public.' || ${tableName}) LIMIT 1`
    );
    if (Array.isArray(res.rows) && res.rows.length > 0) return true;
  }
  return false;
}

async function primaryKeyExists(tableName: string): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM pg_constraint WHERE contype = 'p' AND conrelid = to_regclass('public.' || ${tableName}) LIMIT 1`
  );
  return Array.isArray(res.rows) && res.rows.length > 0;
}

const MIGRATIONS: MigrationDef[] = [
  {
    version: '0001_gin_russian_fts',
    description: 'Cyrillic Russian GIN full-text search index on messages.body',
    checkExists: () => indexExists('messages_body_ru_gin_idx'),
    up: async () => {
      await db.execute(
        sql`CREATE INDEX IF NOT EXISTS messages_body_ru_gin_idx ON public.messages USING GIN (to_tsvector('russian', body))`
      );
    },
  },
  {
    version: '0002_chat_search_idx',
    description: 'Index on chats(title) and users(email) for fast directory lookups',
    checkExists: async () => (await indexExists('chats_title_idx')) && (await indexExists('users_email_idx')),
    up: async () => {
      await db.execute(sql`CREATE INDEX IF NOT EXISTS chats_title_idx ON public.chats (title)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS users_email_idx ON public.users (email)`);
    },
  },
  {
    version: '0003_schema_block7_9_cols',
    description: 'Add pinned_message_id, muted, key_id, and forwarded_from columns',
    checkExists: async () =>
      (await columnExists('chats', 'pinned_message_id')) &&
      (await columnExists('chat_members', 'muted')) &&
      (await columnExists('files', 'key_id')) &&
      (await columnExists('messages', 'forwarded_from')),
    up: async () => {
      await db.execute(sql`ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS pinned_message_id integer`);
      await db.execute(sql`ALTER TABLE public.chat_members ADD COLUMN IF NOT EXISTS muted integer NOT NULL DEFAULT 0`);
      await db.execute(sql`ALTER TABLE public.files ADD COLUMN IF NOT EXISTS key_id text NOT NULL DEFAULT 'v1'`);
      await db.execute(sql`ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS forwarded_from integer`);
    },
  },
  {
    version: '0004_polls_and_votes',
    description: 'Add polls and poll_votes tables for in-chat voting',
    checkExists: async () => (await tableExists('polls')) && (await tableExists('poll_votes')),
    up: async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.polls (
          id serial PRIMARY KEY,
          chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE,
          message_id integer NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
          creator_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          question text NOT NULL,
          options_json text NOT NULL,
          allows_multiple boolean NOT NULL DEFAULT false,
          is_closed boolean NOT NULL DEFAULT false,
          created_at timestamptz NOT NULL DEFAULT now(),
          closed_at timestamptz
        )
      `);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS polls_chat_idx ON public.polls (chat_id)`);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS polls_message_uidx ON public.polls (message_id)`);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.poll_votes (
          id serial PRIMARY KEY,
          poll_id integer NOT NULL REFERENCES public.polls(id) ON DELETE CASCADE,
          user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          option_id integer NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.execute(
        sql`CREATE UNIQUE INDEX IF NOT EXISTS poll_votes_poll_user_opt_uidx ON public.poll_votes (poll_id, user_id, option_id)`
      );
      await db.execute(sql`CREATE INDEX IF NOT EXISTS poll_votes_poll_idx ON public.poll_votes (poll_id)`);
    },
  },
  {
    version: '0005_mini_telegram_features',
    description: 'Add is_pinned/pinned_at to chat_members and link_preview_json/voice_duration_sec to messages',
    checkExists: async () =>
      (await columnExists('chat_members', 'is_pinned')) &&
      (await columnExists('chat_members', 'pinned_at')) &&
      (await columnExists('messages', 'link_preview_json')) &&
      (await columnExists('messages', 'voice_duration_sec')),
    up: async () => {
      await db.execute(sql`ALTER TABLE public.chat_members ADD COLUMN IF NOT EXISTS is_pinned integer NOT NULL DEFAULT 0`);
      await db.execute(sql`ALTER TABLE public.chat_members ADD COLUMN IF NOT EXISTS pinned_at timestamptz`);
      await db.execute(sql`ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS link_preview_json text`);
      await db.execute(sql`ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS voice_duration_sec integer`);
    },
  },
  {
    version: '0006_invite_links',
    description: 'Add invite_token column to chats for shareable invite links',
    checkExists: async () => columnExists('chats', 'invite_token'),
    up: async () => {
      await db.execute(sql`ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS invite_token text`);
      await db.execute(
        sql`CREATE INDEX IF NOT EXISTS chats_invite_token_idx ON public.chats (invite_token)`
      );
    },
  },
  {
    version: '0007_channels_multipin_avatars',
    description: 'Add pinned_message_ids and avatar_path columns to chats',
    checkExists: async () =>
      (await columnExists('chats', 'pinned_message_ids')) &&
      (await columnExists('chats', 'avatar_path')),
    up: async () => {
      await db.execute(sql`ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS pinned_message_ids text`);
      await db.execute(sql`ALTER TABLE public.chats ADD COLUMN IF NOT EXISTS avatar_path text`);
    },
  },
  {
    version: '0008_chat_tasks',
    description: 'Persist in-chat tasks in PostgreSQL',
    checkExists: async () =>
      (await tableExists('chat_tasks')) &&
      (await indexExists('chat_tasks_chat_done_id_idx')) &&
      (await indexExists('chat_tasks_assignee_due_idx')) &&
      (await constraintExists('chat_tasks_is_done_check')) &&
      (await constraintExists(['chat_tasks_chat_id_fkey', 'chat_tasks_chat_id_chats_id_fk'])) &&
      (await constraintExists(['chat_tasks_created_by_fkey', 'chat_tasks_created_by_users_id_fk'])) &&
      (await constraintExists(['chat_tasks_assignee_id_fkey', 'chat_tasks_assignee_id_users_id_fk'])) &&
      (await constraintExists(['chat_tasks_completed_by_fkey', 'chat_tasks_completed_by_users_id_fk'])),
    up: async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.chat_tasks (
          id serial PRIMARY KEY,
          chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE,
          title text NOT NULL,
          is_done integer NOT NULL DEFAULT 0 CHECK (is_done IN (0, 1)),
          created_by integer NOT NULL REFERENCES public.users(id),
          assignee_id integer REFERENCES public.users(id) ON DELETE SET NULL,
          due_date date,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          completed_by integer REFERENCES public.users(id) ON DELETE SET NULL,
          completed_at timestamptz
        )
      `);
      await db.execute(sql`ALTER TABLE public.chat_tasks ADD COLUMN IF NOT EXISTS title text`);
      await db.execute(sql`ALTER TABLE public.chat_tasks ADD COLUMN IF NOT EXISTS is_done integer NOT NULL DEFAULT 0`);
      await db.execute(sql`ALTER TABLE public.chat_tasks ADD COLUMN IF NOT EXISTS created_by integer`);
      await db.execute(sql`ALTER TABLE public.chat_tasks ADD COLUMN IF NOT EXISTS assignee_id integer`);
      await db.execute(sql`ALTER TABLE public.chat_tasks ADD COLUMN IF NOT EXISTS due_date date`);
      await db.execute(sql`ALTER TABLE public.chat_tasks ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()`);
      await db.execute(sql`ALTER TABLE public.chat_tasks ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()`);
      await db.execute(sql`ALTER TABLE public.chat_tasks ADD COLUMN IF NOT EXISTS completed_by integer`);
      await db.execute(sql`ALTER TABLE public.chat_tasks ADD COLUMN IF NOT EXISTS completed_at timestamptz`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS chat_tasks_chat_done_id_idx ON public.chat_tasks (chat_id, is_done, id)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS chat_tasks_assignee_due_idx ON public.chat_tasks (assignee_id, due_date)`);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chat_tasks_is_done_check' AND conrelid = 'public.chat_tasks'::regclass) THEN ALTER TABLE public.chat_tasks ADD CONSTRAINT chat_tasks_is_done_check CHECK (is_done IN (0, 1)); END IF; END $krug$`);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chat_tasks_chat_id_fkey' AND conrelid = 'public.chat_tasks'::regclass) THEN ALTER TABLE public.chat_tasks ADD CONSTRAINT chat_tasks_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.chats(id) ON DELETE CASCADE; END IF; END $krug$`);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chat_tasks_created_by_fkey' AND conrelid = 'public.chat_tasks'::regclass) THEN ALTER TABLE public.chat_tasks ADD CONSTRAINT chat_tasks_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id); END IF; END $krug$`);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chat_tasks_assignee_id_fkey' AND conrelid = 'public.chat_tasks'::regclass) THEN ALTER TABLE public.chat_tasks ADD CONSTRAINT chat_tasks_assignee_id_fkey FOREIGN KEY (assignee_id) REFERENCES public.users(id) ON DELETE SET NULL; END IF; END $krug$`);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chat_tasks_completed_by_fkey' AND conrelid = 'public.chat_tasks'::regclass) THEN ALTER TABLE public.chat_tasks ADD CONSTRAINT chat_tasks_completed_by_fkey FOREIGN KEY (completed_by) REFERENCES public.users(id) ON DELETE SET NULL; END IF; END $krug$`);
    },
  },
  {
    version: '0009_workspaces',
    description: 'Persist workspaces, members, and linked chats in PostgreSQL',
    checkExists: async () =>
      (await tableExists('workspaces')) &&
      (await tableExists('workspace_members')) &&
      (await tableExists('workspace_chats')) &&
      (await indexExists('workspaces_invite_code_uidx')) &&
      (await indexExists('workspaces_owner_idx')) &&
      (await indexExists('workspace_members_user_idx')) &&
      (await indexExists('workspace_chats_chat_idx')) &&
      (await primaryKeyExists('workspace_members')) &&
      (await primaryKeyExists('workspace_chats')) &&
      (await constraintExists('workspace_members_role_check', 'workspace_members')) &&
      (await constraintExists(['workspaces_owner_id_fkey', 'workspaces_owner_id_users_id_fk'], 'workspaces')) &&
      (await constraintExists(['workspace_members_workspace_id_fkey', 'workspace_members_workspace_id_workspaces_id_fk'], 'workspace_members')) &&
      (await constraintExists(['workspace_members_user_id_fkey', 'workspace_members_user_id_users_id_fk'], 'workspace_members')) &&
      (await constraintExists(['workspace_chats_workspace_id_fkey', 'workspace_chats_workspace_id_workspaces_id_fk'], 'workspace_chats')) &&
      (await constraintExists(['workspace_chats_chat_id_fkey', 'workspace_chats_chat_id_chats_id_fk'], 'workspace_chats')) &&
      (await constraintExists(['workspace_chats_added_by_fkey', 'workspace_chats_added_by_users_id_fk'], 'workspace_chats')),
    up: async () => {
      await db.execute(sql.raw("CREATE TABLE IF NOT EXISTS public.workspaces (id serial PRIMARY KEY, name text NOT NULL, description text, color text NOT NULL, owner_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE, invite_code text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())"));
      await db.execute(sql.raw("CREATE TABLE IF NOT EXISTS public.workspace_members (workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE, user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE, role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')), joined_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (workspace_id, user_id))"));
      await db.execute(sql.raw("CREATE TABLE IF NOT EXISTS public.workspace_chats (workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE, chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE, added_by integer NOT NULL REFERENCES public.users(id), added_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (workspace_id, chat_id))"));
      await db.execute(sql.raw("CREATE UNIQUE INDEX IF NOT EXISTS workspaces_invite_code_uidx ON public.workspaces (invite_code)"));
      await db.execute(sql.raw("CREATE INDEX IF NOT EXISTS workspaces_owner_idx ON public.workspaces (owner_id)"));
      await db.execute(sql.raw("CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON public.workspace_members (user_id)"));
      await db.execute(sql.raw("CREATE INDEX IF NOT EXISTS workspace_chats_chat_idx ON public.workspace_chats (chat_id)"));
      await db.execute(sql.raw("DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspaces_owner_id_fkey' AND conrelid = 'public.workspaces'::regclass) THEN ALTER TABLE public.workspaces ADD CONSTRAINT workspaces_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE; END IF; END $krug$"));
      await db.execute(sql.raw("DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE contype = 'p' AND conrelid = 'public.workspace_members'::regclass) THEN ALTER TABLE public.workspace_members ADD CONSTRAINT workspace_members_pkey PRIMARY KEY (workspace_id, user_id); END IF; END $krug$"));
      await db.execute(sql.raw("DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_members_workspace_id_fkey' AND conrelid = 'public.workspace_members'::regclass) THEN ALTER TABLE public.workspace_members ADD CONSTRAINT workspace_members_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE; END IF; END $krug$"));
      await db.execute(sql.raw("DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_members_user_id_fkey' AND conrelid = 'public.workspace_members'::regclass) THEN ALTER TABLE public.workspace_members ADD CONSTRAINT workspace_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE; END IF; END $krug$"));
      await db.execute(sql.raw("DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_members_role_check' AND conrelid = 'public.workspace_members'::regclass) THEN ALTER TABLE public.workspace_members ADD CONSTRAINT workspace_members_role_check CHECK (role IN ('owner', 'admin', 'member')); END IF; END $krug$"));
      await db.execute(sql.raw("DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE contype = 'p' AND conrelid = 'public.workspace_chats'::regclass) THEN ALTER TABLE public.workspace_chats ADD CONSTRAINT workspace_chats_pkey PRIMARY KEY (workspace_id, chat_id); END IF; END $krug$"));
      await db.execute(sql.raw("DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_chats_workspace_id_fkey' AND conrelid = 'public.workspace_chats'::regclass) THEN ALTER TABLE public.workspace_chats ADD CONSTRAINT workspace_chats_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE; END IF; END $krug$"));
      await db.execute(sql.raw("DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_chats_chat_id_fkey' AND conrelid = 'public.workspace_chats'::regclass) THEN ALTER TABLE public.workspace_chats ADD CONSTRAINT workspace_chats_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.chats(id) ON DELETE CASCADE; END IF; END $krug$"));
      await db.execute(sql.raw("DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_chats_added_by_fkey' AND conrelid = 'public.workspace_chats'::regclass) THEN ALTER TABLE public.workspace_chats ADD CONSTRAINT workspace_chats_added_by_fkey FOREIGN KEY (added_by) REFERENCES public.users(id); END IF; END $krug$"));
    },
  },
  {
    version: '0010_scheduled_messages',
    description: 'Persist scheduled messages in PostgreSQL',
    checkExists: async () =>
      (await tableExists('scheduled_messages')) &&
      (await indexExists('scheduled_messages_status_send_at_idx')) &&
      (await indexExists('scheduled_messages_chat_sender_status_idx')) &&
      (await constraintExists(['scheduled_messages_status_check', 'scheduled_messages_status_v2_check'], 'scheduled_messages')) &&
      (await constraintExists(['scheduled_messages_chat_id_fkey', 'scheduled_messages_chat_id_chats_id_fk'], 'scheduled_messages')) &&
      (await constraintExists(['scheduled_messages_sender_id_fkey', 'scheduled_messages_sender_id_users_id_fk'], 'scheduled_messages')),
    up: async () => {
      await db.execute(sql.raw("CREATE TABLE IF NOT EXISTS public.scheduled_messages (id serial PRIMARY KEY, chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE, sender_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE, body text NOT NULL, reply_to integer, send_at timestamptz NOT NULL, status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')), error text, sent_message_id integer, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())"));
      await db.execute(sql.raw('CREATE INDEX IF NOT EXISTS scheduled_messages_status_send_at_idx ON public.scheduled_messages (status, send_at)'));
      await db.execute(sql.raw('CREATE INDEX IF NOT EXISTS scheduled_messages_chat_sender_status_idx ON public.scheduled_messages (chat_id, sender_id, status, send_at)'));
      await db.execute(sql.raw("DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'scheduled_messages_status_check' AND conrelid = 'public.scheduled_messages'::regclass) THEN ALTER TABLE public.scheduled_messages ADD CONSTRAINT scheduled_messages_status_check CHECK (status IN ('pending', 'sent', 'failed')); END IF; END $krug$"));
      await db.execute(sql.raw("DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'scheduled_messages_chat_id_fkey' AND conrelid = 'public.scheduled_messages'::regclass) THEN ALTER TABLE public.scheduled_messages ADD CONSTRAINT scheduled_messages_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.chats(id) ON DELETE CASCADE; END IF; END $krug$"));
      await db.execute(sql.raw("DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'scheduled_messages_sender_id_fkey' AND conrelid = 'public.scheduled_messages'::regclass) THEN ALTER TABLE public.scheduled_messages ADD CONSTRAINT scheduled_messages_sender_id_fkey FOREIGN KEY (sender_id) REFERENCES public.users(id) ON DELETE CASCADE; END IF; END $krug$"));
    },
  },
  {
    version: '0011_scheduled_message_leases',
    description: 'Make scheduled message claims recoverable and finalize sends atomically',
    checkExists: async () => {
      const statusCheck = await db.execute(
        sql`SELECT 1 FROM pg_constraint
            WHERE conname IN ('scheduled_messages_status_check', 'scheduled_messages_status_v2_check')
              AND conrelid = 'public.scheduled_messages'::regclass
              AND pg_get_constraintdef(oid) LIKE '%processing%'
            LIMIT 1`
      );
      return (
        (await columnExists('scheduled_messages', 'claim_token')) &&
        (await columnExists('scheduled_messages', 'lease_until')) &&
        (await columnExists('scheduled_messages', 'attempts')) &&
        (await indexExists('scheduled_messages_processing_lease_idx')) &&
        Array.isArray(statusCheck.rows) &&
        statusCheck.rows.length > 0
      );
    },
    up: async () => {
      await db.execute(sql.raw('ALTER TABLE public.scheduled_messages ADD COLUMN IF NOT EXISTS claim_token text'));
      await db.execute(sql.raw('ALTER TABLE public.scheduled_messages ADD COLUMN IF NOT EXISTS lease_until timestamptz'));
      await db.execute(sql.raw('ALTER TABLE public.scheduled_messages ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0'));
      await db.execute(sql.raw('ALTER TABLE public.scheduled_messages DROP CONSTRAINT IF EXISTS scheduled_messages_status_check'));
      await db.execute(sql.raw('ALTER TABLE public.scheduled_messages DROP CONSTRAINT IF EXISTS scheduled_messages_status_v2_check'));
      await db.execute(sql.raw("ALTER TABLE public.scheduled_messages ADD CONSTRAINT scheduled_messages_status_v2_check CHECK (status IN ('pending', 'processing', 'sent', 'failed'))"));
      await db.execute(sql.raw('CREATE INDEX IF NOT EXISTS scheduled_messages_processing_lease_idx ON public.scheduled_messages (status, lease_until)'));
    },
  },
  {
    version: '0012_scheduled_terminal_cleanup',
    description: 'Index terminal scheduled messages for bounded retention cleanup',
    checkExists: async () => indexExists('scheduled_messages_terminal_cleanup_idx'),
    up: async () => {
      await db.execute(sql.raw("CREATE INDEX IF NOT EXISTS scheduled_messages_terminal_cleanup_idx ON public.scheduled_messages (updated_at, id) WHERE status IN ('sent', 'failed')"));
    },
  },

  {
    version: '0013_organizations',
    description: 'Persist organizations, memberships, workspace links, and tenant audit events',
    checkExists: async () =>
      (await tableExists('organizations')) &&
      (await tableExists('organization_members')) &&
      (await tableExists('organization_workspaces')) &&
      (await tableExists('organization_audit')) &&
      (await indexExists('organizations_slug_uidx')) &&
      (await indexExists('organization_workspaces_workspace_uidx')) &&
      (await primaryKeyExists('organization_members')) &&
      (await primaryKeyExists('organization_workspaces')) &&
      (await constraintExists('organizations_storage_quota_mb_check', 'organizations')) &&
      (await constraintExists('organizations_retention_days_check', 'organizations')) &&
      (await constraintExists('organization_members_role_check', 'organization_members')) &&
      (await constraintExists('organizations_owner_id_fkey', 'organizations')) &&
      (await constraintExists('organization_members_organization_id_fkey', 'organization_members')) &&
      (await constraintExists('organization_members_user_id_fkey', 'organization_members')) &&
      (await constraintExists('organization_workspaces_organization_id_fkey', 'organization_workspaces')) &&
      (await constraintExists('organization_workspaces_workspace_id_fkey', 'organization_workspaces')) &&
      (await constraintExists('organization_workspaces_linked_by_fkey', 'organization_workspaces')) &&
      (await constraintExists('organization_audit_organization_id_fkey', 'organization_audit')) &&
      (await constraintExists('organization_audit_user_id_fkey', 'organization_audit')),
    up: async () => {
      await db.execute(sql.raw("CREATE TABLE IF NOT EXISTS public.organizations (id serial PRIMARY KEY, slug text NOT NULL, name text NOT NULL, description text, owner_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE, storage_quota_mb integer NOT NULL DEFAULT 1024 CHECK (storage_quota_mb BETWEEN 10 AND 102400), retention_days integer NOT NULL DEFAULT 365 CHECK (retention_days BETWEEN 0 AND 3650), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())"));
      await db.execute(sql.raw("CREATE TABLE IF NOT EXISTS public.organization_members (organization_id integer NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE, user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE, role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')), joined_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (organization_id, user_id))"));
      await db.execute(sql.raw("CREATE TABLE IF NOT EXISTS public.organization_workspaces (organization_id integer NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE, workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE, linked_by integer NOT NULL REFERENCES public.users(id), linked_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (organization_id, workspace_id))"));
      await db.execute(sql.raw("CREATE TABLE IF NOT EXISTS public.organization_audit (id serial PRIMARY KEY, organization_id integer NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE, user_id integer REFERENCES public.users(id) ON DELETE SET NULL, username text, action text NOT NULL, details text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now())"));
      await db.execute(sql.raw("CREATE UNIQUE INDEX IF NOT EXISTS organizations_slug_uidx ON public.organizations (slug)"));
      await db.execute(sql.raw("CREATE INDEX IF NOT EXISTS organizations_owner_idx ON public.organizations (owner_id)"));
      await db.execute(sql.raw("CREATE INDEX IF NOT EXISTS organization_members_user_idx ON public.organization_members (user_id)"));
      await db.execute(sql.raw("CREATE UNIQUE INDEX IF NOT EXISTS organization_workspaces_workspace_uidx ON public.organization_workspaces (workspace_id)"));
      await db.execute(sql.raw("CREATE INDEX IF NOT EXISTS organization_workspaces_org_idx ON public.organization_workspaces (organization_id)"));
      await db.execute(sql.raw("CREATE INDEX IF NOT EXISTS organization_audit_org_id_id_idx ON public.organization_audit (organization_id, id)"));
      await db.execute(sql.raw("CREATE INDEX IF NOT EXISTS organization_audit_user_idx ON public.organization_audit (user_id)"));
    },
  },

  {
    version: '0014_file_quota_user_idx',
    description: 'Index file uploader lookups used by transactional storage quota checks',
    checkExists: () => indexExists('files_uploader_idx'),
    up: async () => {
      await db.execute(sql.raw('CREATE INDEX IF NOT EXISTS files_uploader_idx ON public.files (uploader_id)'));
    },
  },
  {
    version: '0015_file_storage_gc',
    description: 'Durable delayed cleanup queue for superseded encrypted storage objects',
    checkExists: async () =>
      (await tableExists('file_storage_gc')) && (await indexExists('file_storage_gc_due_idx')),
    up: async () => {
      await db.execute(sql.raw(`
        CREATE TABLE IF NOT EXISTS public.file_storage_gc (
          storage_key text PRIMARY KEY,
          not_before timestamptz NOT NULL,
          attempts integer NOT NULL DEFAULT 0,
          next_attempt_at timestamptz NOT NULL DEFAULT now(),
          last_error text,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `));
      await db.execute(sql.raw('CREATE INDEX IF NOT EXISTS file_storage_gc_due_idx ON public.file_storage_gc (next_attempt_at, not_before, created_at)'));
    },
  },

  {
    version: '0016_wiki_pages_revisions',
    description: 'Persist workspace Wiki pages and revision history in PostgreSQL',
    checkExists: async () =>
      (await tableExists('wiki_pages')) &&
      (await tableExists('wiki_revisions')) &&
      (await indexExists('wiki_pages_workspace_parent_idx')) &&
      (await indexExists('wiki_pages_workspace_title_idx')) &&
      (await indexExists('wiki_revisions_page_version_uidx')) &&
      (await indexExists('wiki_revisions_page_created_idx')) &&
      (await constraintExists('wiki_pages_workspace_id_fkey', 'wiki_pages')) &&
      (await constraintExists('wiki_pages_parent_id_fkey', 'wiki_pages')) &&
      (await constraintExists('wiki_pages_created_by_fkey', 'wiki_pages')) &&
      (await constraintExists('wiki_pages_updated_by_fkey', 'wiki_pages')) &&
      (await constraintExists('wiki_revisions_page_id_fkey', 'wiki_revisions')) &&
      (await constraintExists('wiki_revisions_editor_id_fkey', 'wiki_revisions')) &&
      (await constraintExists('wiki_revisions_page_version_uidx', 'wiki_revisions')) &&
      (await constraintExists('wiki_pages_title_length_check', 'wiki_pages')) &&
      (await constraintExists('wiki_pages_content_length_check', 'wiki_pages')) &&
      (await constraintExists('wiki_pages_linked_chat_ids_json_check', 'wiki_pages')) &&
      (await constraintExists('wiki_pages_linked_task_ids_json_check', 'wiki_pages')) &&
      (await constraintExists('wiki_pages_version_check', 'wiki_pages')) &&
      (await constraintExists('wiki_revisions_version_check', 'wiki_revisions')) &&
      (await constraintExists('wiki_revisions_title_length_check', 'wiki_revisions')) &&
      (await constraintExists('wiki_revisions_content_length_check', 'wiki_revisions')),
    up: async () => {
      await db.execute(sql.raw(`
        CREATE TABLE IF NOT EXISTS public.wiki_pages (
          id serial PRIMARY KEY,
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          parent_id integer REFERENCES public.wiki_pages(id) ON DELETE SET NULL,
          title text NOT NULL CONSTRAINT wiki_pages_title_length_check CHECK (char_length(title) BETWEEN 1 AND 120),
          content text NOT NULL DEFAULT '' CONSTRAINT wiki_pages_content_length_check CHECK (char_length(content) <= 50000),
          linked_chat_ids_json text NOT NULL DEFAULT '[]' CONSTRAINT wiki_pages_linked_chat_ids_json_check CHECK (jsonb_typeof(linked_chat_ids_json::jsonb) = 'array'),
          linked_task_ids_json text NOT NULL DEFAULT '[]' CONSTRAINT wiki_pages_linked_task_ids_json_check CHECK (jsonb_typeof(linked_task_ids_json::jsonb) = 'array'),
          version integer NOT NULL DEFAULT 1 CONSTRAINT wiki_pages_version_check CHECK (version > 0),
          created_by integer NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
          updated_by integer NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `));
      await db.execute(sql.raw(`
        CREATE TABLE IF NOT EXISTS public.wiki_revisions (
          id serial PRIMARY KEY,
          page_id integer NOT NULL REFERENCES public.wiki_pages(id) ON DELETE CASCADE,
          version integer NOT NULL CONSTRAINT wiki_revisions_version_check CHECK (version > 0),
          title text NOT NULL CONSTRAINT wiki_revisions_title_length_check CHECK (char_length(title) BETWEEN 1 AND 120),
          content text NOT NULL CONSTRAINT wiki_revisions_content_length_check CHECK (char_length(content) <= 50000),
          editor_id integer NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
          created_at timestamptz NOT NULL DEFAULT now(),
          CONSTRAINT wiki_revisions_page_version_uidx UNIQUE (page_id, version)
        )
      `));
      await db.execute(sql.raw('CREATE INDEX IF NOT EXISTS wiki_pages_workspace_parent_idx ON public.wiki_pages (workspace_id, parent_id, id)'));
      await db.execute(sql.raw('CREATE INDEX IF NOT EXISTS wiki_pages_workspace_title_idx ON public.wiki_pages (workspace_id, title, id)'));
      await db.execute(sql.raw('CREATE INDEX IF NOT EXISTS wiki_revisions_page_created_idx ON public.wiki_revisions (page_id, created_at, id)'));
    },
  },


  {
    version: '0017_messages_file_id_idx',
    description: 'Index message attachment references used by file ACL and cleanup checks',
    checkExists: () => indexExists('messages_file_id_idx'),
    up: async () => {
      await db.execute(sql.raw('CREATE INDEX IF NOT EXISTS messages_file_id_idx ON public.messages (file_id)'));
    },
  },
];

let migrationsApplied = false;

export async function runPendingMigrations(): Promise<string[]> {
  if (!isDatabaseConfigured() || migrationsApplied) return [];
  const applied: string[] = [];
  try {
    const existing = await db.select({ version: schemaMigrations.version }).from(schemaMigrations);
    const done = new Set(existing.map((r) => r.version));
    for (const m of MIGRATIONS) {
      if (!done.has(m.version)) {
        let present = await m.checkExists().catch(() => false);
        if (!present) {
          try {
            await m.up();
            present = true;
          } catch (ddlErr) {
            const pgCode =
              (ddlErr as { cause?: { code?: string }; code?: string })?.cause?.code ||
              (ddlErr as { code?: string })?.code;
            if (pgCode !== '42501') throw ddlErr;
            present = await m.checkExists().catch(() => false);
            if (!present) {
              console.warn(
                `[krug][db] Skipping migration ${m.version} due to insufficient DDL privileges (42501); apply schema update via Cloud SQL schema migration.`
              );
              continue;
            }
          }
        }
        if (present) {
          await db
            .insert(schemaMigrations)
            .values({ version: m.version, description: m.description })
            .onConflictDoNothing();
          applied.push(m.version);
        }
      }
    }
    migrationsApplied = true;
    return applied;
  } catch (error) {
    console.error('Migration execution error:', error);
    throw new Error('Database migration failed.', { cause: error });
  }
}
