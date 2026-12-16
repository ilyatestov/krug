import dns from 'node:dns/promises';
import net from 'node:net';
import { cacheGet, cacheSet } from './cache.ts';
import { nowIso, type LinkPreviewRecord } from './store.ts';
import { isPrivateOrLoopbackIp } from './webhooks.ts';

const PREVIEW_TTL_SECONDS = 6 * 60 * 60;
const PREVIEW_TIMEOUT_MS = 3500;
const PREVIEW_MAX_BYTES = 256 * 1024;
const PREVIEW_URL_RE = /\bhttps?:\/\/[^\s<>\]"']+/i;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata',
  '169.254.169.254',
]);

export function extractFirstHttpUrl(text: string): string | null {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const match = PREVIEW_URL_RE.exec(raw);
  if (!match) return null;
  let candidate = match[0];
  while (/[.,!?:;)\]]$/.test(candidate)) {
    candidate = candidate.slice(0, -1);
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function extractAllHttpUrls(text: string): string[] {
  const raw = String(text || '');
  if (!raw) return [];
  const re = new RegExp(PREVIEW_URL_RE.source, 'gi');
  const seen = new Set<string>();
  const results: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    let candidate = match[0];
    while (/[.,!?:;)\]]$/.test(candidate)) {
      candidate = candidate.slice(0, -1);
    }
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const normalized = parsed.toString();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        results.push(normalized);
      }
    } catch {
      // Skip invalid URL candidate
    }
  }
  return results;
}

export function validatePublicPreviewUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Некорректный URL для предпросмотра');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Разрешены только HTTP и HTTPS ссылки');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL с учетными данными не допускаются');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    (net.isIP(host) !== 0 && isPrivateOrLoopbackIp(host))
  ) {
    throw new Error('Внутренние и локальные адреса запрещены для предпросмотра');
  }
  return parsed;
}

async function defaultLookupIps(hostname: string): Promise<string[]> {
  if (net.isIP(hostname) !== 0) {
    return [hostname];
  }
  const records = await dns.lookup(hostname, { all: true });
  return records.map((r) => r.address);
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

function cleanSnippet(raw: string, maxLen: number): string {
  const withoutTags = decodeHtmlEntities(String(raw || ''))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!withoutTags) return '';
  return withoutTags.length > maxLen ? `${withoutTags.slice(0, maxLen - 1).trimEnd()}…` : withoutTags;
}

function extractMetaAttribute(tag: string, attrName: string): string | null {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const m = re.exec(tag);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? null;
}

function collectMetaTags(html: string): Map<string, string> {
  const metaMap = new Map<string, string>();
  const metaRe = /<meta\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
  let m: RegExpExecArray | null;
  while ((m = metaRe.exec(html)) !== null) {
    const tag = m[0];
    const prop = (extractMetaAttribute(tag, 'property') || extractMetaAttribute(tag, 'name') || '').trim().toLowerCase();
    const content = extractMetaAttribute(tag, 'content');
    if (prop && content && !metaMap.has(prop)) {
      metaMap.set(prop, content);
    }
  }
  return metaMap;
}

export function parseHtmlPreviewMetadata(
  html: string,
  baseUrl: string
): Omit<LinkPreviewRecord, 'fetched_at'> | null {
  const parsedBase = validatePublicPreviewUrl(baseUrl);
  const headHtml = html.slice(0, PREVIEW_MAX_BYTES);
  const metas = collectMetaTags(headHtml);

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(headHtml);
  const rawTitle = metas.get('og:title') || metas.get('twitter:title') || (titleMatch ? titleMatch[1] : '');
  const rawDesc = metas.get('og:description') || metas.get('description') || metas.get('twitter:description') || '';
  const rawSite = metas.get('og:site_name') || parsedBase.hostname;
  const rawImg = metas.get('og:image') || metas.get('twitter:image') || '';

  const title = cleanSnippet(rawTitle, 140);
  const description = cleanSnippet(rawDesc, 260) || null;
  const siteName = cleanSnippet(rawSite, 80) || parsedBase.hostname;

  if (!title && !description) {
    return null;
  }

  let image: string | null = null;
  if (rawImg) {
    try {
      const resolved = new URL(decodeHtmlEntities(rawImg.trim()), parsedBase);
      validatePublicPreviewUrl(resolved.toString());
      image = resolved.toString();
    } catch {
      image = null;
    }
  }

  return {
    url: parsedBase.toString(),
    title: title || siteName,
    description,
    image,
    site_name: siteName,
  };
}

export function getCachedLinkPreview(rawUrl: string): LinkPreviewRecord | null {
  try {
    const parsed = validatePublicPreviewUrl(rawUrl);
    return cacheGet<LinkPreviewRecord>(`linkpreview:${parsed.toString()}`) || null;
  } catch {
    return null;
  }
}

export function setCachedLinkPreview(rawUrl: string, preview: LinkPreviewRecord): void {
  try {
    const parsed = validatePublicPreviewUrl(rawUrl);
    cacheSet(`linkpreview:${parsed.toString()}`, preview, PREVIEW_TTL_SECONDS);
  } catch {
    // Ignore invalid cache key
  }
}

async function readLimitedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    return text.slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface FetchLinkPreviewDeps {
  fetchImpl?: typeof fetch;
  lookupImpl?: (hostname: string) => Promise<string[]>;
}

export async function fetchLinkPreview(
  rawUrl: string,
  deps: FetchLinkPreviewDeps = {}
): Promise<LinkPreviewRecord | null> {
  let parsed: URL;
  try {
    parsed = validatePublicPreviewUrl(rawUrl);
  } catch {
    return null;
  }

  const normalizedUrl = parsed.toString();
  const cacheKey = `linkpreview:${normalizedUrl}`;
  const cached = cacheGet<LinkPreviewRecord>(cacheKey);
  if (cached) return cached;

  const lookupFn = deps.lookupImpl || defaultLookupIps;
  const fetchFn = deps.fetchImpl || fetch;

  try {
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const ips = await lookupFn(host);
    if (!Array.isArray(ips) || ips.length === 0 || ips.some((ip) => isPrivateOrLoopbackIp(ip))) {
      return null;
    }

    const res = await fetchFn(normalizedUrl, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(PREVIEW_TIMEOUT_MS),
      headers: {
        'User-Agent': 'KrugMessengerBot/1.0 (+link-preview)',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
      },
    });
    if (!res.ok) return null;

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
      return null;
    }

    const html = await readLimitedText(res, PREVIEW_MAX_BYTES);
    const meta = parseHtmlPreviewMetadata(html, normalizedUrl);
    if (!meta) return null;

    const preview: LinkPreviewRecord = {
      ...meta,
      fetched_at: nowIso(),
    };
    cacheSet(cacheKey, preview, PREVIEW_TTL_SECONDS);
    return preview;
  } catch {
    return null;
  }
}
