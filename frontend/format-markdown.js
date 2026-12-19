const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:']);

export function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function unescapeBasicEntities(escaped) {
  return escaped
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

export function isSafeHttpUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    return SAFE_URL_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

function renderInlineMarkdown(rawLine) {
  const tokens = [];
  const stash = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\uE000KRUG_TOK_${idx}\uE000`;
  };

  let s = escapeHtml(rawLine);

  // 1. Inline code spans first so inner content stays untouched
  s = s.replace(/`([^`\n]+)`/g, (_m, code) => stash(`<code>${code}</code>`));

  // 2. Markdown links [label](url)
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, escapedHref) => {
    const decodedHref = unescapeBasicEntities(escapedHref);
    if (!isSafeHttpUrl(decodedHref)) {
      return `${label} (${escapedHref})`;
    }
    return stash(
      `<a class="md-link" href="${escapeHtml(decodedHref)}" target="_blank" rel="noopener noreferrer">${label}</a>`
    );
  });

  // 3. Bare http/https URLs
  s = s.replace(/\b(https?:\/\/[^\s<]+)/g, (match) => {
    let urlPart = match;
    let trailing = '';
    while (/[.,!?:;)]$/.test(urlPart)) {
      trailing = urlPart.slice(-1) + trailing;
      urlPart = urlPart.slice(0, -1);
    }
    const decoded = unescapeBasicEntities(urlPart);
    if (!isSafeHttpUrl(decoded)) return match;
    return `${stash(
      `<a class="md-link" href="${escapeHtml(decoded)}" target="_blank" rel="noopener noreferrer">${escapeHtml(decoded)}</a>`
    )}${trailing}`;
  });

  // 4. Bold **text** and italic *text*
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

  // 5. @username mentions (safe because code spans and URLs are already stashed)
  s = s.replace(/(^|[\s(>])@([A-Za-z0-9_.-]{2,32})\b/g, '$1<span class="md-mention">@$2</span>');

  return s.replace(/\uE000KRUG_TOK_(\d+)\uE000/g, (_m, i) => tokens[Number(i)] || '');
}

function renderTextBlockHtml(blockText) {
  const lines = blockText.split(/\r?\n/);
  const out = [];
  let listKind = null;
  let listItems = [];

  const flushList = () => {
    if (!listKind || listItems.length === 0) return;
    out.push(`<${listKind} class="md-list">${listItems.join('')}</${listKind}>`);
    listKind = null;
    listItems = [];
  };

  const pendingParagraph = [];
  const flushParagraph = () => {
    if (pendingParagraph.length === 0) return;
    out.push(pendingParagraph.map((line) => renderInlineMarkdown(line)).join('<br>'));
    pendingParagraph.length = 0;
  };

  for (const line of lines) {
    const ulMatch = /^\s*[-*]\s+(.+)$/.exec(line);
    const olMatch = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (ulMatch) {
      flushParagraph();
      if (listKind && listKind !== 'ul') flushList();
      listKind = 'ul';
      listItems.push(`<li>${renderInlineMarkdown(ulMatch[1])}</li>`);
    } else if (olMatch) {
      flushParagraph();
      if (listKind && listKind !== 'ol') flushList();
      listKind = 'ol';
      listItems.push(`<li>${renderInlineMarkdown(olMatch[1])}</li>`);
    } else {
      flushList();
      pendingParagraph.push(line);
    }
  }
  flushList();
  flushParagraph();
  return out.join('<br>');
}

export function renderSafeMarkdownHtml(rawText) {
  const source = String(rawText ?? '');
  if (!source) return '';

  const fenceRe = /```(?:[A-Za-z0-9_+-]+)?\r?\n?([\s\S]*?)```/g;
  const parts = [];
  let lastIdx = 0;
  let match;

  while ((match = fenceRe.exec(source)) !== null) {
    if (match.index > lastIdx) {
      const textChunk = source.slice(lastIdx, match.index).replace(/\n+$/, '');
      if (textChunk) {
        parts.push(renderTextBlockHtml(textChunk));
      }
    }
    const codeContent = escapeHtml(match[1].replace(/\r?\n$/, ''));
    parts.push(`<pre class="md-pre"><code>${codeContent}</code></pre>`);
    lastIdx = fenceRe.lastIndex;
  }

  if (lastIdx < source.length) {
    const tail = source.slice(lastIdx).replace(/^\r?\n/, '');
    if (tail) {
      parts.push(renderTextBlockHtml(tail));
    }
  }

  return parts.join('');
}

export function getFilePreviewKind(mimeType, filename) {
  const mime = String(mimeType || '').toLowerCase();
  const name = String(filename || '').toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/.test(name)) return 'image';
  if (mime.startsWith('audio/') || /\.(mp3|wav|ogg|m4a)$/.test(name)) return 'audio';
  if (mime.startsWith('video/') || /\.(mp4|webm)$/.test(name)) return 'video';
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (mime.startsWith('text/') || /\.(txt|md|csv|json|log)$/.test(name)) return 'text';
  return 'binary';
}

export function formatBytes(bytes) {
  const num = Number(bytes || 0);
  if (!Number.isFinite(num) || num <= 0) return '1 КБ';
  if (num < 1024) return `${num} Б`;
  if (num < 1024 * 1024) return `${Math.max(1, Math.round(num / 1024))} КБ`;
  return `${(num / (1024 * 1024)).toFixed(1)} МБ`;
}

export function extractFirstUrl(text) {
  const raw = String(text || '');
  const m = /\bhttps?:\/\/[^\s<>\]"']+/i.exec(raw);
  if (!m) return null;
  let candidate = m[0];
  while (/[.,!?:;)\]]$/.test(candidate)) {
    candidate = candidate.slice(0, -1);
  }
  return isSafeHttpUrl(candidate) ? candidate : null;
}

export function extractUrlsFromText(text) {
  const raw = String(text || '');
  const re = /\bhttps?:\/\/[^\s<>\]"']+/gi;
  const seen = new Set();
  const out = [];
  let m;
  while ((m = re.exec(raw)) !== null) {
    let candidate = m[0];
    while (/[.,!?:;)\]]$/.test(candidate)) {
      candidate = candidate.slice(0, -1);
    }
    if (isSafeHttpUrl(candidate) && !seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  }
  return out;
}

export function buildSearchSnippet(body, query, maxLen = 140) {
  const text = String(body ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= maxLen) return text;
  const q = String(query || '').trim().toLowerCase();
  if (!q) return `${text.slice(0, maxLen - 1)}…`;
  const idx = text.toLowerCase().indexOf(q);
  if (idx < 0) return `${text.slice(0, maxLen - 1)}…`;
  const half = Math.floor((maxLen - q.length) / 2);
  const start = Math.max(0, idx - half);
  const end = Math.min(text.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}
