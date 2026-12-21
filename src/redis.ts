import net from 'node:net';

export type RedisValue = string | number | null | RedisValue[];

function encodeResp(args: Array<string | number>): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const s = String(arg);
    parts.push(`$${Buffer.byteLength(s, 'utf-8')}\r\n${s}\r\n`);
  }
  return Buffer.from(parts.join(''), 'utf-8');
}

function parseRespFromBuffer(buf: Buffer): { value: RedisValue; bytesConsumed: number } | null {
  if (buf.length < 3) return null;
  const prefix = String.fromCharCode(buf[0]);
  const lineEnd = buf.indexOf('\r\n');
  if (lineEnd === -1) return null;

  if (prefix === '+' || prefix === '-') {
    const text = buf.subarray(1, lineEnd).toString('utf-8');
    if (prefix === '-') {
      return { value: new Error(text) as unknown as RedisValue, bytesConsumed: lineEnd + 2 };
    }
    return { value: text, bytesConsumed: lineEnd + 2 };
  }

  if (prefix === ':') {
    const n = Number(buf.subarray(1, lineEnd).toString('utf-8'));
    return { value: n, bytesConsumed: lineEnd + 2 };
  }

  if (prefix === '$') {
    const len = Number(buf.subarray(1, lineEnd).toString('utf-8'));
    if (len === -1) {
      return { value: null, bytesConsumed: lineEnd + 2 };
    }
    const start = lineEnd + 2;
    const end = start + len;
    if (buf.length < end + 2) return null;
    const str = buf.subarray(start, end).toString('utf-8');
    return { value: str, bytesConsumed: end + 2 };
  }

  if (prefix === '*') {
    const count = Number(buf.subarray(1, lineEnd).toString('utf-8'));
    if (count === -1) return { value: null, bytesConsumed: lineEnd + 2 };
    let offset = lineEnd + 2;
    const items: RedisValue[] = [];
    for (let i = 0; i < count; i++) {
      const sub = parseRespFromBuffer(buf.subarray(offset));
      if (!sub) return null;
      items.push(sub.value);
      offset += sub.bytesConsumed;
    }
    return { value: items, bytesConsumed: offset };
  }

  return null;
}

export interface ParsedRedisUrl {
  host: string;
  port: number;
  password?: string;
  db?: number;
}

export function parseRedisUrl(rawUrl: string): ParsedRedisUrl | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') return null;
    const host = u.hostname || '127.0.0.1';
    const port = u.port ? Number(u.port) : 6379;
    const password = u.password ? decodeURIComponent(u.password) : undefined;
    const dbMatch = u.pathname.match(/^\/(\d+)/);
    const db = dbMatch ? Number(dbMatch[1]) : undefined;
    return { host, port, password, db };
  } catch {
    return null;
  }
}

interface PendingCommand {
  resolve: (val: RedisValue) => void;
  reject: (err: Error) => void;
}

export class RedisRespClient {
  private readonly target: ParsedRedisUrl;
  private socket: net.Socket | null = null;
  private connecting: Promise<void> | null = null;
  private rxBuf: Buffer = Buffer.alloc(0);
  private pending: PendingCommand[] = [];

  private subSocket: net.Socket | null = null;
  private subConnecting: Promise<void> | null = null;
  private subBuf: Buffer = Buffer.alloc(0);
  private subHandlers = new Map<string, Set<(message: string, channel: string) => void>>();
  private subReconnectTimer: NodeJS.Timeout | null = null;
  private subReconnectAttempt = 0;
  private closedManually = false;
  public connected = false;
  public subConnected = false;

  constructor(redisUrl: string) {
    const parsed = parseRedisUrl(redisUrl);
    if (!parsed) {
      throw new Error(`Invalid Redis URL: ${redisUrl}`);
    }
    this.target = parsed;
  }

  private getReconnectBaseMs(): number {
    const raw = Number(process.env['KRUG_REDIS_RECONNECT_MS'] || 250);
    return Number.isFinite(raw) && raw > 0 ? raw : 250;
  }

  private getConnectTimeoutMs(): number {
    const raw = Number(process.env['KRUG_REDIS_CONNECT_TIMEOUT_MS'] || 3000);
    return Number.isFinite(raw) && raw > 0 ? raw : 3000;
  }

  private async ensureSocket(): Promise<net.Socket> {
    if (this.closedManually) {
      throw new Error('Redis client closed');
    }
    if (this.socket && !this.socket.destroyed && this.connected) {
      return this.socket;
    }
    if (this.connecting) {
      await this.connecting;
      if (this.socket && !this.socket.destroyed) return this.socket;
    }

    this.connecting = new Promise<void>((resolve, reject) => {
      let settled = false;
      const sock = net.createConnection({ host: this.target.host, port: this.target.port });
      const connectTimeoutMs = this.getConnectTimeoutMs();
      sock.setTimeout(connectTimeoutMs);
      sock.once('timeout', () => {
        const timeoutErr = new Error(`Redis connect timeout after ${connectTimeoutMs}ms`);
        this.connected = false;
        sock.destroy(timeoutErr);
        if (!settled) {
          settled = true;
          reject(timeoutErr);
        }
      });
      sock.once('connect', async () => {
        this.socket = sock;
        this.connected = true;
        try {
          if (this.target.password) {
            await this.sendRaw(sock, ['AUTH', this.target.password]);
          }
          if (this.target.db && this.target.db > 0) {
            await this.sendRaw(sock, ['SELECT', this.target.db]);
          }
          sock.setTimeout(0);
          settled = true;
          resolve();
        } catch (err) {
          this.connected = false;
          sock.destroy();
          settled = true;
          reject(err instanceof Error ? err : new Error('Redis auth failed'));
        }
      });

      sock.on('data', (chunk: Buffer | string) => {
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        this.rxBuf = Buffer.concat([this.rxBuf, bufChunk]);
        while (this.rxBuf.length > 0 && this.pending.length > 0) {
          const parsed = parseRespFromBuffer(this.rxBuf);
          if (!parsed) break;
          this.rxBuf = this.rxBuf.subarray(parsed.bytesConsumed);
          const next = this.pending.shift();
          if (next) {
            if (parsed.value instanceof Error) {
              next.reject(parsed.value);
            } else {
              next.resolve(parsed.value);
            }
          }
        }
      });

      sock.on('error', (err) => {
        this.connected = false;
        while (this.pending.length > 0) {
          this.pending.shift()?.reject(err);
        }
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      sock.on('close', () => {
        this.connected = false;
        if (this.socket === sock) {
          this.socket = null;
        }
        this.rxBuf = Buffer.alloc(0);
        while (this.pending.length > 0) {
          this.pending.shift()?.reject(new Error('Redis connection closed'));
        }
        if (!settled) {
          settled = true;
          reject(new Error('Redis connection closed'));
        }
      });
    });

    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
    return this.socket!;
  }

  private sendRaw(sock: net.Socket, args: Array<string | number>): Promise<RedisValue> {
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      sock.write(encodeResp(args));
    });
  }

  private scheduleSubReconnect(): void {
    if (this.closedManually || this.subHandlers.size === 0 || this.subReconnectTimer) {
      return;
    }
    const baseMs = this.getReconnectBaseMs();
    const delayMs = Math.min(15000, baseMs * Math.pow(2, this.subReconnectAttempt));
    this.subReconnectAttempt += 1;
    this.subReconnectTimer = setTimeout(() => {
      this.subReconnectTimer = null;
      if (this.closedManually || this.subHandlers.size === 0) return;
      void this.connectSubSocket(Array.from(this.subHandlers.keys())).catch(() => {
        this.scheduleSubReconnect();
      });
    }, delayMs);
    this.subReconnectTimer.unref();
  }

  private connectSubSocket(channels: string[]): Promise<void> {
    if (this.closedManually) {
      return Promise.reject(new Error('Redis client closed'));
    }
    if (this.subSocket && !this.subSocket.destroyed) {
      if (channels.length > 0) {
        this.subSocket.write(encodeResp(['SUBSCRIBE', ...channels]));
      }
      return Promise.resolve();
    }
    if (this.subConnecting) {
      return this.subConnecting.then(() => {
        if (this.subSocket && !this.subSocket.destroyed && channels.length > 0) {
          this.subSocket.write(encodeResp(['SUBSCRIBE', ...channels]));
        }
      });
    }

    this.subConnecting = new Promise<void>((resolve, reject) => {
      let settled = false;
      const sock = net.createConnection({ host: this.target.host, port: this.target.port });
      const connectTimeoutMs = this.getConnectTimeoutMs();
      sock.setTimeout(connectTimeoutMs);
      sock.once('timeout', () => {
        const timeoutErr = new Error(`Redis Pub/Sub connect timeout after ${connectTimeoutMs}ms`);
        this.subConnected = false;
        sock.destroy(timeoutErr);
        if (!settled) {
          settled = true;
          reject(timeoutErr);
        }
      });
      sock.once('connect', () => {
        sock.setTimeout(0);
        this.subSocket = sock;
        this.subConnected = true;
        this.subBuf = Buffer.alloc(0);
        this.subReconnectAttempt = 0;
        if (this.target.password) {
          sock.write(encodeResp(['AUTH', this.target.password]));
        }
        if (this.target.db && this.target.db > 0) {
          sock.write(encodeResp(['SELECT', this.target.db]));
        }
        const activeChannels = channels.length > 0 ? channels : Array.from(this.subHandlers.keys());
        if (activeChannels.length > 0) {
          sock.write(encodeResp(['SUBSCRIBE', ...activeChannels]));
        }
        settled = true;
        resolve();
      });
      sock.on('data', (chunk: Buffer | string) => {
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        this.subBuf = Buffer.concat([this.subBuf, bufChunk]);
        while (this.subBuf.length > 0) {
          const parsed = parseRespFromBuffer(this.subBuf);
          if (!parsed) break;
          this.subBuf = this.subBuf.subarray(parsed.bytesConsumed);
          if (Array.isArray(parsed.value) && parsed.value[0] === 'message') {
            const ch = String(parsed.value[1] || '');
            const payload = String(parsed.value[2] || '');
            const handlers = this.subHandlers.get(ch);
            if (handlers) {
              for (const h of handlers) h(payload, ch);
            }
          }
        }
      });
      sock.on('error', (err) => {
        this.subConnected = false;
        if (this.subSocket === sock) {
          this.subSocket = null;
        }
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      sock.on('close', () => {
        this.subConnected = false;
        if (this.subSocket === sock) {
          this.subSocket = null;
        }
        this.subBuf = Buffer.alloc(0);
        if (!settled) {
          settled = true;
          reject(new Error('Redis subSocket closed'));
        }
        this.scheduleSubReconnect();
      });
    });

    return this.subConnecting.finally(() => {
      this.subConnecting = null;
    });
  }

  async command(args: Array<string | number>): Promise<RedisValue> {
    const sock = await this.ensureSocket();
    return this.sendRaw(sock, args);
  }

  async ping(): Promise<boolean> {
    const res = await this.command(['PING']);
    return res === 'PONG';
  }

  async get(key: string): Promise<string | null> {
    const res = await this.command(['GET', key]);
    return typeof res === 'string' ? res : null;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<string> {
    const args: Array<string | number> = ['SET', key, value];
    if (ttlSeconds && ttlSeconds > 0) {
      args.push('EX', Math.max(1, Math.floor(ttlSeconds)));
    }
    const res = await this.command(args);
    return typeof res === 'string' ? res : 'OK';
  }

  async del(key: string): Promise<number> {
    const res = await this.command(['DEL', key]);
    return typeof res === 'number' ? res : 0;
  }

  async incr(key: string, ttlSeconds?: number): Promise<number> {
    const res = await this.command(['INCR', key]);
    const count = typeof res === 'number' ? res : 1;
    if (count === 1 && ttlSeconds && ttlSeconds > 0) {
      await this.command(['EXPIRE', key, Math.max(1, Math.floor(ttlSeconds))]);
    }
    return count;
  }

  async publish(channel: string, message: string): Promise<number> {
    const res = await this.command(['PUBLISH', channel, message]);
    return typeof res === 'number' ? res : 0;
  }

  async subscribe(channel: string, handler: (message: string, channel: string) => void): Promise<void> {
    let set = this.subHandlers.get(channel);
    if (!set) {
      set = new Set();
      this.subHandlers.set(channel, set);
    }
    set.add(handler);
    await this.connectSubSocket([channel]);
  }

  close(): void {
    this.closedManually = true;
    this.connected = false;
    this.subConnected = false;
    if (this.subReconnectTimer) {
      clearTimeout(this.subReconnectTimer);
      this.subReconnectTimer = null;
    }
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
    if (this.subSocket && !this.subSocket.destroyed) this.subSocket.destroy();
    this.socket = null;
    this.subSocket = null;
  }
}
