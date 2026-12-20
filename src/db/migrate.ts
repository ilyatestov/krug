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

async function constraintExists(constraintName: string, tableName = 'chat_tasks'): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM pg_constraint WHERE conname = ${constraintName} AND conrelid = to_regclass('public.' || ${tableName}) LIMIT 1`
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
      (await constraintExists('chat_tasks_chat_id_fkey')) &&
      (await constraintExists('chat_tasks_created_by_fkey')) &&
      (await constraintExists('chat_tasks_assignee_id_fkey')) &&
      (await constraintExists('chat_tasks_completed_by_fkey')),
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
      (await constraintExists('workspace_members_pkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_pkey', 'workspace_chats')) &&
      (await constraintExists('workspace_members_role_check', 'workspace_members')) &&
      (await constraintExists('workspaces_owner_id_fkey', 'workspaces')) &&
      (await constraintExists('workspace_members_workspace_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_members_user_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_workspace_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_chat_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_added_by_fkey', 'workspace_chats')),
    up: async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspaces (
          id serial PRIMARY KEY,
          name text NOT NULL,
          description text,
          color text NOT NULL,
          owner_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          invite_code text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_members (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
          joined_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, user_id)
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_chats (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE,
          added_by integer NOT NULL REFERENCES public.users(id),
          added_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, chat_id)
        )
      `);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS workspaces_invite_code_uidx ON public.workspaces (invite_code)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspaces_owner_idx ON public.workspaces (owner_id)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON public.workspace_members (user_id)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspace_chats_chat_idx ON public.workspace_chats (chat_id)`);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspaces_owner_id_fkey' AND conrelid = 'public.workspaces'::regclass) THEN ALTER TABLE public.workspaces ADD CONSTRAINT workspaces_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE; END IF; END $krugimport { sql } from 'drizzle-orm';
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

async function constraintExists(constraintName: string, tableName = 'chat_tasks'): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM pg_constraint WHERE conname = ${constraintName} AND conrelid = to_regclass('public.' || ${tableName}) LIMIT 1`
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
      (await constraintExists('chat_tasks_chat_id_fkey')) &&
      (await constraintExists('chat_tasks_created_by_fkey')) &&
      (await constraintExists('chat_tasks_assignee_id_fkey')) &&
      (await constraintExists('chat_tasks_completed_by_fkey')),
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
      (await constraintExists('workspace_members_pkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_pkey', 'workspace_chats')) &&
      (await constraintExists('workspace_members_role_check', 'workspace_members')) &&
      (await constraintExists('workspaces_owner_id_fkey', 'workspaces')) &&
      (await constraintExists('workspace_members_workspace_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_members_user_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_workspace_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_chat_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_added_by_fkey', 'workspace_chats')),
    up: async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspaces (
          id serial PRIMARY KEY,
          name text NOT NULL,
          description text,
          color text NOT NULL,
          owner_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          invite_code text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_members (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
          joined_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, user_id)
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_chats (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE,
          added_by integer NOT NULL REFERENCES public.users(id),
          added_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, chat_id)
        )
      `);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS workspaces_invite_code_uidx ON public.workspaces (invite_code)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspaces_owner_idx ON public.workspaces (owner_id)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON public.workspace_members (user_id)`);
);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_members_pkey' AND conrelid = 'public.workspace_members'::regclass) THEN ALTER TABLE public.workspace_members ADD CONSTRAINT workspace_members_pkey PRIMARY KEY (workspace_id, user_id); END IF; END $krugimport { sql } from 'drizzle-orm';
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

async function constraintExists(constraintName: string, tableName = 'chat_tasks'): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM pg_constraint WHERE conname = ${constraintName} AND conrelid = to_regclass('public.' || ${tableName}) LIMIT 1`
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
      (await constraintExists('chat_tasks_chat_id_fkey')) &&
      (await constraintExists('chat_tasks_created_by_fkey')) &&
      (await constraintExists('chat_tasks_assignee_id_fkey')) &&
      (await constraintExists('chat_tasks_completed_by_fkey')),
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
      (await constraintExists('workspace_members_pkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_pkey', 'workspace_chats')) &&
      (await constraintExists('workspace_members_role_check', 'workspace_members')) &&
      (await constraintExists('workspaces_owner_id_fkey', 'workspaces')) &&
      (await constraintExists('workspace_members_workspace_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_members_user_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_workspace_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_chat_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_added_by_fkey', 'workspace_chats')),
    up: async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspaces (
          id serial PRIMARY KEY,
          name text NOT NULL,
          description text,
          color text NOT NULL,
          owner_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          invite_code text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_members (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
          joined_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, user_id)
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_chats (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE,
          added_by integer NOT NULL REFERENCES public.users(id),
          added_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, chat_id)
        )
      `);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS workspaces_invite_code_uidx ON public.workspaces (invite_code)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspaces_owner_idx ON public.workspaces (owner_id)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON public.workspace_members (user_id)`);
);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_members_workspace_id_fkey' AND conrelid = 'public.workspace_members'::regclass) THEN ALTER TABLE public.workspace_members ADD CONSTRAINT workspace_members_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE; END IF; END $krugimport { sql } from 'drizzle-orm';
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

async function constraintExists(constraintName: string, tableName = 'chat_tasks'): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM pg_constraint WHERE conname = ${constraintName} AND conrelid = to_regclass('public.' || ${tableName}) LIMIT 1`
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
      (await constraintExists('chat_tasks_chat_id_fkey')) &&
      (await constraintExists('chat_tasks_created_by_fkey')) &&
      (await constraintExists('chat_tasks_assignee_id_fkey')) &&
      (await constraintExists('chat_tasks_completed_by_fkey')),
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
      (await constraintExists('workspace_members_pkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_pkey', 'workspace_chats')) &&
      (await constraintExists('workspace_members_role_check', 'workspace_members')) &&
      (await constraintExists('workspaces_owner_id_fkey', 'workspaces')) &&
      (await constraintExists('workspace_members_workspace_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_members_user_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_workspace_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_chat_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_added_by_fkey', 'workspace_chats')),
    up: async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspaces (
          id serial PRIMARY KEY,
          name text NOT NULL,
          description text,
          color text NOT NULL,
          owner_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          invite_code text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_members (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
          joined_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, user_id)
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_chats (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE,
          added_by integer NOT NULL REFERENCES public.users(id),
          added_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, chat_id)
        )
      `);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS workspaces_invite_code_uidx ON public.workspaces (invite_code)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspaces_owner_idx ON public.workspaces (owner_id)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON public.workspace_members (user_id)`);
);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_members_user_id_fkey' AND conrelid = 'public.workspace_members'::regclass) THEN ALTER TABLE public.workspace_members ADD CONSTRAINT workspace_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE; END IF; END $krugimport { sql } from 'drizzle-orm';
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

async function constraintExists(constraintName: string, tableName = 'chat_tasks'): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM pg_constraint WHERE conname = ${constraintName} AND conrelid = to_regclass('public.' || ${tableName}) LIMIT 1`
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
      (await constraintExists('chat_tasks_chat_id_fkey')) &&
      (await constraintExists('chat_tasks_created_by_fkey')) &&
      (await constraintExists('chat_tasks_assignee_id_fkey')) &&
      (await constraintExists('chat_tasks_completed_by_fkey')),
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
      (await constraintExists('workspace_members_pkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_pkey', 'workspace_chats')) &&
      (await constraintExists('workspace_members_role_check', 'workspace_members')) &&
      (await constraintExists('workspaces_owner_id_fkey', 'workspaces')) &&
      (await constraintExists('workspace_members_workspace_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_members_user_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_workspace_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_chat_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_added_by_fkey', 'workspace_chats')),
    up: async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspaces (
          id serial PRIMARY KEY,
          name text NOT NULL,
          description text,
          color text NOT NULL,
          owner_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          invite_code text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_members (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
          joined_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, user_id)
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_chats (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE,
          added_by integer NOT NULL REFERENCES public.users(id),
          added_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, chat_id)
        )
      `);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS workspaces_invite_code_uidx ON public.workspaces (invite_code)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspaces_owner_idx ON public.workspaces (owner_id)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON public.workspace_members (user_id)`);
);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_members_role_check' AND conrelid = 'public.workspace_members'::regclass) THEN ALTER TABLE public.workspace_members ADD CONSTRAINT workspace_members_role_check CHECK (role IN ('owner', 'admin', 'member')); END IF; END $krugimport { sql } from 'drizzle-orm';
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

async function constraintExists(constraintName: string, tableName = 'chat_tasks'): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM pg_constraint WHERE conname = ${constraintName} AND conrelid = to_regclass('public.' || ${tableName}) LIMIT 1`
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
      (await constraintExists('chat_tasks_chat_id_fkey')) &&
      (await constraintExists('chat_tasks_created_by_fkey')) &&
      (await constraintExists('chat_tasks_assignee_id_fkey')) &&
      (await constraintExists('chat_tasks_completed_by_fkey')),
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
      (await constraintExists('workspace_members_pkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_pkey', 'workspace_chats')) &&
      (await constraintExists('workspace_members_role_check', 'workspace_members')) &&
      (await constraintExists('workspaces_owner_id_fkey', 'workspaces')) &&
      (await constraintExists('workspace_members_workspace_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_members_user_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_workspace_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_chat_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_added_by_fkey', 'workspace_chats')),
    up: async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspaces (
          id serial PRIMARY KEY,
          name text NOT NULL,
          description text,
          color text NOT NULL,
          owner_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          invite_code text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_members (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
          joined_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, user_id)
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_chats (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE,
          added_by integer NOT NULL REFERENCES public.users(id),
          added_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, chat_id)
        )
      `);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS workspaces_invite_code_uidx ON public.workspaces (invite_code)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspaces_owner_idx ON public.workspaces (owner_id)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON public.workspace_members (user_id)`);
);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_chats_pkey' AND conrelid = 'public.workspace_chats'::regclass) THEN ALTER TABLE public.workspace_chats ADD CONSTRAINT workspace_chats_pkey PRIMARY KEY (workspace_id, chat_id); END IF; END $krugimport { sql } from 'drizzle-orm';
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

async function constraintExists(constraintName: string, tableName = 'chat_tasks'): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM pg_constraint WHERE conname = ${constraintName} AND conrelid = to_regclass('public.' || ${tableName}) LIMIT 1`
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
      (await constraintExists('chat_tasks_chat_id_fkey')) &&
      (await constraintExists('chat_tasks_created_by_fkey')) &&
      (await constraintExists('chat_tasks_assignee_id_fkey')) &&
      (await constraintExists('chat_tasks_completed_by_fkey')),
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
      (await constraintExists('workspace_members_pkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_pkey', 'workspace_chats')) &&
      (await constraintExists('workspace_members_role_check', 'workspace_members')) &&
      (await constraintExists('workspaces_owner_id_fkey', 'workspaces')) &&
      (await constraintExists('workspace_members_workspace_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_members_user_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_workspace_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_chat_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_added_by_fkey', 'workspace_chats')),
    up: async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspaces (
          id serial PRIMARY KEY,
          name text NOT NULL,
          description text,
          color text NOT NULL,
          owner_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          invite_code text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_members (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
          joined_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, user_id)
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_chats (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE,
          added_by integer NOT NULL REFERENCES public.users(id),
          added_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, chat_id)
        )
      `);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS workspaces_invite_code_uidx ON public.workspaces (invite_code)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspaces_owner_idx ON public.workspaces (owner_id)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON public.workspace_members (user_id)`);
);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_chats_workspace_id_fkey' AND conrelid = 'public.workspace_chats'::regclass) THEN ALTER TABLE public.workspace_chats ADD CONSTRAINT workspace_chats_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE; END IF; END $krugimport { sql } from 'drizzle-orm';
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

async function constraintExists(constraintName: string, tableName = 'chat_tasks'): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM pg_constraint WHERE conname = ${constraintName} AND conrelid = to_regclass('public.' || ${tableName}) LIMIT 1`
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
      (await constraintExists('chat_tasks_chat_id_fkey')) &&
      (await constraintExists('chat_tasks_created_by_fkey')) &&
      (await constraintExists('chat_tasks_assignee_id_fkey')) &&
      (await constraintExists('chat_tasks_completed_by_fkey')),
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
      (await constraintExists('workspace_members_pkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_pkey', 'workspace_chats')) &&
      (await constraintExists('workspace_members_role_check', 'workspace_members')) &&
      (await constraintExists('workspaces_owner_id_fkey', 'workspaces')) &&
      (await constraintExists('workspace_members_workspace_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_members_user_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_workspace_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_chat_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_added_by_fkey', 'workspace_chats')),
    up: async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspaces (
          id serial PRIMARY KEY,
          name text NOT NULL,
          description text,
          color text NOT NULL,
          owner_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          invite_code text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_members (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
          joined_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, user_id)
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_chats (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE,
          added_by integer NOT NULL REFERENCES public.users(id),
          added_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, chat_id)
        )
      `);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS workspaces_invite_code_uidx ON public.workspaces (invite_code)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspaces_owner_idx ON public.workspaces (owner_id)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON public.workspace_members (user_id)`);
);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_chats_chat_id_fkey' AND conrelid = 'public.workspace_chats'::regclass) THEN ALTER TABLE public.workspace_chats ADD CONSTRAINT workspace_chats_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.chats(id) ON DELETE CASCADE; END IF; END $krugimport { sql } from 'drizzle-orm';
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

async function constraintExists(constraintName: string, tableName = 'chat_tasks'): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM pg_constraint WHERE conname = ${constraintName} AND conrelid = to_regclass('public.' || ${tableName}) LIMIT 1`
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
      (await constraintExists('chat_tasks_chat_id_fkey')) &&
      (await constraintExists('chat_tasks_created_by_fkey')) &&
      (await constraintExists('chat_tasks_assignee_id_fkey')) &&
      (await constraintExists('chat_tasks_completed_by_fkey')),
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
      (await constraintExists('workspace_members_pkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_pkey', 'workspace_chats')) &&
      (await constraintExists('workspace_members_role_check', 'workspace_members')) &&
      (await constraintExists('workspaces_owner_id_fkey', 'workspaces')) &&
      (await constraintExists('workspace_members_workspace_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_members_user_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_workspace_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_chat_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_added_by_fkey', 'workspace_chats')),
    up: async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspaces (
          id serial PRIMARY KEY,
          name text NOT NULL,
          description text,
          color text NOT NULL,
          owner_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          invite_code text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_members (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
          joined_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, user_id)
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_chats (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE,
          added_by integer NOT NULL REFERENCES public.users(id),
          added_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, chat_id)
        )
      `);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS workspaces_invite_code_uidx ON public.workspaces (invite_code)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspaces_owner_idx ON public.workspaces (owner_id)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON public.workspace_members (user_id)`);
);
      await db.execute(sql`DO $krug$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_chats_added_by_fkey' AND conrelid = 'public.workspace_chats'::regclass) THEN ALTER TABLE public.workspace_chats ADD CONSTRAINT workspace_chats_added_by_fkey FOREIGN KEY (added_by) REFERENCES public.users(id); END IF; END $krugimport { sql } from 'drizzle-orm';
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

async function constraintExists(constraintName: string, tableName = 'chat_tasks'): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 FROM pg_constraint WHERE conname = ${constraintName} AND conrelid = to_regclass('public.' || ${tableName}) LIMIT 1`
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
      (await constraintExists('chat_tasks_chat_id_fkey')) &&
      (await constraintExists('chat_tasks_created_by_fkey')) &&
      (await constraintExists('chat_tasks_assignee_id_fkey')) &&
      (await constraintExists('chat_tasks_completed_by_fkey')),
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
      (await constraintExists('workspace_members_pkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_pkey', 'workspace_chats')) &&
      (await constraintExists('workspace_members_role_check', 'workspace_members')) &&
      (await constraintExists('workspaces_owner_id_fkey', 'workspaces')) &&
      (await constraintExists('workspace_members_workspace_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_members_user_id_fkey', 'workspace_members')) &&
      (await constraintExists('workspace_chats_workspace_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_chat_id_fkey', 'workspace_chats')) &&
      (await constraintExists('workspace_chats_added_by_fkey', 'workspace_chats')),
    up: async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspaces (
          id serial PRIMARY KEY,
          name text NOT NULL,
          description text,
          color text NOT NULL,
          owner_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          invite_code text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_members (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
          joined_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, user_id)
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS public.workspace_chats (
          workspace_id integer NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
          chat_id integer NOT NULL REFERENCES public.chats(id) ON DELETE CASCADE,
          added_by integer NOT NULL REFERENCES public.users(id),
          added_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (workspace_id, chat_id)
        )
      `);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS workspaces_invite_code_uidx ON public.workspaces (invite_code)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspaces_owner_idx ON public.workspaces (owner_id)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON public.workspace_members (user_id)`);
);

    },
  }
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
