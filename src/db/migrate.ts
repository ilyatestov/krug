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
        const alreadyPresent = await m.checkExists().catch(() => false);
        if (!alreadyPresent) {
          try {
            await m.up();
          } catch (ddlErr) {
            const pgCode = (ddlErr as { cause?: { code?: string }; code?: string })?.cause?.code || (ddlErr as { code?: string })?.code;
            if (pgCode !== '42501') throw ddlErr;
          }
        }
        await db
          .insert(schemaMigrations)
          .values({ version: m.version, description: m.description })
          .onConflictDoNothing();
        applied.push(m.version);
      }
    }
    migrationsApplied = true;
    return applied;
  } catch (error) {
    console.error('Migration execution error:', error);
    throw new Error('Database migration failed.', { cause: error });
  }
}
