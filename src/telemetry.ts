import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

export type SpanKind = 'INTERNAL' | 'SERVER' | 'CLIENT' | 'PRODUCER' | 'CONSUMER';
export type SpanStatusCode = 'UNSET' | 'OK' | 'ERROR';
export type SpanAttributeValue = string | number | boolean;

export interface TraceContext {
  traceId: string;
  spanId: string;
  traceFlags: string;
}

export interface TelemetrySpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  durationMs: number;
  attributes: Record<string, SpanAttributeValue>;
  status: { code: SpanStatusCode; message?: string };
}

interface TelemetryStats {
  spans_recorded: number;
  spans_exported: number;
  spans_dropped: number;
  export_errors: number;
  queue_depth: number;
  enabled: boolean;
  otlp_configured: boolean;
}

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const MAX_PENDING_SPANS = 500;
const MAX_RECENT_SPANS = 200;
const EXPORT_BATCH_SIZE = 50;
const EXPORT_INTERVAL_MS = 5000;
const EXPORT_TIMEOUT_MS = 3000;
const SENSITIVE_ATTR_RE = /(password|secret|token|authorization|cookie|api[-_]?key|credential|email|body)/i;

const traceStorage = new AsyncLocalStorage<TraceContext>();
const pendingExportQueue: TelemetrySpanRecord[] = [];
const recentSpans: TelemetrySpanRecord[] = [];

let exportTimer: NodeJS.Timeout | null = null;
let flushInFlight: Promise<void> | null = null;
let spansRecorded = 0;
let spansExported = 0;
let spansDropped = 0;
let exportErrors = 0;

function randomHex(bytes: number): string {
  return crypto.randomBytes(bytes).toString('hex');
}

function nowUnixNano(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

export function isTelemetryEnabled(): boolean {
  const flag = String(process.env['KRUG_OTEL_ENABLED'] || '').trim().toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'off') return false;
  return true;
}

export function getOtlpEndpoint(): string {
  const raw = String(process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] || process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] || '').trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) return '';
  if (/\/v1\/traces\/?$/i.test(raw)) return raw;
  return `${raw.replace(/\/+$/, '')}/v1/traces`;
}

function getServiceName(): string {
  const raw = String(process.env['OTEL_SERVICE_NAME'] || 'krug-chat').trim();
  return raw ? raw.slice(0, 80) : 'krug-chat';
}

function parseOtlpHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const raw = String(process.env['OTEL_EXPORTER_OTLP_HEADERS'] || '').trim();
  if (!raw) return headers;
  for (const pair of raw.split(',')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (/^[A-Za-z0-9-]+$/.test(key) && val) {
      headers[key] = decodeURIComponent(val);
    }
  }
  return headers;
}

export function parseTraceparent(header: string | undefined | null): TraceContext | null {
  if (!header || typeof header !== 'string') return null;
  const match = TRACEPARENT_RE.exec(header.trim());
  if (!match) return null;
  const [, version, traceId, spanId, traceFlags] = match;
  if (version.toLowerCase() === 'ff') return null;
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return null;
  return {
    traceId: traceId.toLowerCase(),
    spanId: spanId.toLowerCase(),
    traceFlags: traceFlags.toLowerCase(),
  };
}

export function formatTraceparent(ctx: TraceContext): string {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.traceFlags || '01'}`;
}

export function getCurrentTraceContext(): TraceContext | undefined {
  return traceStorage.getStore();
}

function sanitizeAttributes(input?: Record<string, SpanAttributeValue | undefined>): Record<string, SpanAttributeValue> {
  const out: Record<string, SpanAttributeValue> = {};
  if (!input) return out;
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || SENSITIVE_ATTR_RE.test(k)) continue;
    if (typeof v === 'string') {
      out[k] = v.slice(0, 200);
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === 'boolean') {
      out[k] = v;
    }
  }
  return out;
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'Error');
  return raw
    .replace(/(bearer|token|password|secret|key)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
    .slice(0, 200);
}

function toOtlpAttributes(attrs: Record<string, SpanAttributeValue>) {
  return Object.entries(attrs).map(([key, value]) => {
    if (typeof value === 'boolean') return { key, value: { boolValue: value } };
    if (typeof value === 'number') {
      return Number.isInteger(value)
        ? { key, value: { intValue: String(value) } }
        : { key, value: { doubleValue: value } };
    }
    return { key, value: { stringValue: value } };
  });
}

function spanKindToOtlp(kind: SpanKind): number {
  switch (kind) {
    case 'INTERNAL': return 1;
    case 'SERVER': return 2;
    case 'CLIENT': return 3;
    case 'PRODUCER': return 4;
    case 'CONSUMER': return 5;
  }
}

function statusCodeToOtlp(code: SpanStatusCode): number {
  switch (code) {
    case 'UNSET': return 0;
    case 'OK': return 1;
    case 'ERROR': return 2;
  }
}

function buildOtlpPayload(spans: TelemetrySpanRecord[]) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: getServiceName() } },
            { key: 'service.version', value: { stringValue: process.env['npm_package_version'] || '1.0.0' } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'krug.telemetry', version: '1.0.0' },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: spanKindToOtlp(s.kind),
              startTimeUnixNano: s.startTimeUnixNano,
              endTimeUnixNano: s.endTimeUnixNano,
              attributes: toOtlpAttributes(s.attributes),
              status: {
                code: statusCodeToOtlp(s.status.code),
                ...(s.status.message ? { message: s.status.message } : {}),
              },
            })),
          },
        ],
      },
    ],
  };
}

function recordCompletedSpan(span: TelemetrySpanRecord): void {
  spansRecorded += 1;
  recentSpans.push(span);
  if (recentSpans.length > MAX_RECENT_SPANS) {
    recentSpans.shift();
  }
  if (!getOtlpEndpoint()) return;
  if (pendingExportQueue.length >= MAX_PENDING_SPANS) {
    pendingExportQueue.shift();
    spansDropped += 1;
  }
  pendingExportQueue.push(span);
  if (pendingExportQueue.length >= EXPORT_BATCH_SIZE) {
    void flushTelemetry();
  }
}

export interface ActiveSpan {
  context: TraceContext;
  setAttribute(key: string, value: SpanAttributeValue | undefined): void;
  setError(err: unknown): void;
  end(status?: SpanStatusCode): void;
}

export function startSpan(
  name: string,
  kind: SpanKind = 'INTERNAL',
  attributes?: Record<string, SpanAttributeValue | undefined>,
  parentCtx?: TraceContext | null
): ActiveSpan {
  const parent = parentCtx !== undefined ? parentCtx : traceStorage.getStore();
  const context: TraceContext = {
    traceId: parent?.traceId || randomHex(16),
    spanId: randomHex(8),
    traceFlags: parent?.traceFlags || '01',
  };
  const parentSpanId = parent?.spanId;
  const startWallNs = nowUnixNano();
  const startHr = process.hrtime.bigint();
  const attrs = sanitizeAttributes(attributes);
  let ended = false;
  let statusCode: SpanStatusCode = 'UNSET';
  let statusMessage: string | undefined;

  return {
    context,
    setAttribute(key: string, value: SpanAttributeValue | undefined) {
      if (ended || value === undefined || SENSITIVE_ATTR_RE.test(key)) return;
      attrs[key] = typeof value === 'string' ? value.slice(0, 200) : value;
    },
    setError(err: unknown) {
      statusCode = 'ERROR';
      statusMessage = sanitizeErrorMessage(err);
    },
    end(overrideStatus?: SpanStatusCode) {
      if (ended) return;
      ended = true;
      if (!isTelemetryEnabled()) return;
      const elapsedNs = process.hrtime.bigint() - startHr;
      const endWallNs = startWallNs + (elapsedNs > 0n ? elapsedNs : 0n);
      const finalStatus = overrideStatus || (statusCode === 'UNSET' ? 'OK' : statusCode);
      recordCompletedSpan({
        traceId: context.traceId,
        spanId: context.spanId,
        ...(parentSpanId ? { parentSpanId } : {}),
        name: name.slice(0, 120),
        kind,
        startTimeUnixNano: startWallNs.toString(),
        endTimeUnixNano: endWallNs.toString(),
        durationMs: Math.round((Number(elapsedNs) / 1_000_000) * 100) / 100,
        attributes: attrs,
        status: { code: finalStatus, ...(statusMessage ? { message: statusMessage } : {}) },
      });
    },
  };
}

export async function withSpan<T>(
  name: string,
  kind: SpanKind,
  attributes: Record<string, SpanAttributeValue | undefined>,
  fn: (span: ActiveSpan) => Promise<T>,
  parentCtx?: TraceContext | null
): Promise<T> {
  if (!isTelemetryEnabled()) {
    const noop: ActiveSpan = {
      context: parentCtx || traceStorage.getStore() || { traceId: randomHex(16), spanId: randomHex(8), traceFlags: '01' },
      setAttribute() {},
      setError() {},
      end() {},
    };
    return fn(noop);
  }
  const span = startSpan(name, kind, attributes, parentCtx);
  try {
    const result = await traceStorage.run(span.context, () => fn(span));
    span.end();
    return result;
  } catch (err) {
    span.setError(err);
    span.end('ERROR');
    throw err;
  }
}

export function withSpanSync<T>(
  name: string,
  kind: SpanKind,
  attributes: Record<string, SpanAttributeValue | undefined>,
  fn: (span: ActiveSpan) => T,
  parentCtx?: TraceContext | null
): T {
  if (!isTelemetryEnabled()) {
    const noop: ActiveSpan = {
      context: parentCtx || traceStorage.getStore() || { traceId: randomHex(16), spanId: randomHex(8), traceFlags: '01' },
      setAttribute() {},
      setError() {},
      end() {},
    };
    return fn(noop);
  }
  const span = startSpan(name, kind, attributes, parentCtx);
  try {
    const result = traceStorage.run(span.context, () => fn(span));
    span.end();
    return result;
  } catch (err) {
    span.setError(err);
    span.end('ERROR');
    throw err;
  }
}

export function runWithTraceContext<T>(ctx: TraceContext, fn: () => T): T {
  return traceStorage.run(ctx, fn);
}

export async function flushTelemetry(): Promise<void> {
  const endpoint = getOtlpEndpoint();
  if (!endpoint || pendingExportQueue.length === 0) return;
  if (flushInFlight) return flushInFlight;

  const batch = pendingExportQueue.splice(0, EXPORT_BATCH_SIZE);
  const payload = JSON.stringify(buildOtlpPayload(batch));

  flushInFlight = (async () => {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: parseOtlpHeaders(),
        body: payload,
        signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
      });
      if (!res.ok) {
        exportErrors += 1;
        spansDropped += batch.length;
        return;
      }
      spansExported += batch.length;
    } catch {
      exportErrors += 1;
      spansDropped += batch.length;
    } finally {
      flushInFlight = null;
    }
  })();

  return flushInFlight;
}

export function initTelemetry(): void {
  if (exportTimer) return;
  exportTimer = setInterval(() => {
    if (pendingExportQueue.length > 0 && getOtlpEndpoint()) {
      void flushTelemetry();
    }
  }, EXPORT_INTERVAL_MS);
  exportTimer.unref();
}

export function stopTelemetry(): void {
  if (exportTimer) {
    clearInterval(exportTimer);
    exportTimer = null;
  }
}

export function getRecentTraces(limit = 50): TelemetrySpanRecord[] {
  const safeLimit = Math.min(MAX_RECENT_SPANS, Math.max(1, Number(limit || 50)));
  return recentSpans.slice(-safeLimit).reverse();
}

export function getTelemetryStats(): TelemetryStats {
  return {
    spans_recorded: spansRecorded,
    spans_exported: spansExported,
    spans_dropped: spansDropped,
    export_errors: exportErrors,
    queue_depth: pendingExportQueue.length,
    enabled: isTelemetryEnabled(),
    otlp_configured: Boolean(getOtlpEndpoint()),
  };
}

export function resetTelemetryForTests(): void {
  pendingExportQueue.length = 0;
  recentSpans.length = 0;
  spansRecorded = 0;
  spansExported = 0;
  spansDropped = 0;
  exportErrors = 0;
}
