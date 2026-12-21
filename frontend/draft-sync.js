import {
  getDraftClientId,
  readChatDraftMeta,
  writeChatDraftMeta,
} from './format.js';

export function createDraftSyncController({
  state,
  dom,
  api,
  actions,
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  debounceMs = 600,
}) {
  const timers = new Map();
  const clientId = getDraftClientId(storage);

  function saveLocal(chatId, text, updatedAt) {
    if (!state.currentUser || !chatId) return '';
    return writeChatDraftMeta(storage, state.currentUser.id, chatId, text, updatedAt);
  }

  function mirrorToAndroidBackground(chatId, text, updatedAt) {
    if (
      typeof window !== 'undefined' &&
      window.KrugAndroid &&
      typeof window.KrugAndroid.enqueueBackgroundDraft === 'function'
    ) {
      try {
        window.KrugAndroid.enqueueBackgroundDraft(
          Number(chatId),
          String(text ?? ''),
          updatedAt || new Date().toISOString(),
          clientId
        );
      } catch {}
    }
  }

  function scheduleSync(chatId, text) {
    const cid = Number(chatId);
    if (!state.currentUser || !cid) return;
    const stamp = saveLocal(cid, text, new Date().toISOString());
    const prevTimer = timers.get(cid);
    if (prevTimer) clearTimeout(prevTimer);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      mirrorToAndroidBackground(cid, text, stamp);
      return;
    }
    const timer = setTimeout(() => {
      timers.delete(cid);
      if (!state.currentUser) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        mirrorToAndroidBackground(cid, text, stamp);
        return;
      }
      const body = String(text ?? '');
      if (!body.trim()) {
        void api(`/chats/${cid}/draft?client_id=${encodeURIComponent(clientId)}`, {
          method: 'DELETE',
        }).catch(() => mirrorToAndroidBackground(cid, '', stamp));
        return;
      }
      void api(`/chats/${cid}/draft`, {
        method: 'PUT',
        body: JSON.stringify({
          text: body,
          updated_at: stamp,
          client_id: clientId,
        }),
      }).catch(() => mirrorToAndroidBackground(cid, body, stamp));
    }, debounceMs);
    timers.set(cid, timer);
  }

  function clearDraft(chatId) {
    const cid = Number(chatId);
    if (!state.currentUser || !cid) return;
    const prevTimer = timers.get(cid);
    if (prevTimer) {
      clearTimeout(prevTimer);
      timers.delete(cid);
    }
    saveLocal(cid, '', new Date().toISOString());
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    void api(`/chats/${cid}/draft?client_id=${encodeURIComponent(clientId)}`, {
      method: 'DELETE',
    }).catch(() => {});
  }

  function applyRemoteDraft(chatId, text, updatedAt) {
    const cid = Number(chatId);
    if (!state.currentUser || !cid) return false;
    const localMeta = readChatDraftMeta(storage, state.currentUser.id, cid);
    const localMs = localMeta.updatedAt ? Date.parse(localMeta.updatedAt) : 0;
    const remoteMs = updatedAt ? Date.parse(updatedAt) : 0;
    if (localMs && remoteMs && localMs > remoteMs) return false;

    writeChatDraftMeta(storage, state.currentUser.id, cid, text, updatedAt || new Date().toISOString());
    if (Number(state.currentChatId) === cid && dom.msgInput) {
      const nextVal = String(text ?? '');
      if (dom.msgInput.value !== nextVal) {
        dom.msgInput.value = nextVal;
        if (typeof actions.autoResizeComposer === 'function') actions.autoResizeComposer();
      }
    }
    if (typeof actions.renderChatList === 'function') actions.renderChatList();
    return true;
  }

  async function hydrateDrafts() {
    if (!state.currentUser) return;
    try {
      const res = await api('/chats/drafts');
      const drafts = Array.isArray(res?.drafts) ? res.drafts : [];
      let changed = false;
      for (const d of drafts) {
        if (d && d.chat_id) {
          if (applyRemoteDraft(d.chat_id, d.text || '', d.updated_at || '')) changed = true;
        }
      }
      if (changed && typeof actions.renderChatList === 'function') actions.renderChatList();
    } catch {}
  }

  function handleDraftUpdated(msg) {
    if (!msg || msg.event !== 'draft_updated') return;
    if (msg.client_id && msg.client_id === clientId) return;
    applyRemoteDraft(msg.chat_id, msg.text || '', msg.updated_at || '');
  }

  return {
    scheduleSync,
    clearDraft,
    hydrateDrafts,
    handleDraftUpdated,
    getClientId: () => clientId,
  };
}
