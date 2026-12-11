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
    return `\u0000KRUG_TOK_${idx}\u0000`;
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

  return s.replace(/\u0000KRUG_TOK_(\d+)\u0000/g, (_m, i) => tokens[Number(i)] || '');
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

export function getDraftStorageKey(userId, chatId) {
  return `krug_draft_${userId}_${chatId}`;
}

export function readChatDraft(storage, userId, chatId) {
  if (!storage || !userId || !chatId) return '';
  try {
    return storage.getItem(getDraftStorageKey(userId, chatId)) || '';
  } catch {
    return '';
  }
}

export function writeChatDraft(storage, userId, chatId, text) {
  if (!storage || !userId || !chatId) return;
  const key = getDraftStorageKey(userId, chatId);
  const val = String(text ?? '');
  try {
    if (!val.trim()) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, val);
    }
  } catch {}
}

export function getOfflineQueueStorageKey(userId) {
  return `krug_offline_queue_${userId}`;
}

export function readOfflineQueue(storage, userId) {
  if (!storage || !userId) return [];
  try {
    const raw = storage.getItem(getOfflineQueueStorageKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item) =>
        item &&
        typeof item === 'object' &&
        Number.isFinite(Number(item.chatId)) &&
        item.payload &&
        typeof item.payload.body === 'string'
    );
  } catch {
    return [];
  }
}

export function writeOfflineQueue(storage, userId, items) {
  if (!storage || !userId) return;
  const key = getOfflineQueueStorageKey(userId);
  try {
    const normalized = Array.isArray(items) ? items.slice(-100) : [];
    if (normalized.length === 0) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, JSON.stringify(normalized));
    }
  } catch {}
}

export function enqueueOfflineMessage(storage, userId, chatId, payload) {
  if (!storage || !userId || !chatId || !payload) return [];
  const queue = readOfflineQueue(storage, userId);
  const item = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    chatId: Number(chatId),
    payload,
    createdAt: new Date().toISOString(),
  };
  queue.push(item);
  writeOfflineQueue(storage, userId, queue);
  return readOfflineQueue(storage, userId);
}

export function removeOfflineMessagesByIds(storage, userId, ids) {
  if (!storage || !userId) return [];
  const idSet = new Set(Array.isArray(ids) ? ids : []);
  const next = readOfflineQueue(storage, userId).filter((item) => !idSet.has(item.id));
  writeOfflineQueue(storage, userId, next);
  return next;
}

export const DEFAULT_MESSAGE_WINDOW = 80;

export function computeMessageWindow(totalCount, endIndex = null, windowSize = DEFAULT_MESSAGE_WINDOW) {
  const total = Math.max(0, Math.floor(Number(totalCount) || 0));
  const size = Math.max(1, Math.floor(Number(windowSize) || DEFAULT_MESSAGE_WINDOW));
  if (total === 0) {
    return { start: 0, end: 0, total: 0, hiddenBefore: 0, hiddenAfter: 0 };
  }
  const minEnd = Math.min(size, total);
  const clampedEnd =
    endIndex === null || endIndex === undefined
      ? total
      : Math.min(total, Math.max(minEnd, Math.floor(Number(endIndex) || total)));
  const start = Math.max(0, clampedEnd - size);
  return {
    start,
    end: clampedEnd,
    total,
    hiddenBefore: start,
    hiddenAfter: Math.max(0, total - clampedEnd),
  };
}
