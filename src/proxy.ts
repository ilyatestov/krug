import net from 'node:net';
import zlib from 'node:zlib';
import type { NextFunction, Request, Response } from 'express';

export type TrustProxySetting = boolean | number | string;

export interface ProxyRequestLike {
  ip?: string;
  secure?: boolean;
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string | null };
}

function headerFirst(headers: Record<string, string | string[] | undefined>, name: string): string {
  const val = headers[name.toLowerCase()];
  if (Array.isArray(val)) return String(val[0] || '').trim();
  return String(val || '').trim();
}

export function parseTrustProxySetting(raw: string | undefined): TrustProxySetting {
  const val = String(raw || '').trim();
  if (!val || val === '0' || val.toLowerCase() === 'false') return false;
  if (val.toLowerCase() === 'true') return 1;
  if (/^\d+$/.test(val)) return Number(val);
  return val;
}

export function isTrustProxyEnabled(setting: TrustProxySetting): boolean {
  if (typeof setting === 'boolean') return setting;
  if (typeof setting === 'number') return setting > 0;
  return setting.trim().length > 0 && setting !== '0' && setting.toLowerCase() !== 'false';
}

function normalizeCandidateIp(raw: string): string {
  let cleaned = raw.trim().replace(/^"+|"+$/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('[') && cleaned.includes(']')) {
    cleaned = cleaned.slice(1, cleaned.indexOf(']'));
  } else if (cleaned.includes(':') && cleaned.indexOf('.') !== -1) {
    // Strip IPv4 port e.g. 198.51.100.10:54321
    cleaned = cleaned.slice(0, cleaned.lastIndexOf(':'));
  }
  if (cleaned.startsWith('::ffff:')) {
    cleaned = cleaned.slice(7);
  }
  return net.isIP(cleaned) ? cleaned : '';
}

function parseForwardedForHeader(raw: string): string {
  if (!raw) return '';
  const match = /(?:^|[;,]\s*)for=([^;,\s]+)/i.exec(raw);
  return match ? normalizeCandidateIp(match[1]) : '';
}

export function resolveClientIp(req: ProxyRequestLike, trustProxy: TrustProxySetting): string {
  const fallback = normalizeCandidateIp(req.ip || req.socket?.remoteAddress || '') || req.ip || req.socket?.remoteAddress || 'unknown';
  if (!isTrustProxyEnabled(trustProxy)) {
    return fallback;
  }

  const cfIp = normalizeCandidateIp(headerFirst(req.headers, 'cf-connecting-ip'));
  if (cfIp) return cfIp;

  const trueClientIp = normalizeCandidateIp(headerFirst(req.headers, 'true-client-ip'));
  if (trueClientIp) return trueClientIp;

  const forwardedIp = parseForwardedForHeader(headerFirst(req.headers, 'forwarded'));
  if (forwardedIp) return forwardedIp;

  const xff = headerFirst(req.headers, 'x-forwarded-for');
  if (xff) {
    for (const part of xff.split(',')) {
      const candidate = normalizeCandidateIp(part);
      if (candidate) return candidate;
    }
  }

  const xRealIp = normalizeCandidateIp(headerFirst(req.headers, 'x-real-ip'));
  if (xRealIp) return xRealIp;

  return fallback;
}

export function isHttpsRequest(req: ProxyRequestLike, trustProxy: TrustProxySetting = true): boolean {
  if (req.secure) return true;
  if (!isTrustProxyEnabled(trustProxy)) return false;

  const xfProto = headerFirst(req.headers, 'x-forwarded-proto').split(',')[0].trim().toLowerCase();
  if (xfProto === 'https') return true;

  const cfVisitor = headerFirst(req.headers, 'cf-visitor');
  if (cfVisitor) {
    try {
      const parsed = JSON.parse(cfVisitor) as { scheme?: string };
      if (String(parsed?.scheme || '').toLowerCase() === 'https') return true;
    } catch {
      // Ignore malformed CF-Visitor header
    }
  }

  const forwarded = headerFirst(req.headers, 'forwarded').toLowerCase();
  if (/(?:^|[;,\s])proto=https\b/.test(forwarded)) return true;

  if (headerFirst(req.headers, 'x-forwarded-ssl').toLowerCase() === 'on') return true;
  return false;
}

export function parseAllowedOriginsEnv(raw: string | undefined): string[] {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\//i.test(s));
}

function matchesOriginPattern(originUrl: URL, pattern: string): boolean {
  if (pattern === originUrl.origin) return true;
  if (!pattern.includes('*')) return false;
  try {
    const schemeMatch = /^(https?):\/\/\*\.(.+)$/i.exec(pattern);
    if (!schemeMatch) return false;
    const expectedProto = `${schemeMatch[1].toLowerCase()}:`;
    const baseDomain = schemeMatch[2].toLowerCase().replace(/\/+$/, '');
    if (originUrl.protocol !== expectedProto) return false;
    const host = originUrl.host.toLowerCase();
    return host.endsWith(`.${baseDomain}`) && host.length > baseDomain.length + 1;
  } catch {
    return false;
  }
}

export function isAllowedOrigin(
  origin: string | undefined,
  headers: Record<string, string | string[] | undefined>,
  allowedOrigins: string[]
): boolean {
  if (!origin) return false;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }

  if (allowedOrigins.length > 0) {
    return allowedOrigins.some((pattern) => matchesOriginPattern(parsedOrigin, pattern));
  }

  const candidateHosts = [
    headerFirst(headers, 'x-forwarded-host'),
    headerFirst(headers, 'host'),
  ]
    .flatMap((v) => v.split(','))
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);

  if (candidateHosts.length === 0) return false;
  const originHost = parsedOrigin.host.toLowerCase();
  return candidateHosts.includes(originHost);
}

const COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(?:text\/|application\/(?:json|javascript|ecmascript|xml|yaml|x-yaml)|image\/svg\+xml)/i;

export function selectResponseCompression(
  acceptEncodingHeader: string | undefined,
  reqPath: string,
  contentType: string | undefined,
  cacheControl: string | undefined,
  bodyBytes: number
): 'br' | 'gzip' | null {
  if (bodyBytes < 1024) return null;
  if (reqPath === '/events' || reqPath.startsWith('/files/')) return null;
  if (cacheControl && /\bno-transform\b/i.test(cacheControl)) return null;
  if (!contentType || !COMPRESSIBLE_CONTENT_TYPE_RE.test(contentType.trim())) return null;
  const ae = String(acceptEncodingHeader || '').toLowerCase();
  if (!ae) return null;
  if (/\bgzip\b/.test(ae)) return 'gzip';
  if (/\bbr\b/.test(ae)) return 'br';
  return null;
}

export const MAX_COMPRESS_BUFFER_BYTES = 4 * 1024 * 1024;

export function createCompressionMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === 'HEAD' || req.path === '/events' || req.path.startsWith('/files/')) {
      next();
      return;
    }

    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (!/\b(?:gzip|br)\b/i.test(acceptEncoding)) {
      next();
      return;
    }

    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    const chunks: Buffer[] = [];
    let bufferedBytes = 0;
    let streamingPassthrough = false;

    const flushRaw = () => {
      if (chunks.length > 0) {
        for (const chunk of chunks) {
          origWrite(chunk);
        }
        chunks.length = 0;
        bufferedBytes = 0;
      }
    };

    const appendVary = () => {
      const prev = res.getHeader('Vary');
      if (!prev) {
        res.setHeader('Vary', 'Accept-Encoding');
      } else if (!String(prev).toLowerCase().includes('accept-encoding')) {
        res.setHeader('Vary', `${prev}, Accept-Encoding`);
      }
    };

    res.write = ((chunk: unknown, encodingOrCb?: unknown, cb?: unknown) => {
      const contentType = String(res.getHeader('Content-Type') || '');
      if (streamingPassthrough || contentType.includes('text/event-stream') || res.getHeader('Content-Encoding')) {
        streamingPassthrough = true;
        flushRaw();
        return origWrite(chunk as never, encodingOrCb as never, cb as never);
      }
      if (chunk !== undefined && chunk !== null) {
        const enc = typeof encodingOrCb === 'string' ? (encodingOrCb as BufferEncoding) : 'utf-8';
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), enc);
        if (bufferedBytes + buf.length > MAX_COMPRESS_BUFFER_BYTES) {
          streamingPassthrough = true;
          flushRaw();
          return origWrite(buf, cb as never);
        }
        chunks.push(buf);
        bufferedBytes += buf.length;
      }
      if (typeof encodingOrCb === 'function') (encodingOrCb as () => void)();
      else if (typeof cb === 'function') (cb as () => void)();
      return true;
    }) as Response['write'];

    res.end = ((chunk?: unknown, encodingOrCb?: unknown, cb?: unknown) => {
      if (streamingPassthrough) {
        return origEnd(chunk as never, encodingOrCb as never, cb as never);
      }

      if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
        const enc = typeof encodingOrCb === 'string' ? (encodingOrCb as BufferEncoding) : 'utf-8';
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), enc);
        if (bufferedBytes + buf.length > MAX_COMPRESS_BUFFER_BYTES) {
          streamingPassthrough = true;
          flushRaw();
          return origEnd(buf as never, cb as never);
        }
        chunks.push(buf);
        bufferedBytes += buf.length;
      }

      const rawBody = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      const contentType = String(res.getHeader('Content-Type') || '');
      const cacheControl = String(res.getHeader('Cache-Control') || '');
      const alreadyEncoded = Boolean(res.getHeader('Content-Encoding'));
      const codec = alreadyEncoded
        ? null
        : selectResponseCompression(acceptEncoding, req.path, contentType, cacheControl, rawBody.length);

      const finishEnd = () => {
        const doneCb =
          typeof chunk === 'function'
            ? (chunk as () => void)
            : typeof encodingOrCb === 'function'
              ? (encodingOrCb as () => void)
              : typeof cb === 'function'
                ? (cb as () => void)
                : undefined;
        return doneCb ? (origEnd as (callback?: () => void) => Response)(doneCb) : origEnd();
      };

      if (!codec || res.headersSent) {
        if (rawBody.length > 0) origWrite(rawBody);
        return finishEnd();
      }

      try {
        const compressed = codec === 'br' ? zlib.brotliCompressSync(rawBody) : zlib.gzipSync(rawBody);
        if (compressed.length < rawBody.length) {
          res.removeHeader('Content-Length');
          res.setHeader('Content-Encoding', codec);
          res.setHeader('Content-Length', String(compressed.length));
          appendVary();
          origWrite(compressed);
          return finishEnd();
        }
      } catch {
        // Fallback to uncompressed payload
      }

      if (rawBody.length > 0) origWrite(rawBody);
      return finishEnd();
    }) as Response['end'];

    next();
  };
}
