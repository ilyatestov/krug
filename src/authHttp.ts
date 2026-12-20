import { type Request, type Response } from 'express';
import {
  isAllowedOrigin,
  isHttpsRequest,
  parseAllowedOriginsEnv,
  resolveClientIp,
} from './proxy.ts';

const rawSessionTtlMinutes = Number(process.env.KRUG_JWT_EXPIRE_MINUTES);
export const SESSION_TTL_MINUTES =
  Number.isFinite(rawSessionTtlMinutes) && rawSessionTtlMinutes >= 1 ? rawSessionTtlMinutes : 30;
export const COOKIE_NAME = 'krug_session';

export interface AuthenticatedRequest extends Request {
  userId?: number;
  bearerToken?: string;
  authSource?: 'bearer' | 'cookie';
}

export function getClientIp(req: Request): string {
  const trustProxy = req.app?.get ? (req.app.get('trust proxy') as boolean | number | string) : false;
  return resolveClientIp(req, trustProxy);
}

export function isSafeSessionToken(token: string): boolean {
  return token.length > 0 && token.length <= 4096 && !/[\r\n\0]/.test(token);
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (!k || v.length > 4096) continue;
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  const trustProxy = req.app?.get ? (req.app.get('trust proxy') as boolean | number | string) : true;
  const isHttps = isHttpsRequest(req, trustProxy || true);
  const maxAge = SESSION_TTL_MINUTES * 60;
  const parts = [`${COOKIE_NAME}=${encodeURIComponent(token)}`, 'HttpOnly', 'Path=/', `Max-Age=${maxAge}`];
  if (isHttps) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const trustProxy = req.app?.get ? (req.app.get('trust proxy') as boolean | number | string) : true;
  const isHttps = isHttpsRequest(req, trustProxy || true);
  const parts = [`${COOKIE_NAME}=`, 'HttpOnly', 'Path=/', 'Max-Age=0'];
  if (isHttps) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function isSameOriginMutationAllowed(req: Request): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
  const origin = req.headers.origin;
  const allowedOrigins = parseAllowedOriginsEnv(process.env['KRUG_ALLOWED_ORIGINS']);
  if (origin) {
    return isAllowedOrigin(origin, req.headers, allowedOrigins);
  }
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') return true;
  return false;
}
