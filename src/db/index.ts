import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export function isDatabaseConfigured(): boolean {
  return Boolean(
    process.env['SQL_HOST'] &&
      process.env['SQL_USER'] &&
      process.env['SQL_PASSWORD'] &&
      process.env['SQL_DB_NAME']
  );
}

export const createPool = (): Pool => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: Number(process.env['KRUG_PG_POOL_MAX'] || 10),
      idleTimeoutMillis: Number(process.env['KRUG_PG_IDLE_TIMEOUT_MS'] || 30000),
      connectionTimeoutMillis: Number(process.env['KRUG_PG_CONNECT_TIMEOUT_MS'] || 15000),
      statement_timeout: Number(process.env['KRUG_PG_STATEMENT_TIMEOUT_MS'] || 10000),
    });

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

export const pool = createPool();
export const db = drizzle(pool, { schema });
export type KrugDatabase = typeof db;
