import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import {
  authRouter,
  getClientIp,
  globalRateLimiter,
  requireAdmin,
  startSessionCleanupScheduler,
} from './src/auth.ts';
import {
  flushPersistenceSync,
  restoreLatestBackupIfEmptyAsync,
  startAutomaticBackupScheduler,
} from './src/backup.ts';
import { cacheStats } from './src/cache.ts';
import { callsRouter } from './src/calls.ts';
import { chatRouter, inviteRouter, searchRouter } from './src/chat.ts';
import { ensureHydratedFromDb, getFileStorageGcStatsFromDb, isDbPersistenceActive } from './src/db/repository.ts';
import {
  filesRouter,
  getFileStorageGcRuntimeStats,
  startFileRetentionScheduler,
  validateProductionEncryptionConfig,
} from './src/files.ts';
import { graphqlRouter } from './src/graphql.ts';
import { logAction, metricsCollector, normalizeRoutePath } from './src/logging.ts';
import { getSmtpQueueStats } from './src/mailer.ts';
import { oauthRouter } from './src/oauth.ts';
import {
  getScheduledQueueStats,
  startScheduledMessageScheduler,
  stopScheduledMessageScheduler,
} from './src/scheduledMessages.ts';
import {
  createCompressionMiddleware,
  isAllowedOrigin,
  parseAllowedOriginsEnv,
  parseTrustProxySetting,
} from './src/proxy.ts';
import { pushRouter } from './src/push.ts';
import {
  flushTelemetry,
  formatTraceparent,
  getTelemetryStats,
  initTelemetry,
  parseTraceparent,
  runWithTraceContext,
  startSpan,
  stopTelemetry,
} from './src/telemetry.ts';
import { usersRouter } from './src/users.ts';
import { botsRouter } from './src/bots.ts';
import { e2eeRouter } from './src/e2ee.ts';
import { organizationsRouter } from './src/organizations.ts';
import { postgresOrganizationsRouter } from './src/organizationPostgresRoutes.ts';
import { isPostgresOrganizationPersistenceActive } from './src/db/organizationRepository.ts';
import { aiRouter } from './src/ai.ts';
import { dispatchWebhook, getWebhookQueueStats, webhooksRouter } from './src/webhooks.ts';
import { workspacesRouter } from './src/workspaces.ts';
import {
  attachSseRoutes,
  attachWebSocket,
  getRealtimeStats,
  getSseConnectionCount,
  getWsConnectionCount,
} from './src/ws.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.join(__dirname, 'frontend');

async function getStorageGcMetricsSnapshot() {
  const runtime = getFileStorageGcRuntimeStats();
  try {
    const queue = await getFileStorageGcStatsFromDb();
    return {
      queue_available: queue !== null,
      queue_depth: queue?.queue_depth ?? 0,
      due: queue?.due ?? 0,
      retrying: queue?.retrying ?? 0,
      with_errors: queue?.with_errors ?? 0,
      max_attempts: queue?.max_attempts ?? 0,
      oldest_age_seconds: queue?.oldest_age_seconds ?? 0,
      ...runtime,
    };
  } catch (error) {
    console.warn('[metrics] file storage GC queue snapshot unavailable', {
      error_name: error instanceof Error ? error.name : 'UnknownError',
    });
    return {
      queue_available: false,
      queue_depth: 0,
      due: 0,
      retrying: 0,
      with_errors: 0,
      max_attempts: 0,
      oldest_age_seconds: 0,
      ...runtime,
    };
  }
}

export function createApp() {
  validateProductionEncryptionConfig();
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', parseTrustProxySetting(process.env.KRUG_TRUST_PROXY));

  const allowedOriginsEnv = parseAllowedOriginsEnv(process.env.KRUG_ALLOWED_ORIGINS);

  app.use(
    cors((req, callback) => {
      const origin = req.headers.origin;
      if (!origin) {
        callback(null, { origin: false });
        return;
      }
      const allowed = isAllowedOrigin(origin, req.headers, allowedOriginsEnv);
      callback(null, { origin: allowed, credentials: allowed });
    })
  );

  app.use((req: Request, res: Response, next: NextFunction) => {
    const incomingId = String(req.headers['x-request-id'] || '').trim();
    const requestId = /^[A-Za-z0-9_.-]{1,64}$/.test(incomingId) ? incomingId : crypto.randomUUID();
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
    next();
  });

  app.use(createCompressionMiddleware());

  // Performance metrics & OpenTelemetry HTTP span middleware (runs before /health so X-Process-Time-Ms and traceparent are set)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const start = process.hrtime.bigint();
    const parentTrace = parseTraceparent(
      typeof req.headers['traceparent'] === 'string' ? req.headers['traceparent'] : undefined
    );
    const reqId = String(res.getHeader('X-Request-Id') || '');
    const initialRoute = normalizeRoutePath(req.path, 200);
    const httpSpan = startSpan(
      `HTTP ${req.method} ${initialRoute}`,
      'SERVER',
      {
        'http.method': req.method,
        'http.route': initialRoute,
        'krug.request_id': reqId || undefined,
      },
      parentTrace
    );
    res.setHeader('traceparent', formatTraceparent(httpSpan.context));

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - start) / 1_000_000;
      metricsCollector.recordRequest(req.method, req.path, res.statusCode, durationMs);
      httpSpan.setAttribute('http.status_code', res.statusCode);
      httpSpan.setAttribute('http.route', normalizeRoutePath(req.path, res.statusCode));
      httpSpan.end(res.statusCode >= 500 ? 'ERROR' : 'OK');
    });
    const origEnd = res.end.bind(res) as (...args: unknown[]) => Response;
    (res as unknown as { end: (...args: unknown[]) => Response }).end = (...args: unknown[]) => {
      if (!res.headersSent) {
        const durationMs = Number(process.hrtime.bigint() - start) / 1_000_000;
        res.setHeader('X-Process-Time-Ms', durationMs.toFixed(2));
      }
      return origEnd(...args);
    };
    runWithTraceContext(httpSpan.context, () => next());
  });

  app.get('/health', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const snap = metricsCollector.snapshot();
    res.json({
      status: 'ok',
      uptime_seconds: snap.uptime_seconds,
      memory_mb: snap.memory_mb,
      ws_connections: getWsConnectionCount(),
      sse_connections: getSseConnectionCount(),
    });
  });

  app.use(express.json({ limit: '2mb' }));
  app.use(globalRateLimiter);

  // Lazy DB hydration on incoming API requests (no eager startup probes; static/health paths stay fast)
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    if (shouldBypassDbHydration(req.path) || !isDbPersistenceActive()) {
      next();
      return;
    }
    try {
      await ensureHydratedFromDb();
      next();
    } catch (error) {
      console.error('Lazy DB hydration failed:', error);
      res.status(503).json({ detail: 'Сервис временно недоступен. Повторите попытку.' });
    }
  });

  // Prevent CDN or shared proxy caching on private/dynamic API endpoints
  app.use(
    [
      '/auth',
      '/chats',
      '/invites',
      '/search',
      '/users',
      '/admin',
      '/webhooks',
      '/events',
      '/graphql',
      '/metrics',
      '/files',
      '/push',
      '/workspaces',
      '/orgs',
      '/calls',
    ],
    (_req: Request, res: Response, next: NextFunction) => {
      if (!res.getHeader('Cache-Control')) {
        res.setHeader('Cache-Control', 'no-store');
      }
      next();
    }
  );

  // API routers
  attachSseRoutes(app);
  app.use('/auth', oauthRouter);
  app.use('/auth', authRouter);
  app.use('/chats', chatRouter);
  app.use('/invites', inviteRouter);
  app.use('/search', searchRouter);
  app.use('/files', filesRouter);
  app.use('/webhooks', webhooksRouter);
  app.use('/bots', botsRouter);
  app.use('/e2ee', e2eeRouter);
  app.use('/orgs', isPostgresOrganizationPersistenceActive() ? postgresOrganizationsRouter : organizationsRouter);
  app.use('/ai', aiRouter);
  app.use('/workspaces', workspacesRouter);
  app.use('/graphql', graphqlRouter);
  app.use(callsRouter);
  app.use(pushRouter);
  app.use(usersRouter);

  app.get('/api', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ message: 'Добро пожаловать в API чат-сервера Круг', docs: '/api/docs', openapi: '/openapi.yaml' });
  });

  app.get('/openapi.yaml', (_req: Request, res: Response) => {
    const specPath = path.join(__dirname, 'docs', 'openapi.yaml');
    if (!fs.existsSync(specPath)) {
      res.status(404).json({ detail: 'OpenAPI спецификация не найдена' });
      return;
    }
    res.setHeader('Content-Type', 'application/yaml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.sendFile(specPath);
  });

  app.get('/api/docs', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Круг — API Docs (OpenAPI 3.1)</title>
<style>
  :root{color-scheme:light dark}
  body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;line-height:1.5}
  header{background:#1e293b;border-bottom:1px solid #334155;padding:1rem 1.5rem;display:flex;justify-content:space-between;align-items:center;gap:1rem;flex-wrap:wrap}
  a{color:#93c5fd;text-decoration:none}
  a:hover{text-decoration:underline}
  main{max-width:960px;margin:1.5rem auto;padding:0 1rem}
  .toolbar{display:flex;gap:.6rem;flex-wrap:wrap;margin-bottom:1rem}
  .btn{background:#4a6cf7;color:#fff;padding:.45rem .85rem;border-radius:6px;font-size:.9rem;border:none;cursor:pointer;display:inline-block}
  .btn.sec{background:#334155}
  .endpoint{background:#1e293b;border:1px solid #334155;border-radius:8px;padding:.7rem .95rem;margin-bottom:.55rem;display:flex;justify-content:space-between;align-items:center;gap:.75rem;flex-wrap:wrap}
  .method{font-family:ui-monospace,monospace;font-weight:700;font-size:.78rem;padding:.2rem .45rem;border-radius:4px;min-width:54px;text-align:center}
  .GET{background:#065f46;color:#d1fae5}.POST{background:#1d4ed8;color:#dbeafe}.PUT{background:#b45309;color:#fef3c7}.DELETE{background:#991b1b;color:#fee2e2}
  .path{font-family:ui-monospace,monospace;font-size:.92rem;color:#f8fafc}
  .desc{color:#94a3b8;font-size:.86rem}
  pre{background:#020617;border:1px solid #1e293b;border-radius:8px;padding:1rem;overflow:auto;font-size:.82rem;max-height:60vh}
</style>
</head>
<body>
<header>
  <div><strong>Круг API Docs</strong> · OpenAPI 3.1.0</div>
  <div><a href="/">← Вернуться в чат</a></div>
</header>
<main>
  <div class="toolbar">
    <a class="btn" href="/openapi.yaml" target="_blank" rel="noopener">Скачать /openapi.yaml</a>
    <a class="btn sec" href="/health" target="_blank" rel="noopener">GET /health</a>
    <a class="btn sec" href="/api" target="_blank" rel="noopener">GET /api</a>
  </div>
  <div id="endpoints">Загрузка спецификации…</div>
  <h3>Исходник OpenAPI 3.1 (YAML)</h3>
  <pre id="yamlView"></pre>
</main>
<script>
fetch('/openapi.yaml').then(r => r.text()).then(yaml => {
  document.getElementById('yamlView').textContent = yaml;
  const list = document.getElementById('endpoints');
  const lines = yaml.split(/\\r?\\n/);
  let inPaths = false;
  let currentPath = '';
  let currentMethod = '';
  const items = [];
  for (const line of lines) {
    if (/^paths:\\s*$/.test(line)) { inPaths = true; continue; }
    if (inPaths && /^\\S/.test(line)) break;
    if (!inPaths) continue;
    const pMatch = /^  (\\/[^:]*):\\s*$/.exec(line);
    if (pMatch) { currentPath = pMatch[1]; currentMethod = ''; continue; }
    const mMatch = /^    (get|post|put|delete|patch):\\s*$/.exec(line);
    if (mMatch) { currentMethod = mMatch[1].toUpperCase(); continue; }
    const sMatch = /^      summary:\\s*(.+)$/.exec(line);
    if (sMatch && currentPath && currentMethod) {
      items.push({ method: currentMethod, path: currentPath, summary: sMatch[1] });
    }
  }
  list.innerHTML = '';
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'endpoint';
    const left = document.createElement('div');
    left.style.display = 'flex';
    left.style.alignItems = 'center';
    left.style.gap = '.65rem';
    const badge = document.createElement('span');
    badge.className = 'method ' + item.method;
    badge.textContent = item.method;
    const pathEl = document.createElement('span');
    pathEl.className = 'path';
    pathEl.textContent = item.path;
    left.append(badge, pathEl);
    const desc = document.createElement('span');
    desc.className = 'desc';
    desc.textContent = item.summary;
    row.append(left, desc);
    list.appendChild(row);
  }
}).catch(() => {
  document.getElementById('endpoints').textContent = 'Не удалось загрузить /openapi.yaml';
});
</script>
</body>
</html>`);
  });

  app.get('/metrics', requireAdmin, async (_req: Request, res: Response) => {
    res.json({
      metrics: metricsCollector.snapshot(),
      cache: cacheStats(),
      queues: {
        smtp: getSmtpQueueStats(),
        webhooks: getWebhookQueueStats(),
        scheduled: getScheduledQueueStats(),
      },
      realtime: getRealtimeStats(),
      telemetry: getTelemetryStats(),
      storage_gc: await getStorageGcMetricsSnapshot(),
    });
  });

  app.get(
    '/metrics/prometheus',
    (req: Request, res: Response, next: NextFunction) => {
      if (process.env['KRUG_PUBLIC_PROMETHEUS'] === '1') {
        next();
        return;
      }
      requireAdmin(req, res, next);
    },
    async (_req: Request, res: Response) => {
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      res.send(
        metricsCollector.toPrometheus(getWsConnectionCount(), cacheStats(), getSseConnectionCount(), {
          smtp: getSmtpQueueStats(),
          webhooks: getWebhookQueueStats(),
          scheduled: getScheduledQueueStats(),
          realtime: getRealtimeStats(),
          telemetry: getTelemetryStats(),
          storageGc: await getStorageGcMetricsSnapshot(),
        })
      );
    }
  );

  const staticOptions = {
    setHeaders(res: Response, filePath: string) {
      const base = path.basename(filePath).toLowerCase();
      if (base === 'index.html' || base === 'sw.js' || base === 'manifest.json') {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (/\.(?:png|ico)$/i.test(base)) {
        res.setHeader('Cache-Control', 'public, max-age=86400');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=300');
      }
    },
  };

  // Serve frontend static assets at / and /ui
  app.use('/ui', express.static(FRONTEND_DIR, staticOptions));
  app.use(express.static(FRONTEND_DIR, staticOptions));

  app.get('/ui', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
  });

  app.get('/', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : 'Internal server error';
    logAction(null, 'system_error', `${req.method} ${req.path}: ${message}`, getClientIp(req));
    dispatchWebhook('system_error', { method: req.method, path: req.path, message });
    if (!res.headersSent) {
      res.status(500).json({ detail: 'Внутренняя ошибка сервера' });
    }
  });

  return app;
}

function shouldBypassDbHydration(reqPath: string): boolean {
  if (
    reqPath === '/health' ||
    reqPath === '/' ||
    reqPath === '/ui' ||
    reqPath.startsWith('/ui/') ||
    reqPath === '/api' ||
    reqPath === '/api/docs' ||
    reqPath === '/openapi.yaml'
  ) {
    return true;
  }
  return /\.(?:html|js|css|ico|png|svg|jpg|jpeg|webp|json|webmanifest|map)$/i.test(reqPath);
}

function isMainEntry(): boolean {
  if (process.env.KRUG_SKIP_AUTO_LISTEN === '1') {
    return false;
  }
  const isTestRunner =
    process.execArgv.includes('--test') || process.argv.some((arg) => arg.includes('.test.'));
  if (!isTestRunner && Boolean(process.env.K_SERVICE || process.env.K_REVISION)) {
    return true;
  }
  const metaMain = (import.meta as unknown as { main?: boolean }).main;
  if (metaMain === true) return true;
  const entry = process.argv[1];
  if (!entry) return false;
  const resolved = path.resolve(entry);
  const candidates = [resolved, `${resolved}.ts`];
  for (const candidate of candidates) {
    if (candidate === __filename) return true;
    try {
      if (fs.realpathSync(candidate) === fs.realpathSync(__filename)) {
        return true;
      }
    } catch {
      // Ignore nonexistent candidate path
    }
  }
  return false;
}

function resolveListenPort(raw: string | undefined): number {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return 3000;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 3000;
}

function resolveListenHost(raw: string | undefined): string {
  if (process.env.K_SERVICE || process.env.K_REVISION) {
    return '0.0.0.0';
  }
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '0.0.0.0';
  if (trimmed === 'localhost' || net.isIP(trimmed) !== 0) {
    return trimmed;
  }
  console.warn(`[krug] Ignoring invalid HOST="${trimmed}", falling back to 0.0.0.0`);
  return '0.0.0.0';
}

if (isMainEntry()) {
  const PORT = resolveListenPort(process.env.PORT);
  const HOST = resolveListenHost(process.env.HOST);

  process.on('uncaughtException', (err) => {
    console.error('[krug] Uncaught exception:', err);
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[krug] Unhandled rejection:', reason);
  });

  try {
    console.log(
      `[krug] Starting server on http://${HOST}:${PORT} (node=${process.version}, env=${process.env.NODE_ENV || 'development'})`
    );
    try {
      const restored = await restoreLatestBackupIfEmptyAsync();
      if (restored.restored) {
        console.log(
          `[krug][persistence] Restored ${restored.restored_users} users, ${restored.restored_chats} chats, ${restored.restored_messages} messages from ${restored.source}`
        );
      }
    } catch (err) {
      console.warn('[krug][persistence] Failed to auto-restore backup on startup:', err);
    }
    const app = createApp();
    const server = http.createServer(app);
    attachWebSocket(server);
    startAutomaticBackupScheduler();
    startFileRetentionScheduler();
    startSessionCleanupScheduler();
    startScheduledMessageScheduler();
    initTelemetry();

    let retriedFallbackHost = false;
    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRNOTAVAIL' && HOST !== '0.0.0.0' && !retriedFallbackHost) {
        retriedFallbackHost = true;
        console.warn(`[krug] Address ${HOST}:${PORT} unavailable, falling back to 0.0.0.0:${PORT}`);
        server.listen(PORT, '0.0.0.0', () => {
          console.log(`Krug server listening on http://0.0.0.0:${PORT}`);
        });
        return;
      }
      console.error(`[krug] Failed to listen on http://${HOST}:${PORT}:`, err);
      process.exit(1);
    });

    const shutdown = () => {
      stopScheduledMessageScheduler();
      stopTelemetry();
      void flushTelemetry();
      flushPersistenceSync();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    server.listen(PORT, HOST, () => {
      console.log(`Krug server listening on http://${HOST}:${PORT}`);
    });
  } catch (err) {
    console.error('[krug] Fatal startup error:', err);
    process.exit(1);
  }
}
