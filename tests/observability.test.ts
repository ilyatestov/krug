import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import {
  flushTelemetry,
  formatTraceparent,
  getCurrentTraceContext,
  getRecentTraces,
  getTelemetryStats,
  parseTraceparent,
  resetTelemetryForTests,
  withSpan,
} from '../src/telemetry.ts';

const origOtlp = process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];
const origOtlpTraces = process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'];
const origPublicProm = process.env['KRUG_PUBLIC_PROMETHEUS'];
const origOtelEnabled = process.env['KRUG_OTEL_ENABLED'];

afterEach(() => {
  if (origOtlp === undefined) delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];
  else process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = origOtlp;
  if (origOtlpTraces === undefined) delete process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'];
  else process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] = origOtlpTraces;
  if (origPublicProm === undefined) delete process.env['KRUG_PUBLIC_PROMETHEUS'];
  else process.env['KRUG_PUBLIC_PROMETHEUS'] = origPublicProm;
  if (origOtelEnabled === undefined) delete process.env['KRUG_OTEL_ENABLED'];
  else process.env['KRUG_OTEL_ENABLED'] = origOtelEnabled;
  resetTelemetryForTests();
});

describe('Observability: OpenTelemetry Tracing & Prometheus Monitoring', () => {
  it('parses valid W3C traceparent headers and rejects invalid/all-zero values', () => {
    const valid = parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
    assert.ok(valid);
    assert.equal(valid.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
    assert.equal(valid.spanId, '00f067aa0ba902b7');
    assert.equal(formatTraceparent(valid), '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');

    assert.equal(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'), null);
    assert.equal(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01'), null);
    assert.equal(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'), null);
    assert.equal(parseTraceparent('invalid'), null);
  });

  it('nests spans, propagates traceId, strips sensitive attributes, and redacts errors', async () => {
    resetTelemetryForTests();
    await assert.rejects(
      withSpan('parent.op', 'SERVER', { 'http.method': 'POST', authorization: 'Bearer secret', user_token: 'abc' }, async () => {
        const parentCtx = getCurrentTraceContext();
        assert.ok(parentCtx);
        await withSpan('child.op', 'CLIENT', { 'db.operation': 'SELECT', password: 'pw' }, async () => {
          const childCtx = getCurrentTraceContext();
          assert.ok(childCtx);
          assert.equal(childCtx.traceId, parentCtx.traceId);
          assert.notEqual(childCtx.spanId, parentCtx.spanId);
          throw new Error('Failed with token=supersecret123');
        });
      })
    );

    const traces = getRecentTraces(10);
    const child = traces.find((s) => s.name === 'child.op');
    const parent = traces.find((s) => s.name === 'parent.op');
    assert.ok(child);
    assert.ok(parent);
    assert.equal(child.traceId, parent.traceId);
    assert.equal(child.parentSpanId, parent.spanId);
    assert.equal(child.status.code, 'ERROR');
    assert.ok(child.status.message?.includes('token=[REDACTED]'));
    assert.equal('password' in child.attributes, false);
    assert.equal('authorization' in parent.attributes, false);
    assert.equal('user_token' in parent.attributes, false);
  });

  it('exports spans in OTLP/HTTP JSON format and counts errors gracefully when collector returns 500', async () => {
    const receivedBodies: string[] = [];
    let forceStatus = 200;
    const collector = http.createServer((req, res) => {
      if (req.url === '/v1/traces' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          receivedBodies.push(Buffer.concat(chunks).toString('utf-8'));
          res.writeHead(forceStatus, { 'Content-Type': 'application/json' });
          res.end('{}');
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
    const addr = collector.address();
    assert.ok(addr && typeof addr === 'object');

    try {
      process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = `http://127.0.0.1:${addr.port}`;
      resetTelemetryForTests();

      await withSpan('export.ok', 'INTERNAL', { 'krug.test': true }, async () => {});
      await flushTelemetry();

      assert.equal(receivedBodies.length, 1);
      const parsed = JSON.parse(receivedBodies[0]) as {
        resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }>;
      };
      assert.equal(parsed.resourceSpans[0].scopeSpans[0].spans[0].name, 'export.ok');
      assert.equal(getTelemetryStats().spans_exported, 1);

      forceStatus = 500;
      await withSpan('export.fail', 'INTERNAL', {}, async () => {});
      await flushTelemetry();
      const statsAfter = getTelemetryStats();
      assert.equal(statsAfter.export_errors, 1);
      assert.equal(statsAfter.spans_dropped, 1);
    } finally {
      collector.close();
    }
  });

  it('propagates traceparent header on HTTP requests and exposes extended Prometheus metrics', async () => {
    process.env['KRUG_PUBLIC_PROMETHEUS'] = '1';
    resetTelemetryForTests();
    const app = createApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const incomingTraceId = '11223344556677889900aabbccddeeff';
      const healthRes = await fetch(`${base}/health`, {
        headers: { traceparent: `00-${incomingTraceId}-00f067aa0ba902b7-01` },
      });
      assert.equal(healthRes.status, 200);
      const respTp = healthRes.headers.get('traceparent') || '';
      const parsedTp = parseTraceparent(respTp);
      assert.ok(parsedTp);
      assert.equal(parsedTp.traceId, incomingTraceId);

      const promRes = await fetch(`${base}/metrics/prometheus`);
      assert.equal(promRes.status, 200);
      const text = await promRes.text();
      assert.match(text, /krug_http_request_duration_ms_p95 /);
      assert.match(text, /krug_smtp_queue_depth /);
      assert.match(text, /krug_webhooks_in_flight /);
      assert.match(text, /krug_scheduled_queue_depth /);
      assert.match(text, /krug_pubsub_publish_errors_total /);
      assert.match(text, /krug_ws_replay_gaps_total /);
      assert.match(text, /krug_otel_spans_exported_total /);
      assert.match(text, /krug_file_storage_gc_queue_available 0/);
      assert.match(text, /krug_file_storage_gc_queue_depth 0/);
      assert.match(text, /krug_file_storage_gc_oldest_age_seconds 0/);
      assert.match(text, /krug_file_storage_gc_deleted_total 0/);
      assert.match(text, /krug_file_storage_gc_scheduler_errors_total 0/);
    } finally {
      server.close();
    }
  });

  it('ships valid Grafana dashboard JSON and Prometheus scrape/alert configs', () => {
    const dashboardRaw = fs.readFileSync(
      path.join(process.cwd(), 'monitoring/grafana/dashboards/krug-overview.json'),
      'utf-8'
    );
    const dashboard = JSON.parse(dashboardRaw) as { panels?: Array<{ targets?: Array<{ expr?: string }> }> };
    assert.ok(Array.isArray(dashboard.panels) && dashboard.panels.length >= 6);
    assert.ok(dashboard.panels.some((panel) => panel.targets?.some((target) => target.expr?.includes('krug_file_storage_gc_queue_depth'))));

    const alertsRaw = fs.readFileSync(
      path.join(process.cwd(), 'monitoring/prometheus/alerts.yml'),
      'utf-8'
    );
    assert.match(alertsRaw, /KrugHighErrorRate5xx/);
    assert.match(alertsRaw, /KrugHighLatencyP95/);
    assert.match(alertsRaw, /KrugSmtpQueueBacklog/);
    assert.match(alertsRaw, /KrugWebhookQueueBacklog/);
    assert.match(alertsRaw, /KrugScheduledQueueBacklog/);
    assert.match(alertsRaw, /KrugPubSubPublishErrors/);
    assert.match(alertsRaw, /KrugOtelExportErrors/);
    assert.match(alertsRaw, /KrugFileStorageGcBacklog/);
    assert.match(alertsRaw, /KrugFileStorageGcOldestItem/);
    assert.match(alertsRaw, /KrugFileStorageGcRetries/);
    assert.match(alertsRaw, /KrugFileMaintenanceSchedulerErrors/);

    const scrapeRaw = fs.readFileSync(
      path.join(process.cwd(), 'monitoring/prometheus/prometheus.yml'),
      'utf-8'
    );
    assert.match(scrapeRaw, /metrics_path:\s*\/metrics\/prometheus/);
  });
});
