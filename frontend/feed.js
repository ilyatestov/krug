import {
  DEFAULT_MESSAGE_WINDOW,
  computeMessageGroupRoles,
  computeMessageWindow,
  formatDayLabel,
  getFirstUnreadMessageId,
  getMessageDateKey,
  isGroupedMessage,
} from './format.js';
import { createIcon } from './icons.js';
import { createMessageWindowRenderer } from './message-window.js';
import { openForwardMessageModal } from './modals.js';
import { wireInlineConfirm } from './ui.js';

export function createFeedController({
  state,
  dom,
  api,
  fetchAvatarUrl,
  buildMessageElement,
  actions,
  openModal,
  closeModal,
  showToast,
}) {
  let selectionDeleteConfirm = null;

  function isNearBottom() {
    if (!dom.messagesEl) return true;
    return dom.messagesEl.scrollHeight - dom.messagesEl.scrollTop - dom.messagesEl.clientHeight < 140;
  }

  function updateScrollBottomButton() {
    if (!dom.scrollBottomBtn || !dom.messagesEl) return;
    const shouldShow = state.currentChatId && !isNearBottom() && state.loadedMessages.length > 0;
    dom.scrollBottomBtn.classList.toggle('hidden', !shouldShow);
    if (!shouldShow) state.unreadWhileScrolled = 0;
    if (dom.scrollUnreadBadge) {
      dom.scrollUnreadBadge.textContent = String(state.unreadWhileScrolled);
      dom.scrollUnreadBadge.classList.toggle('hidden', state.unreadWhileScrolled <= 0);
    }
  }

  async function markRead(messageIds) {
    if (!state.currentChatId || !messageIds.length) return;
    try {
      await api(`/chats/${state.currentChatId}/messages/read`, {
        method: 'POST',
        body: JSON.stringify({ message_ids: messageIds }),
      });
      const chatEntry = state.chats.find((item) => item.chat && item.chat.id === state.currentChatId);
      if (chatEntry && chatEntry.unread_count > 0) {
        chatEntry.unread_count = 0;
        actions.renderChatList();
      }
    } catch {}
  }

  async function loadOlderMessages() {
    if (!state.currentChatId || !state.oldestLoadedId) return;
    try {
      const prevHeight = dom.messagesEl.scrollHeight;
      const curWin = computeMessageWindow(
        state.loadedMessages.length,
        state.windowEnd,
        DEFAULT_MESSAGE_WINDOW
      );
      if (curWin.hiddenBefore > 0) {
        const step = Math.floor(DEFAULT_MESSAGE_WINDOW / 2);
        const nextEnd = Math.max(DEFAULT_MESSAGE_WINDOW, curWin.end - step);
        state.windowEnd = nextEnd >= state.loadedMessages.length ? null : nextEnd;
        renderMessageWindow({ preserveScrollFromBottom: prevHeight });
        return;
      }

      const descRows = await api(
        `/chats/${state.currentChatId}/messages?order=desc&limit=50&before_id=${state.oldestLoadedId}`
      );
      const rows = Array.isArray(descRows) ? descRows.slice().reverse() : [];
      state.hasMoreOlder = rows.length === 50;
      if (rows.length > 0) {
        const existingIds = new Set(state.loadedMessages.map((m) => m.id));
        const uniqueOlder = rows.filter((m) => !existingIds.has(m.id));
        state.loadedMessages = uniqueOlder.concat(state.loadedMessages);
        state.oldestLoadedId = state.loadedMessages[0].id;
        if (state.loadedMessages.length > DEFAULT_MESSAGE_WINDOW) {
          state.windowEnd = Math.min(state.loadedMessages.length, DEFAULT_MESSAGE_WINDOW);
        } else {
          state.windowEnd = null;
        }
      }
      renderMessageWindow({ preserveScrollFromBottom: prevHeight });
    } catch (err) {
      showToast(err.message);
    }
  }

  const windowRenderer = createMessageWindowRenderer({
    documentRef: document,
    performanceRef: typeof performance !== 'undefined' ? performance : null,
    messagesElement: dom.messagesEl,
    getLoadedMessages: () => state.loadedMessages,
    getWindowEnd: () => state.windowEnd,
    setWindowEnd: (value) => { state.windowEnd = value; },
    getHasMoreOlder: () => state.hasMoreOlder,
    getIsSearchView: () => state.isSearchView,
    getFirstUnreadMsgId: () => state.firstUnreadMsgId,
    setUnreadWhileScrolled: (value) => { state.unreadWhileScrolled = value; },
    defaultMessageWindow: DEFAULT_MESSAGE_WINDOW,
    renderMetrics: state.renderMetrics,
    computeMessageWindow,
    computeMessageGroupRoles,
    getMessageDateKey,
    formatDayLabel,
    buildMessageElement,
    createIcon,
    loadOlderMessages,
    updateScrollBottomButton,
  });

  const {
    renderMessageWindow,
    renderEmptyState,
    ensureOlderButton,
    ensureNewerButton,
    createDayDivider,
  } = windowRenderer;

  function syncSelectionUi() {
    if (dom.selectModeBtn) {
      dom.selectModeBtn.classList.toggle('active', state.selectionMode);
      dom.selectModeBtn.setAttribute('aria-pressed', state.selectionMode ? 'true' : 'false');
    }
    if (!dom.selectionBar) return;
    dom.selectionBar.classList.toggle('hidden', !state.selectionMode);
    if (dom.selectionCount) {
      dom.selectionCount.textContent = `Выбрано: ${state.selectedMsgIds.size}`;
    }
    const hasSelection = state.selectedMsgIds.size > 0;
    if (dom.selectionForwardBtn) dom.selectionForwardBtn.disabled = !hasSelection;
    if (dom.selectionDeleteBtn) {
      dom.selectionDeleteBtn.disabled = !hasSelection;
      if (selectionDeleteConfirm && (!state.selectionMode || !hasSelection)) {
        selectionDeleteConfirm.reset();
      }
    }
  }

  function setSelectionMode(enabled) {
    state.selectionMode = Boolean(enabled);
    if (!state.selectionMode) state.selectedMsgIds.clear();
    syncSelectionUi();
    if (state.currentChatId && state.loadedMessages.length > 0 && !state.isSearchView) {
      renderMessageWindow({ scrollTo: null });
    } else if (state.isSearchView) {
      document.querySelectorAll('.msg-row').forEach((row) => {
        row.classList.remove('selected');
        const chk = row.querySelector('.msg-select-chk');
        if (chk) chk.remove();
      });
    }
  }

  async function loadMessages(chatId) {
    try {
      state.isSearchView = false;
      const descRows = await api(`/chats/${chatId}/messages?order=desc&limit=50`);
      if (chatId !== state.currentChatId || state.isSearchView) return;
      const rows = Array.isArray(descRows) ? descRows.slice().reverse() : [];
      const fetchedIds = new Set(rows.map((r) => r.id));
      const maxFetchedId = rows.length > 0 ? rows[rows.length - 1].id : 0;
      const extraNewer = state.loadedMessages.filter(
        (m) => m.chat_id === chatId && !fetchedIds.has(m.id) && m.id > maxFetchedId
      );
      state.loadedMessages = rows.concat(extraNewer);
      state.windowEnd = null;
      state.hasMoreOlder = rows.length === 50;
      state.oldestLoadedId = state.loadedMessages.length > 0 ? state.loadedMessages[0].id : null;

      const chatEntry = state.chats.find((item) => item.chat && item.chat.id === chatId);
      const hasUnreadBanner =
        state.chatLastReadAt || (chatEntry && Number(chatEntry.unread_count || 0) > 0);
      if (hasUnreadBanner && state.firstUnreadMsgId === null) {
        state.firstUnreadMsgId = getFirstUnreadMessageId(
          state.loadedMessages,
          state.chatLastReadAt,
          state.currentUser?.id
        );
      }

      const toMark = [];
      for (const m of rows) {
        if (!m.read_at && state.currentUser && m.sender_id !== state.currentUser.id) {
          toMark.push(m.id);
        }
      }
      renderMessageWindow({ scrollTo: state.firstUnreadMsgId ? 'unread' : 'bottom' });
      if (toMark.length > 0) {
        markRead(toMark);
      } else if (chatEntry && Number(chatEntry.unread_count || 0) > 0) {
        const lastId = rows.length > 0 ? rows[rows.length - 1].id : null;
        if (lastId) markRead([lastId]);
      }
    } catch (err) {
      dom.messagesEl.innerHTML = '';
      const wrap = document.createElement('div');
      wrap.className = 'messages-empty';
      const title = document.createElement('div');
      title.className = 'empty-title';
      title.textContent = 'Не удалось загрузить сообщения';
      const sub = document.createElement('div');
      sub.className = 'empty-sub';
      sub.textContent = err?.message || 'Проверьте соединение с сервером';
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'secondary sm';
      retryBtn.textContent = 'Повторить';
      retryBtn.addEventListener('click', () => {
        retryBtn.disabled = true;
        void loadMessages(chatId);
      });
      wrap.append(title, sub, retryBtn);
      dom.messagesEl.appendChild(wrap);
    }
  }

  async function syncChatDelta() {
    const chatId = state.currentChatId;
    if (!chatId || state.isSearchView) return 0;
    if (!Array.isArray(state.loadedMessages) || state.loadedMessages.length === 0) {
      await loadMessages(chatId);
      return state.loadedMessages.length;
    }
    let afterId = 0;
    const existingIds = new Set();
    for (const item of state.loadedMessages) {
      const idNum = Number(item.id);
      existingIds.add(idNum);
      if (idNum > afterId) afterId = idNum;
    }
    let totalAdded = 0;
    const toMark = [];
    for (let page = 0; page < 5; page += 1) {
      let rows;
      try {
        rows = await api(`/chats/${chatId}/messages?order=asc&limit=200&after_id=${afterId}`);
      } catch {
        break;
      }
      if (chatId !== state.currentChatId || state.isSearchView) return totalAdded;
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const m of rows) {
        const mid = Number(m.id);
        if (mid > afterId) afterId = mid;
        if (!existingIds.has(mid)) {
          existingIds.add(mid);
          appendMessage(m);
          totalAdded += 1;
          if (!m.read_at && state.currentUser && Number(m.sender_id) !== Number(state.currentUser.id)) {
            toMark.push(mid);
          }
        }
      }
      if (rows.length < 200) break;
    }
    if (toMark.length > 0) {
      void markRead(toMark);
    }
    return totalAdded;
  }

  function appendMessage(m) {
    const wasNearBottom = isNearBottom();
    if (!state.isSearchView) {
      if (!state.loadedMessages.some((item) => item.id === m.id)) {
        state.loadedMessages.push(m);
        if (state.oldestLoadedId === null || m.id < state.oldestLoadedId) {
          state.oldestLoadedId = m.id;
        }
      }
      if (state.windowEnd !== null) {
        const win = computeMessageWindow(
          state.loadedMessages.length,
          state.windowEnd,
          DEFAULT_MESSAGE_WINDOW
        );
        ensureNewerButton(win.hiddenAfter);
        state.unreadWhileScrolled += 1;
        updateScrollBottomButton();
        return;
      }
    }
    if (document.querySelector(`[data-msg-id="${m.id}"]`)) return;
    const emptyState = dom.messagesEl.querySelector('.messages-empty');
    if (emptyState) emptyState.remove();

    const newKey = getMessageDateKey(m.created_at);
    const dividers = dom.messagesEl.querySelectorAll('.day-divider');
    const lastDivider = dividers.length > 0 ? dividers[dividers.length - 1] : null;
    const needDayDivider = newKey && (!lastDivider || lastDivider.dataset.dateKey !== newKey);

    let groupRole = 'single';
    const existingRows = dom.messagesEl.querySelectorAll('.msg-row');
    const lastRow = existingRows.length > 0 ? existingRows[existingRows.length - 1] : null;
    if (!needDayDivider && lastRow) {
      const lastId = Number(lastRow.querySelector('[data-msg-id]')?.getAttribute('data-msg-id'));
      const prevMsg = state.loadedMessages.find((item) => Number(item.id) === lastId);
      if (prevMsg && isGroupedMessage(prevMsg, m)) {
        groupRole = 'end';
        const oldRole = lastRow.dataset.groupRole || 'single';
        const nextPrevRole = oldRole === 'single' ? 'start' : oldRole === 'end' ? 'mid' : oldRole;
        if (nextPrevRole !== oldRole) {
          lastRow.classList.remove(`group-${oldRole}`);
          lastRow.classList.add(`group-${nextPrevRole}`);
          lastRow.dataset.groupRole = nextPrevRole;
          const prevBubble = lastRow.querySelector('.msg');
          if (prevBubble) {
            prevBubble.classList.remove(`group-${oldRole}`);
            prevBubble.classList.add(`group-${nextPrevRole}`);
          }
          const avBtn = lastRow.querySelector('.msg-avatar-btn');
          if (avBtn) {
            const spacer = document.createElement('span');
            spacer.className = 'msg-avatar-spacer';
            spacer.setAttribute('aria-hidden', 'true');
            avBtn.replaceWith(spacer);
          }
        }
      }
    }

    const rowEl = buildMessageElement(m, groupRole);
    const newerWrap = document.getElementById('loadNewerWrap');
    if (newerWrap && newerWrap.parentNode === dom.messagesEl) {
      if (needDayDivider) newerWrap.insertAdjacentElement('beforebegin', createDayDivider(m.created_at));
      newerWrap.insertAdjacentElement('beforebegin', rowEl);
    } else {
      if (needDayDivider) dom.messagesEl.appendChild(createDayDivider(m.created_at));
      dom.messagesEl.appendChild(rowEl);
    }

    const renderedMsgs = dom.messagesEl.querySelectorAll('.msg-row');
    if (!state.isSearchView && renderedMsgs.length > DEFAULT_MESSAGE_WINDOW) {
      const excess = renderedMsgs.length - DEFAULT_MESSAGE_WINDOW;
      for (let i = 0; i < excess; i++) {
        renderedMsgs[i].remove();
      }
      const win = computeMessageWindow(
        state.loadedMessages.length,
        state.windowEnd,
        DEFAULT_MESSAGE_WINDOW
      );
      ensureOlderButton(win.hiddenBefore);
    }

    if (wasNearBottom || (state.currentUser && m.sender_id === state.currentUser.id)) {
      dom.messagesEl.scrollTop = dom.messagesEl.scrollHeight;
      state.unreadWhileScrolled = 0;
    } else {
      state.unreadWhileScrolled += 1;
    }
    updateScrollBottomButton();
  }

  async function jumpToChatMessage(chatId, messageId) {
    if (!chatId || !messageId) return;
    if (state.currentChatId !== chatId || state.isSearchView) {
      await actions.selectChat(chatId);
    }
    let targetEl = document.querySelector(`[data-msg-id="${messageId}"]`);
    if (!targetEl) {
      const inMemIdx = state.loadedMessages.findIndex((item) => Number(item.id) === Number(messageId));
      if (inMemIdx >= 0) {
        state.windowEnd = Math.min(state.loadedMessages.length, Math.max(DEFAULT_MESSAGE_WINDOW, inMemIdx + 10));
        renderMessageWindow({ scrollTo: null });
      } else {
        try {
          const descRows = await api(
            `/chats/${chatId}/messages?order=desc&limit=50&before_id=${Number(messageId) + 1}`
          );
          const olderRows = Array.isArray(descRows) ? descRows.slice().reverse() : [];
          if (olderRows.length > 0) {
            const map = new Map(state.loadedMessages.map((item) => [item.id, item]));
            for (const row of olderRows) map.set(row.id, row);
            state.loadedMessages = Array.from(map.values()).sort((a, b) => a.id - b.id);
            state.oldestLoadedId = state.loadedMessages[0].id;
            const idx = state.loadedMessages.findIndex((item) => Number(item.id) === Number(messageId));
            state.windowEnd =
              idx >= 0
                ? Math.min(state.loadedMessages.length, Math.max(DEFAULT_MESSAGE_WINDOW, idx + 15))
                : null;
            renderMessageWindow({ scrollTo: null });
          }
        } catch (err) {
          showToast(err?.message || 'Не удалось загрузить сообщение');
        }
      }
      targetEl = document.querySelector(`[data-msg-id="${messageId}"]`);
    }
    if (targetEl) {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      targetEl.classList.add('msg-flash');
      setTimeout(() => targetEl.classList.remove('msg-flash'), 1400);
    } else {
      showToast('Сообщение не найдено в истории');
    }
  }

  function bindEvents() {
    dom.messagesEl.addEventListener('scroll', updateScrollBottomButton);
    if (dom.scrollBottomBtn) {
      dom.scrollBottomBtn.addEventListener('click', () => {
        dom.messagesEl.scrollTop = dom.messagesEl.scrollHeight;
        state.unreadWhileScrolled = 0;
        updateScrollBottomButton();
      });
    }
    if (dom.selectModeBtn) {
      dom.selectModeBtn.addEventListener('click', () => {
        if (!state.currentChatId) return;
        setSelectionMode(!state.selectionMode);
      });
    }
    if (dom.selectionCancelBtn) {
      dom.selectionCancelBtn.addEventListener('click', () => setSelectionMode(false));
    }
    if (dom.selectionForwardBtn) {
      dom.selectionForwardBtn.addEventListener('click', () => {
        const ids = Array.from(state.selectedMsgIds);
        if (!state.currentChatId || ids.length === 0) return;
        openForwardMessageModal({
          messageIds: ids,
          chats: state.chats,
          currentChatId: state.currentChatId,
          api,
          fetchAvatarUrl,
          openModal,
          closeModal,
          showToast,
          onForwarded: (targetId) => {
            setSelectionMode(false);
            if (targetId === state.currentChatId) loadMessages(state.currentChatId);
            else actions.loadChats();
          },
        });
      });
    }
    if (dom.selectionDeleteBtn) {
      selectionDeleteConfirm = wireInlineConfirm(
        dom.selectionDeleteBtn,
        'Удалить',
        'Точно удалить?',
        async () => {
          const ids = Array.from(state.selectedMsgIds);
          if (!state.currentChatId || ids.length === 0) return false;
          try {
            const res = await api(`/chats/${state.currentChatId}/messages/bulk-delete`, {
              method: 'POST',
              body: JSON.stringify({ message_ids: ids }),
            });
            setSelectionMode(false);
            showToast(`Удалено сообщений: ${res.deleted || 0}`);
            loadMessages(state.currentChatId);
            actions.loadChats();
          } catch (err) {
            showToast(err?.message || 'Не удалось удалить выбранные сообщения');
            return false;
          }
        }
      );
    }
  }

  return {
    updateScrollBottomButton,
    syncSelectionUi,
    setSelectionMode,
    markRead,
    loadMessages,
    syncChatDelta,
    renderEmptyState,
    renderMessageWindow,
    appendMessage,
    jumpToChatMessage,
    bindEvents,
  };
}
