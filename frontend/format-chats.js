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

export const EMOJI_LIST = [
  '😀', '😄', '😁', '😅', '😂', '🤣', '😊', '😍',
  '🥰', '😘', '😎', '🤔', '🤨', '😮', '😢', '😭',
  '😡', '🤯', '🥳', '🤗', '🤝', '👍', '👎', '👏',
  '🙌', '🙏', '💪', '🔥', '✨', '🎉', '🚀', '💯',
  '❤️', '🧡', '💛', '💚', '💙', '💜', '👀', '✅',
  '❌', '⚠️', '📌', '📎', '📷', '🎤', '📊', '💡',
];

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

export function filterChatsByWorkspace(items, workspaceId, workspaces) {
  const list = Array.isArray(items) ? items : [];
  const targetId = Number(workspaceId);
  if (!Number.isInteger(targetId) || targetId <= 0) return list;
  const ws = (Array.isArray(workspaces) ? workspaces : []).find((w) => Number(w?.id) === targetId);
  if (!ws) return list;
  const chatIdSet = new Set(Array.isArray(ws.chat_ids) ? ws.chat_ids.map(Number) : []);
  return list.filter((item) => {
    const c = item?.chat || item;
    return c && chatIdSet.has(Number(c.id));
  });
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
