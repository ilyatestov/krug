import {
  countFolderUnread,
  countUnreadStats,
  formatLastSeen,
  normalizePinnedMessages,
  readChatDraft,
  sortChatsByPinAndRecent,
  writeChatDraft,
} from './format.js';
import { setButtonIcon } from './icons.js';
import {
  applyAvatarElement,
  openChatSettingsModal,
  openHelpModal,
  openInviteJoinModal,
  openMembersModal,
  openNewChatModal,
  openNotificationsModal,
  openPinnedMessagesModal,
  openQuickSwitcherModal,
  openSharedMediaModal,
  openUserProfileModal,
} from './modals.js';

export function createChatController({
  state,
  dom,
  api,
  media,
  formatTime,
  localizeChatKind,
  actions,
  openModal,
  closeModal,
  showToast,
}) {
  function syncSidebarTabs() {
    for (const btn of dom.folderTabButtons) {
      const f = btn.dataset.folder;
      const active = f === state.activeFolder;
      btn.classList.toggle('secondary', !active);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  function syncDocumentTitleAndUnreadTab() {
    if (state.showArchived !== 0) return;
    const stats = countUnreadStats(state.chats);
    const fCounts = countFolderUnread(state.chats);
    if (dom.tabFolderUnread) {
      dom.tabFolderUnread.textContent = fCounts.unread > 0 ? `Новые (${fCounts.unread})` : 'Новые';
    }
    document.title = stats.totalMessages > 0 ? `(${stats.totalMessages}) Круг — чат` : 'Круг — чат';
  }

  function canPinInCurrentChat() {
    if (!state.currentChatInfo || !state.currentUser) return false;
    if (state.currentChatInfo.kind === 'direct') return true;
    if (state.currentUser.role === 'admin') return true;
    return ['owner', 'admin'].includes(state.currentChatInfo.my_role);
  }

  function updatePinnedBanner(explicitPinned) {
    if (explicitPinned !== undefined) {
      if (!explicitPinned) {
        state.pinnedList = [];
        state.activePinnedIdx = 0;
      } else if (Array.isArray(explicitPinned)) {
        state.pinnedList = explicitPinned.filter((p) => p && p.id);
        state.activePinnedIdx = 0;
      } else {
        state.pinnedList = [explicitPinned];
        state.activePinnedIdx = 0;
      }
    }
    const current = state.pinnedList[state.activePinnedIdx] || state.pinnedList[0] || null;
    if (!current || !current.id) {
      dom.pinnedBanner.style.display = 'none';
      dom.pinnedJumpBtn.textContent = '';
      dom.pinnedJumpBtn.dataset.msgId = '';
      if (dom.pinnedCountLabel) dom.pinnedCountLabel.classList.add('hidden');
      if (dom.pinnedListBtn) dom.pinnedListBtn.classList.add('hidden');
      dom.unpinBtn.classList.add('hidden');
      return;
    }
    dom.pinnedBanner.style.display = 'flex';
    const sender = current.sender_username ? `${current.sender_username}: ` : '';
    dom.pinnedJumpBtn.textContent = `Закреплено · ${sender}${current.body}`;
    dom.pinnedJumpBtn.dataset.msgId = String(current.id);
    const multi = state.pinnedList.length > 1;
    if (dom.pinnedCountLabel) {
      dom.pinnedCountLabel.textContent = multi ? `${state.activePinnedIdx + 1} из ${state.pinnedList.length}` : '';
      dom.pinnedCountLabel.classList.toggle('hidden', !multi);
    }
    if (dom.pinnedListBtn) {
      dom.pinnedListBtn.classList.toggle('hidden', !multi);
    }
    dom.unpinBtn.classList.toggle('hidden', !canPinInCurrentChat());
  }

  function applyPinnedState(data, opts = { rerender: true }) {
    if (state.currentChatInfo && data && typeof data === 'object') {
      state.currentChatInfo.pinned_message_id = data.pinned_message_id ?? null;
      state.currentChatInfo.pinned_message_ids = Array.isArray(data.pinned_message_ids)
        ? data.pinned_message_ids
        : [];
      state.currentChatInfo.pinned_message = data.pinned_message || null;
      state.currentChatInfo.pinned_messages = Array.isArray(data.pinned_messages)
        ? data.pinned_messages
        : [];
    }
    state.pinnedList = normalizePinnedMessages(state.currentChatInfo || data);
    if (state.activePinnedIdx >= state.pinnedList.length) state.activePinnedIdx = 0;
    updatePinnedBanner();
    if (opts?.rerender !== false && state.currentChatId && state.loadedMessages.length > 0 && !state.isSearchView) {
      actions.renderMessageWindow({ scrollTo: null });
    }
  }

  function updateMuteButton() {
    if (!dom.muteChatBtn) return;
    const muted = Boolean(state.currentChatInfo && state.currentChatInfo.muted);
    setButtonIcon(dom.muteChatBtn, muted ? 'bellOff' : 'bell', '', 16);
    dom.muteChatBtn.setAttribute(
      'aria-label',
      muted ? 'Включить уведомления чата' : 'Отключить уведомления чата'
    );
    dom.muteChatBtn.title = muted ? 'Уведомления отключены' : 'Отключить уведомления чата';
  }

  function updatePinChatButton() {
    if (!dom.pinChatBtn) return;
    const pinned = Boolean(state.currentChatInfo && state.currentChatInfo.is_pinned);
    setButtonIcon(dom.pinChatBtn, 'pin', '', 16);
    dom.pinChatBtn.classList.toggle('active', pinned);
    dom.pinChatBtn.setAttribute(
      'aria-label',
      pinned ? 'Открепить чат из верха списка' : 'Закрепить чат наверху'
    );
    dom.pinChatBtn.title = pinned ? 'Чат закреплен (нажмите, чтобы открепить)' : 'Закрепить чат наверху';
  }

  function getDirectChatPeerId(chatInfo) {
    if (!chatInfo || chatInfo.kind !== 'direct' || !Array.isArray(chatInfo.members)) return null;
    const meId = state.currentUser ? Number(state.currentUser.id) : 0;
    const peer = chatInfo.members.find((m) => Number(m.user_id) !== meId) || chatInfo.members[0];
    return peer ? peer.user_id : null;
  }

  function showUserProfile(userId) {
    if (!userId) return;
    void openUserProfileModal({
      userId,
      currentUser: state.currentUser,
      api,
      fetchAvatarUrl: media.fetchAvatarUrl,
      openModal,
      closeModal,
      showToast,
      onOpenDirectChat: async (directChatId) => {
        await loadChats();
        await selectChat(directChatId);
      },
    });
  }

  async function toggleChatPin(chatId) {
    if (!chatId) return;
    try {
      const res = await api(`/chats/${chatId}/pin-chat`, { method: 'POST', body: JSON.stringify({}) });
      if (state.currentChatInfo && state.currentChatInfo.id === chatId) {
        state.currentChatInfo.is_pinned = res.is_pinned;
        state.currentChatInfo.pinned_at = res.pinned_at;
        updatePinChatButton();
      }
      const entry = state.chats.find((item) => item.chat && item.chat.id === chatId);
      if (entry) {
        entry.is_pinned = res.is_pinned;
        entry.pinned_at = res.pinned_at;
        state.chats = sortChatsByPinAndRecent(state.chats);
        actions.renderChatList();
      } else {
        await loadChats();
      }
      showToast(res.is_pinned ? 'Чат закреплен наверху списка' : 'Чат откреплен');
    } catch (err) {
      showToast(err?.message || 'Не удалось изменить закрепление чата');
    }
  }

  async function loadChats() {
    try {
      const q = dom.chatSearchInput.value.trim();
      const params = new URLSearchParams({ archived: String(state.showArchived) });
      if (q) params.set('q', q);
      const data = await api(`/chats/?${params.toString()}`);
      state.chats = data.items || [];
      actions.renderChatList();
      if (!state.currentChatId && state.chats.length > 0 && window.innerWidth > 720) {
        selectChat(state.chats[0].chat.id);
      }
    } catch {}
  }

  async function selectChat(chatId) {
    if (state.currentUser && state.currentChatId && state.currentChatId !== chatId) {
      writeChatDraft(localStorage, state.currentUser.id, state.currentChatId, dom.msgInput.value);
    }
    state.currentChatId = chatId;
    state.oldestLoadedId = null;
    state.hasMoreOlder = false;
    state.loadedMessages = [];
    state.windowEnd = null;
    state.isSearchView = false;
    state.unreadWhileScrolled = 0;
    state.chatLastReadAt = null;
    state.firstUnreadMsgId = null;
    state.selectionMode = false;
    state.selectedMsgIds.clear();
    actions.syncSelectionUi();
    actions.closeEmojiPicker();
    actions.hideMentionPopup();
    dom.appEl.classList.add('chat-open');
    dom.mobileBackBtn.classList.add('visible');
    if (state.currentUser) {
      dom.msgInput.value = readChatDraft(localStorage, state.currentUser.id, chatId);
      actions.autoResizeComposer();
    }
    actions.renderChatList();
    try {
      state.currentChatInfo = await api(`/chats/${chatId}`);
      state.chatLastReadAt = state.currentChatInfo.last_read_at || null;
      const title = state.currentChatInfo.title || `Чат #${chatId}`;
      dom.chatHeaderTitle.textContent = title;
      const membersList = state.currentChatInfo.members || [];
      const peerId = state.currentChatInfo.is_saved ? null : getDirectChatPeerId(state.currentChatInfo);
      const peerMember = peerId ? membersList.find((m) => Number(m.user_id) === Number(peerId)) : null;
      const headerAvPath = peerMember ? peerMember.avatar_path : state.currentChatInfo.avatar_path;
      dom.chatHeaderAvatar.classList.remove('hidden');
      applyAvatarElement(dom.chatHeaderAvatar, headerAvPath, title, chatId, media.fetchAvatarUrl);

      if (dom.chatHeaderLeft) {
        dom.chatHeaderLeft.classList.toggle('clickable', Boolean(peerId));
        dom.chatHeaderLeft.title = peerId ? 'Нажмите, чтобы открыть профиль собеседника' : '';
      }
      if (state.currentChatInfo.is_saved) {
        dom.chatHeaderMeta.textContent = 'Личные заметки и сохраненные сообщения';
      } else if (state.currentChatInfo.kind === 'direct' && peerId) {
        const presenceLabel = peerMember
          ? formatLastSeen(Boolean(peerMember.is_online), peerMember.last_seen_at)
          : 'Личный чат';
        dom.chatHeaderMeta.textContent = `Личный · ${presenceLabel}`;
      } else if (state.currentChatInfo.kind === 'channel') {
        dom.chatHeaderMeta.textContent = `Канал · подписчиков: ${membersList.length}`;
      } else {
        const onlineCount = membersList.filter((m) => m.is_online).length;
        dom.chatHeaderMeta.textContent = `${localizeChatKind(state.currentChatInfo.kind)} · участников: ${membersList.length} · онлайн: ${onlineCount}`;
      }
      actions.updateComposerWriteAccess();
      updatePinChatButton();
      updateMuteButton();
      applyPinnedState(state.currentChatInfo, { rerender: false });
    } catch {
      state.currentChatInfo = null;
      state.chatLastReadAt = null;
      if (dom.chatHeaderLeft) dom.chatHeaderLeft.classList.remove('clickable');
      actions.updateComposerWriteAccess();
      updatePinChatButton();
      updatePinnedBanner(null);
    }
    await actions.loadMessages(chatId);
  }

  async function openSavedMessages() {
    if (!state.currentUser) return;
    try {
      const savedChat = await api('/chats/saved', { method: 'POST', body: '{}' });
      state.activeFolder = 'all';
      state.showArchived = 0;
      syncSidebarTabs();
      await loadChats();
      await selectChat(savedChat.id);
    } catch (err) {
      showToast(err?.message || 'Не удалось открыть «Избранное»');
    }
  }

  function openGlobalSearch() {
    if (!state.currentUser) return;
    openQuickSwitcherModal({
      chats: state.chats,
      api,
      currentUser: state.currentUser,
      fetchAvatarUrl: media.fetchAvatarUrl,
      openModal,
      closeModal,
      showToast,
      onSelectChat: selectChat,
      onJumpToMessage: actions.jumpToChatMessage,
      onOpenDirectChat: async (chatId) => {
        await loadChats();
        await selectChat(chatId);
      },
    });
  }

  async function handlePendingInvite() {
    if (!state.pendingInviteToken || !state.currentUser) return;
    const token = state.pendingInviteToken;
    state.pendingInviteToken = null;
    try {
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete('invite');
      window.history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
    } catch {}
    try {
      const inviteInfo = await api(`/invites/${encodeURIComponent(token)}`);
      openInviteJoinModal({
        token,
        inviteInfo,
        api,
        fetchAvatarUrl: media.fetchAvatarUrl,
        openModal,
        closeModal,
        showToast,
        onJoined: async (joinedChatId) => {
          state.activeFolder = 'all';
          state.showArchived = 0;
          syncSidebarTabs();
          await loadChats();
          await selectChat(joinedChatId);
        },
      });
    } catch (err) {
      showToast(err?.message || 'Пригласительная ссылка недействительна или отозвана');
    }
  }

  async function loadNotifications() {
    try {
      const data = await api('/users/me/notifications?unread_only=0&limit=20');
      const unread = data.unread || 0;
      dom.notifCountEl.textContent = String(unread);
      dom.notifCountEl.classList.toggle('hidden', unread <= 0);
      return data.notifications || [];
    } catch {
      return [];
    }
  }

  function bindEvents() {
    dom.mobileBackBtn.addEventListener('click', () => {
      dom.appEl.classList.remove('chat-open');
      dom.mobileBackBtn.classList.remove('visible');
    });
    if (dom.quickSwitchBtn) dom.quickSwitchBtn.addEventListener('click', openGlobalSearch);
    if (dom.globalSearchBtn) dom.globalSearchBtn.addEventListener('click', openGlobalSearch);
    if (dom.savedChatBtn) {
      dom.savedChatBtn.addEventListener('click', () => {
        void openSavedMessages();
      });
    }
    if (dom.helpBtn) dom.helpBtn.addEventListener('click', () => openHelpModal({ openModal }));

    dom.chatSearchInput.addEventListener('input', () => loadChats());
    for (const btn of dom.folderTabButtons) {
      btn.addEventListener('click', () => {
        const nextFolder = btn.dataset.folder || 'all';
        const wasArchived = state.showArchived !== 0;
        state.activeFolder = nextFolder;
        state.showArchived = nextFolder === 'archived' ? 1 : 0;
        syncSidebarTabs();
        if (wasArchived !== (state.showArchived !== 0)) loadChats();
        else actions.renderChatList();
      });
    }
    if (dom.chatHeaderLeft) {
      dom.chatHeaderLeft.addEventListener('click', () => {
        const peerId = getDirectChatPeerId(state.currentChatInfo);
        if (peerId) showUserProfile(peerId);
      });
    }
    if (dom.sharedMediaBtn) {
      dom.sharedMediaBtn.addEventListener('click', () => {
        if (!state.currentChatId) return;
        void openSharedMediaModal({
          chatId: state.currentChatId,
          api,
          fetchFileBlob: media.fetchFileBlob,
          thumbUrlCache: state.thumbUrlCache,
          formatTime,
          openModal,
          closeModal,
          showToast,
          onOpenLightbox: actions.openLightbox,
          onJumpToMessage: (msgId) => actions.jumpToChatMessage(state.currentChatId, msgId),
        });
      });
    }
    if (dom.pinChatBtn) {
      dom.pinChatBtn.addEventListener('click', () => {
        if (state.currentChatId) void toggleChatPin(state.currentChatId);
      });
    }
    if (dom.muteChatBtn) {
      dom.muteChatBtn.addEventListener('click', async () => {
        if (!state.currentChatId) return;
        try {
          const res = await api(`/chats/${state.currentChatId}/mute`, {
            method: 'POST',
            body: JSON.stringify({}),
          });
          if (state.currentChatInfo) state.currentChatInfo.muted = res.muted;
          updateMuteButton();
          loadChats();
          showToast(res.muted ? 'Уведомления чата отключены' : 'Уведомления чата включены');
        } catch (err) {
          showToast(err.message);
        }
      });
    }
    dom.pinnedJumpBtn.addEventListener('click', () => {
      const targetId = dom.pinnedJumpBtn.dataset.msgId;
      if (!targetId) return;
      void actions.jumpToChatMessage(state.currentChatId, Number(targetId));
      if (state.pinnedList.length > 1) {
        state.activePinnedIdx = (state.activePinnedIdx + 1) % state.pinnedList.length;
        updatePinnedBanner();
      }
    });
    if (dom.pinnedListBtn) {
      dom.pinnedListBtn.addEventListener('click', () => {
        if (!state.currentChatId || state.pinnedList.length === 0) return;
        openPinnedMessagesModal({
          chatId: state.currentChatId,
          pinnedMessages: state.pinnedList,
          canUnpin: canPinInCurrentChat(),
          api,
          formatTime,
          openModal,
          closeModal,
          showToast,
          onJump: (msgId) => void actions.jumpToChatMessage(state.currentChatId, msgId),
          onPinnedUpdated: (res) => applyPinnedState(res),
        });
      });
    }
    dom.unpinBtn.addEventListener('click', async () => {
      if (!state.currentChatId) return;
      const activePinned = state.pinnedList[state.activePinnedIdx] || state.pinnedList[0];
      try {
        const res = await api(`/chats/${state.currentChatId}/pin`, {
          method: 'POST',
          body: JSON.stringify(
            activePinned && activePinned.id
              ? { message_id: activePinned.id, action: 'unpin' }
              : { message_id: null }
          ),
        });
        applyPinnedState(res);
        showToast('Сообщение откреплено');
      } catch (err) {
        showToast(err.message);
      }
    });
    dom.searchToggleBtn.addEventListener('click', () => {
      const visible = dom.searchBar.style.display === 'flex';
      dom.searchBar.style.display = visible ? 'none' : 'flex';
      if (!visible) dom.msgSearchInput.focus();
    });
    dom.msgSearchBtn.addEventListener('click', async () => {
      if (!state.currentChatId) return;
      const q = dom.msgSearchInput.value.trim();
      if (!q) return actions.loadMessages(state.currentChatId);
      try {
        state.isSearchView = true;
        const res = await api(`/chats/${state.currentChatId}/messages/search?q=${encodeURIComponent(q)}`);
        dom.messagesEl.innerHTML = '';
        const found = res.messages || [];
        if (found.length === 0) actions.renderEmptyState('search');
        else for (const m of found) actions.appendMessage(m);
      } catch (err) {
        showToast(err?.message || 'Не удалось выполнить поиск');
      }
    });
    dom.msgSearchClearBtn.addEventListener('click', () => {
      dom.msgSearchInput.value = '';
      dom.searchBar.style.display = 'none';
      if (state.currentChatId) actions.loadMessages(state.currentChatId);
    });
    dom.membersBtn.addEventListener('click', () => {
      if (!state.currentChatId) return;
      void openMembersModal({
        currentChatId: state.currentChatId,
        currentChatInfo: state.currentChatInfo,
        api,
        fetchAvatarUrl: media.fetchAvatarUrl,
        openModal,
        closeModal,
        showToast,
        onChanged: () => selectChat(state.currentChatId),
        onOpenUserProfile: showUserProfile,
      });
    });
    dom.chatSettingsBtn.addEventListener('click', () => {
      openChatSettingsModal({
        currentChatId: state.currentChatId,
        currentChatInfo: state.currentChatInfo,
        currentUser: state.currentUser,
        api,
        fetchAvatarUrl: media.fetchAvatarUrl,
        openModal,
        closeModal,
        showToast,
        onSaved: () => {
          loadChats();
          selectChat(state.currentChatId);
        },
        onTogglePinChat: toggleChatPin,
        onArchived: () => {
          state.currentChatId = null;
          state.currentChatInfo = null;
          actions.setSelectionMode(false);
          actions.closeEmojiPicker();
          actions.hideMentionPopup();
          dom.chatHeaderAvatar.classList.add('hidden');
          dom.chatHeaderTitle.textContent = 'Выберите чат';
          dom.chatHeaderMeta.textContent = '';
          if (dom.chatHeaderLeft) dom.chatHeaderLeft.classList.remove('clickable');
          actions.updateComposerWriteAccess();
          updatePinChatButton();
          updatePinnedBanner(null);
          loadChats();
          actions.renderEmptyState('no-chat');
        },
      });
    });
    dom.newChatBtn.addEventListener('click', () => {
      openNewChatModal({
        currentUser: state.currentUser,
        api,
        openModal,
        closeModal,
        onCreated: async (id) => {
          await loadChats();
          await selectChat(id);
        },
      });
    });
    dom.notifBtn.addEventListener('click', () => {
      void openNotificationsModal({
        loadNotifications,
        api,
        openModal,
        closeModal,
        showToast,
      });
    });
  }

  return {
    syncSidebarTabs,
    syncDocumentTitleAndUnreadTab,
    canPinInCurrentChat,
    applyPinnedState,
    showUserProfile,
    toggleChatPin,
    loadChats,
    selectChat,
    openGlobalSearch,
    handlePendingInvite,
    loadNotifications,
    bindEvents,
  };
}
