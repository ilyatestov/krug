import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncAuditLog } from './db/repository.ts';
import { db, nowIso, type AuditLogRecord } from './store.ts';

function resolveDir(raw: string | undefined, fallback: string): string {
  const v = String(raw || '').trim();
  return path.resolve(v && (path.isAbsolute(v) || v.includes('/') || v.includes('\\')) ? v : fallback);
}

const LOG_DIR = resolveDir(process.env.KRUG_LOG_DIR, path.join(os.tmpdir(), 'krug-logs'));
const MAIN_LOG_FILE = path.join(LOG_DIR, 'krug.log');
const MAX_LOG_BYTES = 1024 * 1024; // 1 MB rotation
const MAX_ROTATED = 3;

let logDirReady = false;

function writeRotatingLog(line: string): void {
  try {
    if (!logDirReady) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      logDirReady = true;
    }
    if (fs.existsSync(MAIN_LOG_FILE) && fs.statSync(MAIN_LOG_FILE).size >= MAX_LOG_BYTES) {
      for (let i = MAX_ROTATED; i >= 1; i--) {
        const src = i === 1 ? MAIN_LOG_FILE : `${MAIN_LOG_FILE}.${i - 1}`;
        const dst = `${MAIN_LOG_FILE}.${i}`;
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      }
    }
    fs.appendFileSync(MAIN_LOG_FILE, `${line}\n`, 'utf-8');
  } catch {
    logDirReady = false;
  }
}

export function readRecentLogLines(limit = 100): string[] {
  try {
    if (!fs.existsSync(MAIN_LOG_FILE)) return [];
    const lines = fs.readFileSync(MAIN_LOG_FILE, 'utf-8').trim().split('\n');
    return lines.slice(-Math.min(500, Math.max(1, limit))).reverse();
  } catch {
    return [];
  }
}

export function normalizeRoutePath(pathStr: string, statusCode = 200): string {
  const clean = String(pathStr || '/').split('?')[0] || '/';
  if (statusCode === 404) {
    return '/__404__';
  }
  return clean.replace(/\/\d+(?=\/|$)/g, '/:id');
}

export class MetricsCollector {
  private counters = new Map<string, number>();
  private responseTimes = new Map<string, number[]>();
  private startedAt = Date.now();
  private readonly windowSize = 1000;
  private readonly maxRouteKeys = 200;

  recordRequest(method: string, pathStr: string, statusCode: number, durationMs: number): void {
    const normalized = normalizeRoutePath(pathStr, statusCode);
    const key =
      this.responseTimes.has(`${method} ${normalized}`) || this.responseTimes.size < this.maxRouteKeys
        ? `${method} ${normalized}`
        : `${method} /__other__`;
    this.counters.set('requests_total', (this.counters.get('requests_total') || 0) + 1);
    const statusKey = `status_${statusCode}`;
    this.counters.set(statusKey, (this.counters.get(statusKey) || 0) + 1);
    if (statusCode >= 500) {
      this.counters.set('errors_5xx', (this.counters.get('errors_5xx') || 0) + 1);
    } else if (statusCode >= 400) {
      this.counters.set('errors_4xx', (this.counters.get('errors_4xx') || 0) + 1);
    }
    const list = this.responseTimes.get(key) || [];
    list.push(durationMs);
    if (list.length > this.windowSize) {
      list.shift();
    }
    this.responseTimes.set(key, list);
  }

  snapshot() {
    const countersObj: Record<string, number> = {};
    for (const [k, v] of this.counters.entries()) {
      countersObj[k] = v;
    }
    const latency: Record<string, { count: number; avg_ms: number; p50_ms: number; p95_ms: number; max_ms: number }> = {};
    for (const [key, values] of this.responseTimes.entries()) {
      if (values.length === 0) continue;
      const sorted = [...values].sort((a, b) => a - b);
      const n = sorted.length;
      const sum = sorted.reduce((acc, v) => acc + v, 0);
      latency[key] = {
        count: n,
        avg_ms: Math.round((sum / n) * 100) / 100,
        p50_ms: Math.round(sorted[Math.floor(n / 2)] * 100) / 100,
        p95_ms: Math.round(sorted[Math.min(n - 1, Math.floor(n * 0.95))] * 100) / 100,
        max_ms: Math.round(sorted[n - 1] * 100) / 100,
      };
    }
    const mem = process.memoryUsage();
    return {
      uptime_seconds: Math.round(((Date.now() - this.startedAt) / 1000) * 10) / 10,
      counters: countersObj,
      latency,
      memory_mb: {
        rss: Math.round((mem.rss / 1024 / 1024) * 100) / 100,
        heap_used: Math.round((mem.heapUsed / 1024 / 1024) * 100) / 100,
        heap_total: Math.round((mem.heapTotal / 1024 / 1024) * 100) / 100,
      },
    };
  }

  toPrometheus(
    wsConnections: number,
    cacheStatsSnapshot: { hits: number; misses: number; size?: number; memory_entries?: number },
    sseConnections = 0
  ): string {
    const snap = this.snapshot();
    const mem = process.memoryUsage();
    const entriesCount = cacheStatsSnapshot.size ?? cacheStatsSnapshot.memory_entries ?? 0;
    const lines = [
      '# HELP krug_uptime_seconds Server uptime in seconds',
      '# TYPE krug_uptime_seconds gauge',
      `krug_uptime_seconds ${snap.uptime_seconds}`,
      '# HELP krug_http_requests_total Total HTTP requests processed',
      '# TYPE krug_http_requests_total counter',
      `krug_http_requests_total ${snap.counters.requests_total || 0}`,
      '# HELP krug_http_errors_4xx_total Total 4xx responses',
      '# TYPE krug_http_errors_4xx_total counter',
      `krug_http_errors_4xx_total ${snap.counters.errors_4xx || 0}`,
      '# HELP krug_http_errors_5xx_total Total 5xx responses',
      '# TYPE krug_http_errors_5xx_total counter',
      `krug_http_errors_5xx_total ${snap.counters.errors_5xx || 0}`,
      '# HELP krug_ws_connections Active WebSocket connections',
      '# TYPE krug_ws_connections gauge',
      `krug_ws_connections ${wsConnections}`,
      '# HELP krug_sse_connections Active SSE fallback connections',
      '# TYPE krug_sse_connections gauge',
      `krug_sse_connections ${sseConnections}`,
      '# HELP krug_process_resident_memory_bytes Process RSS in bytes',
      '# TYPE krug_process_resident_memory_bytes gauge',
      `krug_process_resident_memory_bytes ${mem.rss}`,
      '# HELP krug_process_heap_used_bytes Process V8 heap used in bytes',
      '# TYPE krug_process_heap_used_bytes gauge',
      `krug_process_heap_used_bytes ${mem.heapUsed}`,
      '# HELP krug_cache_hits_total In-memory cache hits',
      '# TYPE krug_cache_hits_total counter',
      `krug_cache_hits_total ${cacheStatsSnapshot.hits}`,
      '# HELP krug_cache_misses_total In-memory cache misses',
      '# TYPE krug_cache_misses_total counter',
      `krug_cache_misses_total ${cacheStatsSnapshot.misses}`,
      '# HELP krug_cache_entries Number of cached entries',
      '# TYPE krug_cache_entries gauge',
      `krug_cache_entries ${entriesCount}`,
    ];
    return `${lines.join('\n')}\n`;
  }
}

export const metricsCollector = new MetricsCollector();

export function logAction(
  userId: number | null,
  action: string,
  details = '',
  ipAddress = ''
): AuditLogRecord {
  const entry: AuditLogRecord = {
    id: ++db.seq.audit,
    user_id: userId,
    action,
    details,
    ip_address: ipAddress,
    created_at: nowIso(),
  };
  db.auditLog.push(entry);
  syncAuditLog(entry);
  if (db.auditLog.length > 5000) {
    db.auditLog.shift();
  }
  writeRotatingLog(`${entry.created_at} | INFO | user=${userId ?? '-'} | action=${action} | ${details} | ip=${ipAddress}`);
  return entry;
}

type AlertDispatcher = (event: string, payload: unknown) => void;
let alertDispatcher: AlertDispatcher | null = null;

export function registerAlertDispatcher(fn: AlertDispatcher): void {
  alertDispatcher = fn;
}

export function logSecurityEvent(
  event: string,
  details = '',
  userId: number | null = null,
  ipAddress = ''
): AuditLogRecord {
  writeRotatingLog(`${nowIso()} | SECURITY | user=${userId ?? '-'} | event=${event} | ${details} | ip=${ipAddress}`);
  const entry = logAction(userId, `security:${event}`, details, ipAddress);
  if (alertDispatcher) {
    try {
      alertDispatcher('security_alert', {
        event,
        details,
        user_id: userId,
        ip_address: ipAddress,
        timestamp: entry.created_at,
      });
    } catch {
      // Alert dispatch failures must not break request flow
    }
  }
  return entry;
}

export function recentAudit(limit = 100, userId?: number): AuditLogRecord[] {
  const list = userId !== undefined
    ? db.auditLog.filter((e) => e.user_id === userId)
    : db.auditLog;
  return [...list].sort((a, b) => b.id - a.id).slice(0, limit);
}
