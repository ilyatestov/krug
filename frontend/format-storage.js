export function getDraftStorageKey(userId, chatId) {
  return `krug_draft_${userId}_${chatId}`;
}

export function getDraftClientId(storage) {
  const key = 'krug_draft_client_id';
  try {
    const existing = storage?.getItem(key);
    if (existing) return existing;
    const generated = `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    storage?.setItem(key, generated);
    return generated;
  } catch {
    return 'c_ephemeral';
  }
}

export function readChatDraftMeta(storage, userId, chatId) {
  if (!storage || !userId || !chatId) return { text: '', updatedAt: '' };
  try {
    const raw = storage.getItem(getDraftStorageKey(userId, chatId));
    if (!raw) return { text: '', updatedAt: '' };
    if (raw.startsWith('{"t":') || raw.startsWith('{"text":')) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const text = typeof parsed.text === 'string' ? parsed.text : typeof parsed.t === 'string' ? parsed.t : '';
        const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : typeof parsed.u === 'string' ? parsed.u : '';
        return { text, updatedAt };
      }
    }
    return { text: raw, updatedAt: '' };
  } catch {
    return { text: '', updatedAt: '' };
  }
}

export function writeChatDraftMeta(storage, userId, chatId, text, updatedAt = new Date().toISOString()) {
  if (!storage || !userId || !chatId) return '';
  const key = getDraftStorageKey(userId, chatId);
  const val = String(text ?? '');
  const stamp = updatedAt || new Date().toISOString();
  try {
    if (!val.trim()) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, JSON.stringify({ t: val, u: stamp }));
    }
  } catch {}
  return stamp;
}

export function readChatDraft(storage, userId, chatId) {
  return readChatDraftMeta(storage, userId, chatId).text;
}

export function writeChatDraft(storage, userId, chatId, text) {
  writeChatDraftMeta(storage, userId, chatId, text);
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

const VALID_TEXT_SCALES = new Set(['sm', 'md', 'lg']);

export function getTextScalePreference(storage) {
  if (!storage) return 'md';
  try {
    const val = storage.getItem('krug_text_scale');
    return VALID_TEXT_SCALES.has(val) ? val : 'md';
  } catch {
    return 'md';
  }
}

export function setTextScalePreference(storage, scale) {
  const normalized = VALID_TEXT_SCALES.has(scale) ? scale : 'md';
  if (storage) {
    try {
      storage.setItem('krug_text_scale', normalized);
    } catch {}
  }
  return normalized;
}

export function getSidebarCollapsedPreference(storage) {
  if (!storage) return false;
  try {
    return storage.getItem('krug_sidebar_collapsed') === '1';
  } catch {
    return false;
  }
}

export function setSidebarCollapsedPreference(storage, collapsed) {
  const active = Boolean(collapsed);
  if (storage) {
    try {
      storage.setItem('krug_sidebar_collapsed', active ? '1' : '0');
    } catch {}
  }
  return active;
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
