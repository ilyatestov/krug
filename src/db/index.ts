import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { startSpan } from '../telemetry.ts';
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

function extractSqlOp(queryArg: unknown): string {
  const raw =
    typeof queryArg === 'string'
      ? queryArg
      : queryArg && typeof queryArg === 'object' && 'text' in queryArg && typeof (queryArg as { text?: unknown }).text === 'string'
        ? (queryArg as { text: string }).text
        : '';
  const verb = raw.trim().split(/\s+/)[0]?.toUpperCase() || 'QUERY';
  return /^[A-Z_]{1,20}$/.test(verb) ? verb : 'QUERY';
}

function instrumentPoolQuery(target: Pool): void {
  const marker = target as unknown as { __krugOtelWrapped?: boolean };
  if (marker.__krugOtelWrapped) return;
  marker.__krugOtelWrapped = true;
  const origQuery = target.query.bind(target) as (...args: unknown[]) => unknown;
  (target as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
    const op = extractSqlOp(args[0]);
    const hasCallback = typeof args[args.length - 1] === 'function';
    const span = startSpan(`db.query:${op}`, 'CLIENT', {
      'db.system': 'postgresql',
      'db.operation': op,
    });
    if (hasCallback) {
      const cb = args[args.length - 1] as (err: unknown, res: unknown) => void;
      args[args.length - 1] = (err: unknown, res: unknown) => {
        if (err) {
          span.setError(err);
          span.end('ERROR');
        } else {
          span.end('OK');
        }
        cb(err, res);
      };
      return origQuery(...args);
    }
    try {
      const result = origQuery(...args);
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        return (result as Promise<unknown>).then(
          (val) => {
            span.end('OK');
            return val;
          },
          (err) => {
            span.setError(err);
            span.end('ERROR');
            throw err;
          }
        );
      }
      span.end('OK');
      return result;
    } catch (err) {
      span.setError(err);
      span.end('ERROR');
      throw err;
    }
  };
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
    instrumentPoolQuery(global._postgresPool);
  }
  return global._postgresPool;
};

export const pool = createPool();
export const db = drizzle(pool, { schema });
export type KrugDatabase = typeof db;
