import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncAuditLog } from './db/repository.ts';
import { addAuditLogEntry, db, getRecentAuditEntries, nowIso, type AuditLogRecord } from './store.ts';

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

export interface PrometheusExtraMetrics {
  smtp?: { depth: number; failed: number; sent: number };
  webhooks?: { in_flight: number; delivered_ok: number; delivered_failed: number };
  scheduled?: { depth: number; failed: number };
  realtime?: {
    replayGaps: number;
    droppedTypingWs: number;
    droppedTypingSse: number;
    slowClosedWs: number;
    slowClosedSse: number;
    pubsubPublishErrors: number;
  };
  telemetry?: {
    spans_exported: number;
    spans_dropped: number;
    export_errors: number;
    queue_depth: number;
  };
  storageGc?: {
    queue_available: boolean;
    queue_depth: number;
    due: number;
    retrying: number;
    with_errors: number;
    max_attempts: number;
    oldest_age_seconds: number;
    deleted_total: number;
    active_total: number;
    retried_total: number;
    scheduler_errors_total: number;
  };
}

function escapePromLabel(val: string): string {
  return String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');
}

function computeGlobalLatency(responseTimes: Map<string, number[]>): { avg: number; p50: number; p95: number; p99: number } {
  const all: number[] = [];
  for (const values of responseTimes.values()) {
    for (const v of values) all.push(v);
  }
  if (all.length === 0) return { avg: 0, p50: 0, p95: 0, p99: 0 };
  all.sort((a, b) => a - b);
  const n = all.length;
  const sum = all.reduce((acc, v) => acc + v, 0);
  return {
    avg: Math.round((sum / n) * 100) / 100,
    p50: Math.round(all[Math.floor(n / 2)] * 100) / 100,
    p95: Math.round(all[Math.min(n - 1, Math.floor(n * 0.95))] * 100) / 100,
    p99: Math.round(all[Math.min(n - 1, Math.floor(n * 0.99))] * 100) / 100,
  };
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
    sseConnections = 0,
    extra?: PrometheusExtraMetrics
  ): string {
    const snap = this.snapshot();
    const globalLatency = computeGlobalLatency(this.responseTimes);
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
      '# HELP krug_http_request_duration_ms_avg Rolling average HTTP request duration in ms',
      '# TYPE krug_http_request_duration_ms_avg gauge',
      `krug_http_request_duration_ms_avg ${globalLatency.avg}`,
      '# HELP krug_http_request_duration_ms_p50 Rolling p50 HTTP request duration in ms',
      '# TYPE krug_http_request_duration_ms_p50 gauge',
      `krug_http_request_duration_ms_p50 ${globalLatency.p50}`,
      '# HELP krug_http_request_duration_ms_p95 Rolling p95 HTTP request duration in ms',
      '# TYPE krug_http_request_duration_ms_p95 gauge',
      `krug_http_request_duration_ms_p95 ${globalLatency.p95}`,
      '# HELP krug_http_request_duration_ms_p99 Rolling p99 HTTP request duration in ms',
      '# TYPE krug_http_request_duration_ms_p99 gauge',
      `krug_http_request_duration_ms_p99 ${globalLatency.p99}`,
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

    const routeEntries = Object.entries(snap.latency).slice(0, 40);
    if (routeEntries.length > 0) {
      lines.push('# HELP krug_http_route_duration_p95_ms Rolling p95 latency per normalized route');
      lines.push('# TYPE krug_http_route_duration_p95_ms gauge');
      for (const [route, stats] of routeEntries) {
        lines.push(`krug_http_route_duration_p95_ms{route="${escapePromLabel(route)}"} ${stats.p95_ms}`);
      }
    }

    if (extra?.smtp) {
      lines.push('# HELP krug_smtp_queue_depth Pending and retrying SMTP email deliveries');
      lines.push('# TYPE krug_smtp_queue_depth gauge');
      lines.push(`krug_smtp_queue_depth ${extra.smtp.depth}`);
      lines.push('# HELP krug_smtp_deliveries_sent_total Total SMTP emails delivered');
      lines.push('# TYPE krug_smtp_deliveries_sent_total counter');
      lines.push(`krug_smtp_deliveries_sent_total ${extra.smtp.sent}`);
      lines.push('# HELP krug_smtp_deliveries_failed_total Total failed SMTP email deliveries');
      lines.push('# TYPE krug_smtp_deliveries_failed_total counter');
      lines.push(`krug_smtp_deliveries_failed_total ${extra.smtp.failed}`);
    }

    if (extra?.webhooks) {
      lines.push('# HELP krug_webhooks_in_flight In-flight outbound webhook deliveries');
      lines.push('# TYPE krug_webhooks_in_flight gauge');
      lines.push(`krug_webhooks_in_flight ${extra.webhooks.in_flight}`);
      lines.push('# HELP krug_webhooks_deliveries_ok_total Successful outbound webhook deliveries');
      lines.push('# TYPE krug_webhooks_deliveries_ok_total counter');
      lines.push(`krug_webhooks_deliveries_ok_total ${extra.webhooks.delivered_ok}`);
      lines.push('# HELP krug_webhooks_deliveries_failed_total Failed outbound webhook deliveries');
      lines.push('# TYPE krug_webhooks_deliveries_failed_total counter');
      lines.push(`krug_webhooks_deliveries_failed_total ${extra.webhooks.delivered_failed}`);
    }

    if (extra?.scheduled) {
      lines.push('# HELP krug_scheduled_queue_depth Pending and sending scheduled messages');
      lines.push('# TYPE krug_scheduled_queue_depth gauge');
      lines.push(`krug_scheduled_queue_depth ${extra.scheduled.depth}`);
      lines.push('# HELP krug_scheduled_failed_total Failed scheduled messages');
      lines.push('# TYPE krug_scheduled_failed_total gauge');
      lines.push(`krug_scheduled_failed_total ${extra.scheduled.failed}`);
    }

    if (extra?.realtime) {
      lines.push('# HELP krug_ws_replay_gaps_total Realtime replay gap occurrences');
      lines.push('# TYPE krug_ws_replay_gaps_total counter');
      lines.push(`krug_ws_replay_gaps_total ${extra.realtime.replayGaps}`);
      lines.push('# HELP krug_ws_slow_closed_total WebSocket connections closed due to backpressure');
      lines.push('# TYPE krug_ws_slow_closed_total counter');
      lines.push(`krug_ws_slow_closed_total ${extra.realtime.slowClosedWs}`);
      lines.push('# HELP krug_sse_slow_closed_total SSE connections closed due to backpressure');
      lines.push('# TYPE krug_sse_slow_closed_total counter');
      lines.push(`krug_sse_slow_closed_total ${extra.realtime.slowClosedSse}`);
      lines.push('# HELP krug_ws_dropped_typing_total Dropped typing events due to backpressure');
      lines.push('# TYPE krug_ws_dropped_typing_total counter');
      lines.push(`krug_ws_dropped_typing_total ${extra.realtime.droppedTypingWs + extra.realtime.droppedTypingSse}`);
      lines.push('# HELP krug_pubsub_publish_errors_total Redis Pub/Sub publish errors');
      lines.push('# TYPE krug_pubsub_publish_errors_total counter');
      lines.push(`krug_pubsub_publish_errors_total ${extra.realtime.pubsubPublishErrors}`);
    }

    if (extra?.storageGc) {
      lines.push('# HELP krug_file_storage_gc_queue_available Whether authoritative PostgreSQL GC queue metrics are available');
      lines.push('# TYPE krug_file_storage_gc_queue_available gauge');
      lines.push(`krug_file_storage_gc_queue_available ${extra.storageGc.queue_available ? 1 : 0}`);
      lines.push('# HELP krug_file_storage_gc_queue_depth Number of durable file objects awaiting cleanup');
      lines.push('# TYPE krug_file_storage_gc_queue_depth gauge');
      lines.push(`krug_file_storage_gc_queue_depth ${extra.storageGc.queue_depth}`);
      lines.push('# HELP krug_file_storage_gc_due Number of file GC entries currently eligible for processing');
      lines.push('# TYPE krug_file_storage_gc_due gauge');
      lines.push(`krug_file_storage_gc_due ${extra.storageGc.due}`);
      lines.push('# HELP krug_file_storage_gc_retrying Number of file GC entries with at least one failed attempt');
      lines.push('# TYPE krug_file_storage_gc_retrying gauge');
      lines.push(`krug_file_storage_gc_retrying ${extra.storageGc.retrying}`);
      lines.push('# HELP krug_file_storage_gc_with_errors Number of file GC entries with a recorded error');
      lines.push('# TYPE krug_file_storage_gc_with_errors gauge');
      lines.push(`krug_file_storage_gc_with_errors ${extra.storageGc.with_errors}`);
      lines.push('# HELP krug_file_storage_gc_max_attempts Highest retry count among queued file GC entries');
      lines.push('# TYPE krug_file_storage_gc_max_attempts gauge');
      lines.push(`krug_file_storage_gc_max_attempts ${extra.storageGc.max_attempts}`);
      lines.push('# HELP krug_file_storage_gc_oldest_age_seconds Age of the oldest queued file GC entry');
      lines.push('# TYPE krug_file_storage_gc_oldest_age_seconds gauge');
      lines.push(`krug_file_storage_gc_oldest_age_seconds ${extra.storageGc.oldest_age_seconds}`);
      lines.push('# HELP krug_file_storage_gc_deleted_total File storage objects successfully removed by this process');
      lines.push('# TYPE krug_file_storage_gc_deleted_total counter');
      lines.push(`krug_file_storage_gc_deleted_total ${extra.storageGc.deleted_total}`);
      lines.push('# HELP krug_file_storage_gc_active_total GC entries discarded because the object is still referenced');
      lines.push('# TYPE krug_file_storage_gc_active_total counter');
      lines.push(`krug_file_storage_gc_active_total ${extra.storageGc.active_total}`);
      lines.push('# HELP krug_file_storage_gc_retried_total File storage GC deletion failures scheduled for retry by this process');
      lines.push('# TYPE krug_file_storage_gc_retried_total counter');
      lines.push(`krug_file_storage_gc_retried_total ${extra.storageGc.retried_total}`);
      lines.push('# HELP krug_file_storage_gc_scheduler_errors_total File maintenance scheduler failures on this process');
      lines.push('# TYPE krug_file_storage_gc_scheduler_errors_total counter');
      lines.push(`krug_file_storage_gc_scheduler_errors_total ${extra.storageGc.scheduler_errors_total}`);
    }

    if (extra?.telemetry) {
      lines.push('# HELP krug_otel_queue_depth Pending OpenTelemetry spans awaiting OTLP export');
      lines.push('# TYPE krug_otel_queue_depth gauge');
      lines.push(`krug_otel_queue_depth ${extra.telemetry.queue_depth}`);
      lines.push('# HELP krug_otel_spans_exported_total Total OpenTelemetry spans exported via OTLP');
      lines.push('# TYPE krug_otel_spans_exported_total counter');
      lines.push(`krug_otel_spans_exported_total ${extra.telemetry.spans_exported}`);
      lines.push('# HELP krug_otel_spans_dropped_total Total OpenTelemetry spans dropped');
      lines.push('# TYPE krug_otel_spans_dropped_total counter');
      lines.push(`krug_otel_spans_dropped_total ${extra.telemetry.spans_dropped}`);
      lines.push('# HELP krug_otel_export_errors_total Total OTLP exporter errors');
      lines.push('# TYPE krug_otel_export_errors_total counter');
      lines.push(`krug_otel_export_errors_total ${extra.telemetry.export_errors}`);
    }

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
  addAuditLogEntry(entry, 5000);
  syncAuditLog(entry);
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
  return getRecentAuditEntries(limit, userId);
}
