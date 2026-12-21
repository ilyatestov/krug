import { applyAvatarElement } from './modals.js';

export function createRealtimeEventHandler({
  state,
  dom,
  fetchAvatarUrl,
  actions,
  showToast,
}) {
  function setWsStatus(modeOrConnected) {
    if (!dom.wsStatusEl) return;
    const mode =
      modeOrConnected === true
        ? 'ws'
        : modeOrConnected === false
          ? 'off'
          : String(modeOrConnected || 'off');
    state.realtimeTransport = mode;
    dom.wsStatusEl.classList.toggle('off', mode === 'off');
    dom.wsStatusEl.classList.toggle('sse', mode === 'sse');
    if (mode === 'ws') {
      dom.wsStatusEl.textContent = 'Онлайн';
      dom.wsStatusEl.title = 'Соединение реального времени (WebSocket)';
    } else if (mode === 'sse') {
      dom.wsStatusEl.textContent = 'Онлайн (SSE)';
      dom.wsStatusEl.title = 'Резервный канал SSE (нажмите, чтобы повторить WebSocket)';
    } else {
      dom.wsStatusEl.textContent = 'Переподкл…';
      dom.wsStatusEl.title = 'Переподключение канала реального времени (нажмите для повтора)';
    }
  }

  function handleRealtimeEvent(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.event === 'new_message') {
      if (msg.chat_id === state.currentChatId && msg.message) {
        actions.appendMessage(msg.message);
        if (state.currentUser && msg.message.sender_id !== state.currentUser.id) {
          actions.markRead([msg.message.id]);
        }
      }
      actions.loadChats();
      actions.loadNotifications();
    } else if (msg.event === 'message_edited' && msg.chat_id === state.currentChatId && msg.message) {
      const idx = state.loadedMessages.findIndex((item) => item.id === msg.message.id);
      if (idx >= 0) {
        state.loadedMessages[idx] = msg.message;
        const existingRow = document.querySelector(`[data-msg-id="${msg.message.id}"]`)?.closest('.msg-row');
        if (existingRow && existingRow.parentNode) {
          const preservedRole = existingRow.dataset.groupRole || 'single';
          existingRow.replaceWith(actions.buildMessageElement(msg.message, preservedRole));
        } else {
          actions.loadMessages(state.currentChatId);
        }
      } else {
        actions.loadMessages(state.currentChatId);
      }
    } else if (msg.event === 'chat_pinned' && msg.chat_id === state.currentChatId) {
      actions.applyPinnedState(msg);
    } else if (msg.event === 'chat_updated' && msg.chat_id) {
      const entry = state.chats.find((item) => item.chat && item.chat.id === msg.chat_id);
      if (entry && msg.chat) {
        entry.chat = { ...entry.chat, ...msg.chat };
        actions.renderChatList();
      }
      if (state.currentChatInfo && state.currentChatInfo.id === msg.chat_id && msg.chat) {
        state.currentChatInfo = { ...state.currentChatInfo, ...msg.chat };
        const title = state.currentChatInfo.title || `Чат #${state.currentChatId}`;
        dom.chatHeaderTitle.textContent = title;
        const peerMember =
          state.currentChatInfo.kind === 'direct'
            ? (state.currentChatInfo.members || []).find(
                (m) => Number(m.user_id) !== Number(state.currentUser?.id)
              )
            : null;
        const avPath = peerMember ? peerMember.avatar_path : state.currentChatInfo.avatar_path;
        applyAvatarElement(dom.chatHeaderAvatar, avPath, title, state.currentChatId, fetchAvatarUrl);
      }
    } else if (msg.event === 'user_updated' && msg.user_id) {
      let listChanged = false;
      for (const item of state.chats) {
        if (item.direct_peer && Number(item.direct_peer.user_id) === Number(msg.user_id)) {
          item.direct_peer.avatar_path = msg.avatar_path ?? null;
          if (msg.display_name !== undefined) {
            item.direct_peer.display_name = msg.display_name;
            if (!item.is_saved && item.chat?.kind === 'direct') {
              item.chat.title = msg.display_name || item.direct_peer.username || item.chat.title;
            }
          }
          listChanged = true;
        }
      }
      if (listChanged) actions.renderChatList();
      if (state.currentChatInfo && Array.isArray(state.currentChatInfo.members)) {
        const m = state.currentChatInfo.members.find((item) => Number(item.user_id) === Number(msg.user_id));
        if (m) {
          m.avatar_path = msg.avatar_path ?? null;
          if (msg.display_name !== undefined) m.display_name = msg.display_name;
          if (state.currentChatInfo.kind === 'direct' && !state.currentChatInfo.is_saved) {
            if (msg.display_name !== undefined) {
              const nextTitle = msg.display_name || m.username || state.currentChatInfo.title;
              state.currentChatInfo.title = nextTitle;
              dom.chatHeaderTitle.textContent = nextTitle;
            }
            applyAvatarElement(
              dom.chatHeaderAvatar,
              msg.avatar_path ?? null,
              state.currentChatInfo.title,
              state.currentChatId,
              fetchAvatarUrl
            );
          }
        }
      }
      let feedNeedsRefresh = false;
      for (const lm of state.loadedMessages) {
        if (Number(lm.sender_id) === Number(msg.user_id)) {
          lm.sender_avatar_path = msg.avatar_path ?? null;
          feedNeedsRefresh = true;
        }
      }
      if (feedNeedsRefresh && !state.isSearchView) actions.renderMessageWindow({ scrollTo: null });
    } else if (msg.event === 'poll_updated' && msg.chat_id === state.currentChatId && msg.poll) {
      const targetMsgId = msg.message_id || msg.poll.message_id;
      const targetMsg = state.loadedMessages.find((item) => item.id === targetMsgId);
      if (targetMsg) {
        const prevMyVotes =
          targetMsg.poll && Array.isArray(targetMsg.poll.my_option_ids)
            ? targetMsg.poll.my_option_ids
            : [];
        const isMyAction =
          state.currentUser &&
          Number(msg.voter_id) === Number(state.currentUser.id) &&
          Array.isArray(msg.poll.my_option_ids);
        targetMsg.poll = {
          ...msg.poll,
          my_option_ids: isMyAction ? msg.poll.my_option_ids : prevMyVotes,
        };
        const existingEl = document.querySelector(`[data-msg-id="${targetMsgId}"] .poll-card`);
        if (existingEl && existingEl.parentNode) {
          existingEl.replaceWith(actions.buildPollCardElement(targetMsg));
        } else {
          actions.loadMessages(state.currentChatId);
        }
      }
    } else if (msg.event === 'messages_read' && msg.chat_id === state.currentChatId) {
      const readStamp = msg.last_read_at || new Date().toISOString();
      const idSet = new Set(Array.isArray(msg.message_ids) ? msg.message_ids.map(Number) : []);
      let updatedAny = false;
      for (const item of state.loadedMessages) {
        if (!item.read_at && (idSet.has(item.id) || (item.created_at && item.created_at <= readStamp))) {
          item.read_at = readStamp;
          updatedAny = true;
        }
      }
      if (updatedAny && !state.isSearchView) {
        actions.renderMessageWindow({ scrollTo: null });
      }
    } else if (msg.event === 'thread_updated' && msg.chat_id === state.currentChatId && msg.root_message_id) {
      const rootId = Number(msg.root_message_id);
      const nextCount = Math.max(0, Number(msg.thread_reply_count || 0));
      const lm = state.loadedMessages.find((item) => item.id === rootId);
      if (lm) {
        lm.thread_reply_count = nextCount;
        lm.thread_last_reply_at = msg.thread_last_reply_at || null;
        const existingRow = document.querySelector(`[data-msg-id="${rootId}"]`)?.closest('.msg-row');
        if (existingRow && existingRow.parentNode && !state.isSearchView) {
          const preservedRole = existingRow.dataset.groupRole || 'single';
          existingRow.replaceWith(actions.buildMessageElement(lm, preservedRole));
        }
      }
      if (
        state.activeThread &&
        state.activeThread.chatId === msg.chat_id &&
        state.activeThread.rootId === rootId &&
        typeof state.activeThread.isOpen === 'function' &&
        state.activeThread.isOpen()
      ) {
        if (msg.reply) state.activeThread.appendReply(msg.reply);
        state.activeThread.updateCount(nextCount);
      }
    } else if (msg.event === 'tasks_updated' && msg.chat_id === state.currentChatId) {
      if (
        state.activeTasks &&
        state.activeTasks.chatId === msg.chat_id &&
        typeof state.activeTasks.isOpen === 'function' &&
        state.activeTasks.isOpen() &&
        typeof state.activeTasks.refresh === 'function'
      ) {
        void state.activeTasks.refresh();
      }
    } else if (msg.event === 'workspaces_updated') {
      if (typeof actions.loadWorkspaces === 'function') {
        void actions.loadWorkspaces();
      }
      if (
        state.activeWorkspaceModal &&
        typeof state.activeWorkspaceModal.isOpen === 'function' &&
        state.activeWorkspaceModal.isOpen() &&
        typeof state.activeWorkspaceModal.refresh === 'function'
      ) {
        void state.activeWorkspaceModal.refresh();
      }
    } else if (msg.event === 'draft_updated') {
      if (typeof actions.handleDraftUpdated === 'function') {
        actions.handleDraftUpdated(msg);
      }
    } else if (typeof msg.event === 'string' && msg.event.startsWith('call_')) {
      if (typeof actions.handleCallEvent === 'function') {
        actions.handleCallEvent(msg);
      }
    } else if (
      (msg.event === 'message_deleted' ||
        msg.event === 'messages_deleted' ||
        msg.event === 'message_reaction') &&
      msg.chat_id === state.currentChatId
    ) {
      actions.loadMessages(state.currentChatId);
    } else if (msg.event === 'session_revoked') {
      if (state.currentUser) {
        actions.clearSession();
        showToast(msg.reason === 'user_blocked' ? 'Учетная запись заблокирована' : 'Сессия завершена');
      }
    } else if (msg.event === 'typing' && msg.chat_id === state.currentChatId) {
      if (!state.currentUser || Number(msg.user_id) !== Number(state.currentUser.id)) {
        const who = msg.username || 'Собеседник';
        dom.typingBar.textContent =
          msg.activity === 'recording_voice' ? `${who} записывает голосовое…` : `${who} печатает…`;
        clearTimeout(state.typingTimer);
        state.typingTimer = setTimeout(() => {
          dom.typingBar.textContent = '';
        }, 2200);
      }
    }
  }

  return {
    setWsStatus,
    handleRealtimeEvent,
  };
}
