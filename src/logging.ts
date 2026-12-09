import { db, nowIso, type AuditLogRecord } from './store.ts';

class MetricsCollector {
  private counters = new Map<string, number>();
  private responseTimes = new Map<string, number[]>();
  private startedAt = Date.now();
  private readonly windowSize = 1000;

  recordRequest(method: string, path: string, statusCode: number, durationMs: number): void {
    const key = `${method} ${path}`;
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
  if (db.auditLog.length > 5000) {
    db.auditLog.shift();
  }
  return entry;
}

export function logSecurityEvent(
  event: string,
  details = '',
  userId: number | null = null,
  ipAddress = ''
): AuditLogRecord {
  return logAction(userId, `security:${event}`, details, ipAddress);
}

export function recentAudit(limit = 100, userId?: number): AuditLogRecord[] {
  const list = userId !== undefined
    ? db.auditLog.filter((e) => e.user_id === userId)
    : db.auditLog;
  return [...list].sort((a, b) => b.id - a.id).slice(0, limit);
}
