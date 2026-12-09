import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import { authRouter } from './src/auth.ts';
import { chatRouter } from './src/chat.ts';
import { usersRouter } from './src/users.ts';
import { attachWebSocket } from './src/ws.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.join(__dirname, 'frontend');

const app = express();
const PORT = 3000;
const HOST = '0.0.0.0';

app.use(cors());
app.use(express.json());

// Legacy path alias middleware (preserves /auth/auth/* and /chats/chats/* compatibility)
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
app.use('/auth', authRouter);
app.use('/chats', chatRouter);
app.use(usersRouter);

// Health and API info endpoints
app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok' });
});

app.get('/api', (_req: Request, res: Response) => {
  res.json({ message: 'Добро пожаловать в API чат-сервера Круг' });
});

// Stubbed non-migrated endpoints
app.use('/files', (_req: Request, res: Response) => {
  res.status(501).json({ error: 'Not yet migrated' });
});

app.get('/metrics', (_req: Request, res: Response) => {
  res.status(501).json({ error: 'Not yet migrated' });
});

// Serve original frontend static assets at / and /ui
app.use('/ui', express.static(FRONTEND_DIR));
app.use(express.static(FRONTEND_DIR));

app.get('/ui', (_req: Request, res: Response) => {
  res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
});

app.get('/', (_req: Request, res: Response) => {
  res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
});

const server = http.createServer(app);
attachWebSocket(server);

server.listen(PORT, HOST, () => {
  console.log(`Krug server listening on http://${HOST}:${PORT}`);
});
