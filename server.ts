import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import { authRouter, globalRateLimiter, requireAdmin } from './src/auth.ts';
import { startAutomaticBackupScheduler } from './src/backup.ts';
import { cacheStats } from './src/cache.ts';
import { chatRouter } from './src/chat.ts';
import { ensureHydratedFromDb, isDbPersistenceActive } from './src/db/repository.ts';
import { filesRouter } from './src/files.ts';
import { graphqlRouter } from './src/graphql.ts';
import { logAction, metricsCollector } from './src/logging.ts';
import { oauthRouter } from './src/oauth.ts';
import { pushRouter } from './src/push.ts';
import { usersRouter } from './src/users.ts';
import { dispatchWebhook, webhooksRouter } from './src/webhooks.ts';
import { attachWebSocket, getWsConnectionCount } from './src/ws.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.join(__dirname, 'frontend');

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  const allowedOriginsEnv = (process.env.KRUG_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s !== '*');

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true);
        if (allowedOriginsEnv.length === 0 || allowedOriginsEnv.includes(origin)) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      credentials: true,
    })
  );

  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '2mb' }));
  app.use(globalRateLimiter);

  // Lazy DB hydration on incoming requests (no eager startup probes)
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/health' || !isDbPersistenceActive()) {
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

  // Performance metrics middleware
  app.use((req: Request, res: Response, next: NextFunction) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - start) / 1_000_000;
      metricsCollector.recordRequest(req.method, req.path, res.statusCode, durationMs);
    });
    const origEnd = res.end.bind(res) as (...args: unknown[]) => Response;
    (res as unknown as { end: (...args: unknown[]) => Response }).end = (...args: unknown[]) => {
      if (!res.headersSent) {
        const durationMs = Number(process.hrtime.bigint() - start) / 1_000_000;
        res.setHeader('X-Process-Time-Ms', durationMs.toFixed(2));
      }
      return origEnd(...args);
    };
    next();
  });

  // Legacy path alias middleware (/auth/auth/*, /chats/chats/*, /files/files/*)
  app.use((req: Request, _res: Response, next: NextFunction) => {
    for (const prefix of ['/auth', '/chats', '/files']) {
      if (req.url.startsWith(prefix + prefix)) {
        let remainder = req.url.slice(prefix.length);
        while (remainder.startsWith(prefix + prefix)) {
          remainder = remainder.slice(prefix.length);
        }
        req.url = remainder || `${prefix}/`;
        break;
      }
    }
    next();
  });

  // API routers
  app.use('/auth', oauthRouter);
  app.use('/auth', authRouter);
  app.use('/chats', chatRouter);
  app.use('/files', filesRouter);
  app.use('/webhooks', webhooksRouter);
  app.use('/graphql', graphqlRouter);
  app.use(pushRouter);
  app.use(usersRouter);

  // Health, API root, and metrics endpoints
  app.get('/health', (_req: Request, res: Response) => {
    const snap = metricsCollector.snapshot();
    res.json({
      status: 'ok',
      uptime_seconds: snap.uptime_seconds,
      memory_mb: snap.memory_mb,
      ws_connections: getWsConnectionCount(),
    });
  });

  app.get('/api', (_req: Request, res: Response) => {
    res.json({ message: 'Добро пожаловать в API чат-сервера Круг' });
  });

  app.get('/metrics', requireAdmin, (_req: Request, res: Response) => {
    res.json({
      metrics: metricsCollector.snapshot(),
      cache: cacheStats(),
    });
  });

  // Serve frontend static assets at / and /ui
  app.use('/ui', express.static(FRONTEND_DIR));
  app.use(express.static(FRONTEND_DIR));

  app.get('/ui', (_req: Request, res: Response) => {
    res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
  });

  app.get('/', (_req: Request, res: Response) => {
    res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : 'Internal server error';
    logAction(null, 'system_error', `${req.method} ${req.path}: ${message}`, req.ip || '');
    dispatchWebhook('system_error', { method: req.method, path: req.path, message });
    if (!res.headersSent) {
      res.status(500).json({ detail: 'Внутренняя ошибка сервера' });
    }
  });

  return app;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const PORT = 3000;
  const HOST = '0.0.0.0';
  const app = createApp();
  const server = http.createServer(app);
  attachWebSocket(server);
  startAutomaticBackupScheduler();

  server.listen(PORT, HOST, () => {
    console.log(`Krug server listening on http://${HOST}:${PORT}`);
  });
}
