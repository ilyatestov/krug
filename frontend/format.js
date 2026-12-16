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

  // 5. @username mentions (safe because code spans and URLs are already stashed)
  s = s.replace(/(^|[\s(>])@([A-Za-z0-9_.-]{2,32})\b/g, '$1<span class="md-mention">@$2</span>');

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

export const QUICK_REACTIONS = ['👍', '❤️', '🔥', '🎉', '👀', '🚀'];

export function getAvatarInitials(label) {
  const cleaned = String(label || '')
    .replace(/^[@#]+/, '')
    .trim();
  if (!cleaned) return 'К';
  const words = cleaned.split(/[\s._-]+/).filter(Boolean);
  if (words.length >= 2) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

export function getAvatarTone(seed) {
  const str = String(seed ?? '');
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 6;
}

export function getMessageDateKey(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatDayLabel(iso, now = new Date()) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const key = getMessageDateKey(d);
  const todayKey = getMessageDateKey(now);
  if (key === todayKey) return 'Сегодня';
  const yesterday = new Date(now.getTime());
  yesterday.setDate(now.getDate() - 1);
  if (key === getMessageDateKey(yesterday)) return 'Вчера';
  const opts =
    d.getFullYear() === now.getFullYear()
      ? { day: 'numeric', month: 'long' }
      : { day: 'numeric', month: 'long', year: 'numeric' };
  return d.toLocaleDateString('ru-RU', opts);
}

export function applyMarkdownFormat(text, selStart = 0, selEnd = 0, kind = 'bold') {
  const src = String(text ?? '');
  const start = Math.max(0, Math.min(src.length, Number(selStart) || 0));
  const end = Math.max(start, Math.min(src.length, Number(selEnd) || start));
  const selected = src.slice(start, end);
  const before = src.slice(0, start);
  const after = src.slice(end);

  const wrap = (prefix, suffix, placeholder) => {
    const inner = selected || placeholder;
    const inserted = `${prefix}${inner}${suffix}`;
    return {
      value: `${before}${inserted}${after}`,
      selectionStart: start + prefix.length,
      selectionEnd: start + prefix.length + inner.length,
    };
  };

  if (kind === 'bold') return wrap('**', '**', 'текст');
  if (kind === 'italic') return wrap('*', '*', 'текст');
  if (kind === 'code') return wrap('`', '`', 'код');
  if (kind === 'codeblock') {
    const nlBefore = before && !before.endsWith('\n') ? '\n' : '';
    const nlAfter = after && !after.startsWith('\n') ? '\n' : '';
    return wrap(`${nlBefore}\`\`\`\n`, `\n\`\`\`${nlAfter}`, 'код');
  }
  if (kind === 'list') {
    const lineStart = before.lastIndexOf('\n') + 1;
    const prefix = before.slice(lineStart);
    const body = selected || 'пункт списка';
    const formatted = body
      .split(/\r?\n/)
      .map((line) => (line.startsWith('- ') ? line : `- ${line}`))
      .join('\n');
    const needNewline = prefix.length > 0 && start === end ? '\n' : '';
    const value = `${before}${needNewline}${formatted}${after}`;
    const caret = before.length + needNewline.length + formatted.length;
    return { value, selectionStart: caret, selectionEnd: caret };
  }
  return { value: src, selectionStart: start, selectionEnd: end };
}

export function filterChatsLocally(items, query) {
  const list = Array.isArray(items) ? items : [];
  const q = String(query || '').trim().toLowerCase();
  if (!q) return list;
  return list.filter((item) => {
    const c = item && item.chat ? item.chat : item;
    if (!c) return false;
    const title = String(c.title || '').toLowerCase();
    const topic = String(c.topic || '').toLowerCase();
    const kind = String(c.kind || '').toLowerCase();
    return title.includes(q) || topic.includes(q) || kind.includes(q);
  });
}

export function extractActiveMention(text, caretPos = 0) {
  const src = String(text ?? '');
  const pos = Math.max(0, Math.min(src.length, Number(caretPos) || 0));
  const before = src.slice(0, pos);
  const match = /(?:^|[\s(])@([A-Za-z0-9_.-]*)$/.exec(before);
  if (!match) return null;
  const query = match[1] || '';
  const start = pos - query.length - 1;
  if (start < 0 || src[start] !== '@') return null;
  return { start, end: pos, query };
}

export function insertMention(text, range, username) {
  const src = String(text ?? '');
  const cleanUser = String(username || '').replace(/^@+/, '').trim();
  if (!range || !cleanUser) {
    return { value: src, caret: src.length };
  }
  const start = Math.max(0, Math.min(src.length, Number(range.start) || 0));
  const end = Math.max(start, Math.min(src.length, Number(range.end) || start));
  const before = src.slice(0, start);
  const after = src.slice(end);
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = `@${cleanUser}${needsSpace ? ' ' : ''}`;
  const value = `${before}${inserted}${after}`;
  const caret = before.length + inserted.length;
  return { value, caret };
}

export function getFirstUnreadMessageId(messages, lastReadAt, currentUserId) {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return null;
  const meId = currentUserId ? Number(currentUserId) : 0;
  for (const m of list) {
    if (!m || m.is_deleted) continue;
    if (meId && Number(m.sender_id) === meId) continue;
    if (!lastReadAt || (m.created_at && String(m.created_at) > String(lastReadAt))) {
      return m.id;
    }
  }
  return null;
}

export function filterUnreadChats(items) {
  const list = Array.isArray(items) ? items : [];
  return list.filter((item) => Number(item?.unread_count || 0) > 0);
}

export function countUnreadStats(items) {
  const list = Array.isArray(items) ? items : [];
  let totalMessages = 0;
  let unreadChats = 0;
  for (const item of list) {
    const count = Math.max(0, Number(item?.unread_count || 0));
    if (count > 0) {
      unreadChats += 1;
      totalMessages += count;
    }
  }
  return { totalMessages, unreadChats };
}

export function getAdjacentChatId(items, currentChatId, direction = 1) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return null;
  const ids = list.map((item) => item?.chat?.id ?? item?.id).filter((id) => id !== undefined && id !== null);
  if (ids.length === 0) return null;
  const curIdx = ids.indexOf(currentChatId);
  if (curIdx < 0) return ids[0];
  const step = direction >= 0 ? 1 : -1;
  const nextIdx = (curIdx + step + ids.length) % ids.length;
  return ids[nextIdx];
}

export function formatVoiceDuration(seconds) {
  const raw = Number(seconds);
  if (!Number.isFinite(raw) || raw < 0) return '0:00';
  const total = Math.round(raw);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatLastSeen(isOnline, lastSeenIso, now = new Date(), hidden = false) {
  if (hidden) return 'статус скрыт';
  if (isOnline) return 'в сети';
  if (!lastSeenIso) return 'не в сети';
  const d = new Date(lastSeenIso);
  if (Number.isNaN(d.getTime())) return 'не в сети';
  const diffSec = Math.max(0, Math.floor((now.getTime() - d.getTime()) / 1000));
  if (diffSec < 60) return 'был(а) в сети только что';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `был(а) в сети ${diffMin} мин назад`;
  const timeStr = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const dayKey = getMessageDateKey(d);
  const todayKey = getMessageDateKey(now);
  if (dayKey && dayKey === todayKey) {
    return `был(а) в сети сегодня в ${timeStr}`;
  }
  const yesterday = new Date(now.getTime());
  yesterday.setDate(now.getDate() - 1);
  if (dayKey && dayKey === getMessageDateKey(yesterday)) {
    return `был(а) в сети вчера в ${timeStr}`;
  }
  const dateOpts =
    d.getFullYear() === now.getFullYear()
      ? { day: '2-digit', month: '2-digit' }
      : { day: '2-digit', month: '2-digit', year: 'numeric' };
  const dateStr = d.toLocaleDateString('ru-RU', dateOpts);
  return `был(а) в сети ${dateStr} в ${timeStr}`;
}

export function sortChatsByPinAndRecent(items) {
  const list = Array.isArray(items) ? [...items] : [];
  list.sort((a, b) => {
    const pinA = a?.is_pinned ? 1 : 0;
    const pinB = b?.is_pinned ? 1 : 0;
    if (pinA !== pinB) return pinB - pinA;
    if (pinA === 1 && pinB === 1) {
      const pDiff = String(b?.pinned_at || '').localeCompare(String(a?.pinned_at || ''));
      if (pDiff !== 0) return pDiff;
    }
    const tsA = String(a?.chat?.updated_at || a?.chat?.created_at || '');
    const tsB = String(b?.chat?.updated_at || b?.chat?.created_at || '');
    return tsB.localeCompare(tsA);
  });
  return list;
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

export function isGroupedMessage(prevMsg, curMsg, windowMs = 180000) {
  if (!prevMsg || !curMsg) return false;
  if (prevMsg.is_deleted || curMsg.is_deleted) return false;
  if (prevMsg.msg_type === 'system' || curMsg.msg_type === 'system') return false;
  if (Number(prevMsg.sender_id) !== Number(curMsg.sender_id)) return false;
  const prevKey = getMessageDateKey(prevMsg.created_at);
  const curKey = getMessageDateKey(curMsg.created_at);
  if (!prevKey || prevKey !== curKey) return false;
  const t1 = Date.parse(prevMsg.created_at || '');
  const t2 = Date.parse(curMsg.created_at || '');
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return false;
  const diff = t2 - t1;
  return diff >= 0 && diff <= windowMs;
}

export function computeMessageGroupRoles(messages, firstUnreadMsgId = null, windowMs = 180000) {
  const list = Array.isArray(messages) ? messages : [];
  const n = list.length;
  if (n === 0) return [];
  const roles = new Array(n).fill('single');
  for (let i = 0; i < n; i += 1) {
    const prev = i > 0 ? list[i - 1] : null;
    const cur = list[i];
    const next = i + 1 < n ? list[i + 1] : null;
    const curBreaksAbove = Boolean(firstUnreadMsgId && Number(cur?.id) === Number(firstUnreadMsgId));
    const nextBreaksAbove = Boolean(firstUnreadMsgId && next && Number(next.id) === Number(firstUnreadMsgId));
    const joinsPrev = !curBreaksAbove && isGroupedMessage(prev, cur, windowMs);
    const joinsNext = !nextBreaksAbove && isGroupedMessage(cur, next, windowMs);
    if (joinsPrev && joinsNext) roles[i] = 'mid';
    else if (joinsPrev) roles[i] = 'end';
    else if (joinsNext) roles[i] = 'start';
    else roles[i] = 'single';
  }
  return roles;
}

export function extractInviteTokenFromSearch(searchStr) {
  const raw = String(searchStr || '').trim();
  if (!raw) return null;
  try {
    const query = raw.startsWith('?') ? raw.slice(1) : raw;
    const params = new URLSearchParams(query);
    const token = String(params.get('invite') || '').trim();
    return /^[A-Za-z0-9_-]{12,64}$/.test(token) ? token : null;
  } catch {
    return null;
  }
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

export function getCompactModePreference(storage) {
  if (!storage) return false;
  try {
    return storage.getItem('krug_compact_feed') === '1';
  } catch {
    return false;
  }
}

export function setCompactModePreference(storage, enabled) {
  const active = Boolean(enabled);
  if (storage) {
    try {
      storage.setItem('krug_compact_feed', active ? '1' : '0');
    } catch {}
  }
  return active;
}

export const EMOJI_LIST = [
  '😀', '😄', '😁', '😅', '😂', '🤣', '😊', '😍',
  '🥰', '😘', '😎', '🤔', '🤨', '😮', '😢', '😭',
  '😡', '🤯', '🥳', '🤗', '🤝', '👍', '👎', '👏',
  '🙌', '🙏', '💪', '🔥', '✨', '🎉', '🚀', '💯',
  '❤️', '🧡', '💛', '💚', '💙', '💜', '👀', '✅',
  '❌', '⚠️', '📌', '📎', '📷', '🎤', '📊', '💡',
];

export function filterChatsByFolder(items, folder = 'all') {
  const list = Array.isArray(items) ? items : [];
  if (folder === 'archived') {
    return list.filter((item) => {
      const c = item?.chat || item;
      return Boolean(c?.is_archived);
    });
  }
  const active = list.filter((item) => {
    const c = item?.chat || item;
    return !c?.is_archived;
  });
  if (folder === 'all') return active;
  if (folder === 'unread') {
    return active.filter((item) => Number(item?.unread_count || 0) > 0);
  }
  if (folder === 'direct') {
    return active.filter((item) => {
      const c = item?.chat || item;
      return c && c.kind === 'direct';
    });
  }
  if (folder === 'group') {
    return active.filter((item) => {
      const c = item?.chat || item;
      return c && (c.kind === 'group' || c.kind === 'topic');
    });
  }
  if (folder === 'channel') {
    return active.filter((item) => {
      const c = item?.chat || item;
      return c && c.kind === 'channel';
    });
  }
  return active;
}

export function countFolderUnread(items) {
  const list = Array.isArray(items) ? items : [];
  const res = { all: 0, direct: 0, group: 0, channel: 0, unread: 0 };
  for (const item of list) {
    const c = item?.chat || item;
    if (c?.is_archived) continue;
    const unread = Math.max(0, Number(item?.unread_count || 0));
    if (unread <= 0) continue;
    res.all += 1;
    res.unread += 1;
    const kind = c?.kind;
    if (kind === 'direct') res.direct += 1;
    else if (kind === 'channel') res.channel += 1;
    else res.group += 1;
  }
  return res;
}

export function normalizePinnedMessages(chatInfo) {
  if (!chatInfo || typeof chatInfo !== 'object') return [];
  if (Array.isArray(chatInfo.pinned_messages) && chatInfo.pinned_messages.length > 0) {
    return chatInfo.pinned_messages.filter((p) => p && p.id);
  }
  if (chatInfo.pinned_message && chatInfo.pinned_message.id) {
    return [chatInfo.pinned_message];
  }
  return [];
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

export class BoundedBlobUrlCache extends Map {
  constructor(maxEntries = 180, onRevoke = null) {
    super();
    this.maxEntries = Math.max(1, Number(maxEntries) || 180);
    this.onRevoke = typeof onRevoke === 'function' ? onRevoke : null;
  }

  _revoke(url) {
    if (!url) return;
    if (this.onRevoke) {
      try {
        this.onRevoke(url);
      } catch {}
      return;
    }
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }
  }

  get(key) {
    if (!super.has(key)) return undefined;
    const val = super.get(key);
    super.delete(key);
    super.set(key, val);
    return val;
  }

  set(key, value) {
    if (super.has(key)) {
      const prev = super.get(key);
      if (prev && prev !== value) {
        this._revoke(prev);
      }
      super.delete(key);
    }
    super.set(key, value);
    while (this.size > this.maxEntries) {
      const oldestKey = this.keys().next().value;
      const oldestVal = super.get(oldestKey);
      super.delete(oldestKey);
      this._revoke(oldestVal);
    }
    return this;
  }

  clear() {
    for (const url of super.values()) {
      this._revoke(url);
    }
    super.clear();
  }
}
