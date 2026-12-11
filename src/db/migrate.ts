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
