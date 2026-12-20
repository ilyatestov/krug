import {
  createApiClient,
  getAuthHeaders,
  getToken,
} from '/api.js';
import {
  enqueueOfflineMessage,
  filterChatsByFolder,
  filterChatsByWorkspace,
  getAdjacentChatId,
  getFilePreviewKind,
  readChatDraft,
  readOfflineQueue,
  removeOfflineMessagesByIds,
  setSidebarCollapsedPreference,
} from './format.js';
import { setButtonIcon } from './icons.js';
import {
  createAvatarElement,
  openAdminModal,
  openChatTasksModal,
  openHelpModal,
  openProfileModal,
  openWorkspacesModal,
} from './modals.js';
import { createChatListRenderer } from './chat-list.js';
import { createOfflineQueueController } from './offline.js';
import { initPwaInstall } from './pwa.js';
import { createRealtimeClient } from '/realtime.js';
import { createModalController, showToast } from './ui.js';
import {
  createAppState,
  createMediaTransport,
  formatTime,
  getDomRefs,
  initStaticIcons,
  localizeChatKind,
} from './state.js';
import { createLightboxController } from './lightbox.js';
import { createMessageItemBuilder } from './message-item.js';
import { createFeedController } from './feed.js';
import { createComposerController } from './composer.js';
import { createChatController } from './chat-header.js';
import { createAuthController } from './auth-ui.js';
import { createCallController } from './calls.js';
import { createRealtimeEventHandler } from './realtime-events.js';

const state = createAppState(window.location.search);
const dom = getDomRefs(document);
const { openModal, closeModal } = createModalController(dom.modalBackdrop, dom.modalTitle, dom.modalBody);

initStaticIcons(dom);

function syncAndroidTheme(theme) {
  if (window.KrugAndroid && typeof window.KrugAndroid.setThemeMode === 'function') {
    try {
      window.KrugAndroid.setThemeMode(theme);
    } catch {}
  }
}

function syncAndroidToken(token) {
  if (window.KrugAndroid && typeof window.KrugAndroid.syncAuthToken === 'function') {
    try {
      window.KrugAndroid.syncAuthToken(token || '');
    } catch {}
  }
}

function triggerFileSave(file, blob) {
  if (window.KrugAndroid && typeof window.KrugAndroid.saveBase64File === 'function') {
    const reader = new FileReader();
    reader.onloadend = () => {
      const raw = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = raw.indexOf(',');
      const b64 = commaIdx >= 0 ? raw.slice(commaIdx + 1) : raw;
      if (b64) {
        window.KrugAndroid.saveBase64File(file.filename, file.mime_type || 'application/octet-stream', b64);
      }
    };
    reader.readAsDataURL(blob);
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function canWriteInCurrentChat() {
  if (!state.currentChatInfo || !state.currentUser) return true;
  if (state.currentChatInfo.kind !== 'channel') return true;
  return state.currentUser.role === 'admin' || ['owner', 'admin'].includes(state.currentChatInfo.my_role);
}

const actions = {};

const api = createApiClient({
  onUnauthorized: () => {
    if (state.currentUser) actions.clearSession();
  },
});

const media = createMediaTransport({
  state,
  getAuthHeaders,
  getFilePreviewKind,
  openModal,
  triggerFileSave,
  showToast,
});

const offline = createOfflineQueueController({
  api,
  queueStore: {
    read: (userId) => readOfflineQueue(localStorage, userId),
    enqueue: (userId, chatId, payload) => enqueueOfflineMessage(localStorage, userId, chatId, payload),
    remove: (userId, ids) => removeOfflineMessagesByIds(localStorage, userId, ids),
  },
  getCurrentUser: () => state.currentUser,
  getCurrentChatId: () => state.currentChatId,
  loadMessages: (chatId) => actions.loadMessages(chatId),
  loadChats: () => actions.loadChats(),
  showToast,
  banner: dom.offlineBanner,
  navigatorRef: navigator,
  windowRef: window,
});

const realtimeEvents = createRealtimeEventHandler({
  state,
  dom,
  fetchAvatarUrl: media.fetchAvatarUrl,
  actions,
  showToast,
});

const realtime = createRealtimeClient({
  getToken,
  hasActiveSession: () => Boolean(state.currentUser),
  onStatusChange: (mode) => realtimeEvents.setWsStatus(mode),
  onEvent: (evt) => realtimeEvents.handleRealtimeEvent(evt),
  onConnected: () => {
    void offline.flush();
    if (typeof actions.syncActiveCalls === 'function') void actions.syncActiveCalls();
  },
  onReplayGap: () => {
    void actions.loadChats();
    void actions.loadNotifications();
    if (state.currentChatId && !state.isSearchView) {
      void actions.syncChatDelta();
    }
  },
});

const renderChatList = createChatListRenderer({
  documentRef: document,
  performanceRef: typeof performance !== 'undefined' ? performance : null,
  listElement: dom.chatlistEl,
  getChats: () => state.chats,
  getActiveFolder: () => state.activeFolder,
  getShowArchived: () => state.showArchived,
  getActiveWorkspaceId: () => state.activeWorkspaceId,
  getWorkspaces: () => state.workspaces,
  getCurrentChatId: () => state.currentChatId,
  getCurrentUser: () => state.currentUser,
  localStorageRef: localStorage,
  renderMetrics: state.renderMetrics,
  syncDocumentTitleAndUnreadTab: () => actions.syncDocumentTitleAndUnreadTab(),
  filterChatsByFolder,
  filterChatsByWorkspace,
  createAvatarElement,
  fetchAvatarUrl: media.fetchAvatarUrl,
  localizeChatKind,
  readChatDraft,
  selectChat: (chatId) => actions.selectChat(chatId),
  toggleChatPin: (chatId) => actions.toggleChatPin(chatId),
  setButtonIcon,
});

const lightbox = createLightboxController({
  state,
  dom,
  media,
  triggerFileSave,
  actions,
  showToast,
});

const chatController = createChatController({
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
});

const messageItem = createMessageItemBuilder({
  state,
  dom,
  api,
  formatTime,
  canWriteInCurrentChat,
  canPinInCurrentChat: chatController.canPinInCurrentChat,
  media,
  actions,
  openModal,
  closeModal,
  showToast,
});

const feed = createFeedController({
  state,
  dom,
  api,
  fetchAvatarUrl: media.fetchAvatarUrl,
  buildMessageElement: messageItem.buildMessageElement,
  actions,
  openModal,
  closeModal,
  showToast,
});

const composer = createComposerController({
  state,
  dom,
  api,
  getToken,
  offline,
  realtime,
  canWriteInCurrentChat,
  actions,
  openModal,
  closeModal,
  showToast,
});

const auth = createAuthController({
  state,
  dom,
  api,
  offline,
  realtime,
  media,
  actions,
  closeModal,
  showToast,
  onSyncTheme: syncAndroidTheme,
  onSyncToken: syncAndroidToken,
});

const calls = createCallController({
  state,
  dom,
  api,
  realtime,
  showToast,
});

Object.assign(actions, {
  renderChatList,
  syncSidebarTabs: chatController.syncSidebarTabs,
  syncDocumentTitleAndUnreadTab: chatController.syncDocumentTitleAndUnreadTab,
  applyPinnedState: chatController.applyPinnedState,
  showUserProfile: chatController.showUserProfile,
  toggleChatPin: chatController.toggleChatPin,
  loadChats: chatController.loadChats,
  selectChat: chatController.selectChat,
  openGlobalSearch: chatController.openGlobalSearch,
  handlePendingInvite: chatController.handlePendingInvite,
  loadNotifications: chatController.loadNotifications,
  buildPollCardElement: messageItem.buildPollCardElement,
  buildMessageElement: messageItem.buildMessageElement,
  updateScrollBottomButton: feed.updateScrollBottomButton,
  syncSelectionUi: feed.syncSelectionUi,
  setSelectionMode: feed.setSelectionMode,
  markRead: feed.markRead,
  loadMessages: feed.loadMessages,
  syncChatDelta: feed.syncChatDelta,
  renderEmptyState: feed.renderEmptyState,
  renderMessageWindow: feed.renderMessageWindow,
  appendMessage: feed.appendMessage,
  jumpToChatMessage: feed.jumpToChatMessage,
  autoResizeComposer: composer.autoResizeComposer,
  closeEmojiPicker: composer.closeEmojiPicker,
  hideMentionPopup: composer.hideMentionPopup,
  updateComposerWriteAccess: composer.updateComposerWriteAccess,
  openLightbox: lightbox.openLightbox,
  openLightboxForMessage: lightbox.openLightboxForMessage,
  clearSession: auth.clearSession,
  renderWorkspaceSelect: () => renderWorkspaceSelect(),
  loadWorkspaces: () => loadWorkspaces(),
  handleCallEvent: (msg) => calls.handleCallEvent(msg),
  syncActiveCalls: () => calls.syncActiveCalls(),
  resetCalls: () => calls.reset(),
});

function renderWorkspaceSelect() {
  if (!dom.workspaceSelect) return;
  dom.workspaceSelect.innerHTML = '';
  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = 'Все пространства';
  dom.workspaceSelect.appendChild(allOpt);
  for (const ws of state.workspaces || []) {
    const opt = document.createElement('option');
    opt.value = String(ws.id);
    opt.textContent = `${ws.name} (${ws.chat_count || 0})`;
    dom.workspaceSelect.appendChild(opt);
  }
  dom.workspaceSelect.value = state.activeWorkspaceId ? String(state.activeWorkspaceId) : '';
}

function selectWorkspace(nextWorkspaceId) {
  const parsed = nextWorkspaceId ? Number(nextWorkspaceId) : null;
  state.activeWorkspaceId = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  renderWorkspaceSelect();
  renderChatList();
}

async function loadWorkspaces() {
  if (!state.currentUser) return;
  try {
    const data = await api('/workspaces');
    state.workspaces = Array.isArray(data?.workspaces) ? data.workspaces : [];
    if (
      state.activeWorkspaceId &&
      !state.workspaces.some((w) => Number(w.id) === Number(state.activeWorkspaceId))
    ) {
      state.activeWorkspaceId = null;
    }
    renderWorkspaceSelect();
    renderChatList();
  } catch {}
}

auth.initThemeAndCompactMode();
dom.modalCloseBtn.addEventListener('click', closeModal);
dom.modalBackdrop.addEventListener('click', (e) => {
  if (e.target === dom.modalBackdrop) closeModal();
});
if (dom.sidebarToggleBtn) {
  dom.sidebarToggleBtn.addEventListener('click', () => {
    const collapsed = setSidebarCollapsedPreference(
      localStorage,
      !document.body.classList.contains('sidebar-collapsed')
    );
    document.body.classList.toggle('sidebar-collapsed', collapsed);
    dom.sidebarToggleBtn.setAttribute('aria-pressed', collapsed ? 'true' : 'false');
  });
}

offline.init();
auth.bindEvents();
chatController.bindEvents();
feed.bindEvents();
composer.bindEvents();
lightbox.bindEvents();

if (dom.callBtn) {
  dom.callBtn.addEventListener('click', () => {
    if (!state.currentChatId) return;
    void calls.startOrJoinCall(state.currentChatId, 'video');
  });
}

if (dom.tasksBtn) {
  dom.tasksBtn.addEventListener('click', () => {
    if (!state.currentChatId) return;
    void openChatTasksModal({
      chatId: state.currentChatId,
      state,
      api,
      openModal,
      showToast,
    });
  });
}

if (dom.workspaceSelect) {
  dom.workspaceSelect.addEventListener('change', () => {
    selectWorkspace(dom.workspaceSelect.value || null);
  });
}

if (dom.workspaceManageBtn) {
  dom.workspaceManageBtn.addEventListener('click', () => {
    void openWorkspacesModal({
      state,
      api,
      openModal,
      showToast,
      onSelectWorkspace: selectWorkspace,
      onWorkspacesChanged: () => {
        renderWorkspaceSelect();
        renderChatList();
      },
    });
  });
}

dom.profileBtn.addEventListener('click', () => {
  const hasAndroidSettings = Boolean(
    window.KrugAndroid && typeof window.KrugAndroid.openServerSettings === 'function'
  );
  void openProfileModal({
    currentUser: state.currentUser,
    setCurrentUser: (u) => {
      state.currentUser = u;
    },
    api,
    fetchAvatarUrl: media.fetchAvatarUrl,
    openModal,
    closeModal,
    showToast,
    enableWebPush: auth.enableWebPush,
    initSession: auth.initSession,
    hasAndroidSettings,
    onAndroidSettings: () => window.KrugAndroid.openServerSettings(),
    onSidebarCollapsedChange: (collapsed) => {
      if (dom.sidebarToggleBtn) {
        dom.sidebarToggleBtn.setAttribute('aria-pressed', collapsed ? 'true' : 'false');
      }
    },
    onProfileUpdated: () => {
      chatController.loadChats();
      if (state.currentChatId) chatController.selectChat(state.currentChatId);
    },
  });
});

dom.adminBtn.addEventListener('click', () => {
  void openAdminModal({
    currentUser: state.currentUser,
    renderMetrics: state.renderMetrics,
    api,
    getAuthHeaders,
    formatTime,
    openModal,
    closeModal,
    showToast,
    reopenAdmin: () => dom.adminBtn.click(),
  });
});

document.addEventListener('keydown', (e) => {
  const inField =
    document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);

  if (lightbox.handleKeydown(e)) return;

  if (e.key === 'Escape') {
    if (dom.emojiPicker && !dom.emojiPicker.classList.contains('hidden')) {
      composer.closeEmojiPicker(true);
    } else if (dom.modalBackdrop.style.display === 'flex') {
      closeModal();
    } else if (dom.searchBar.style.display === 'flex') {
      dom.searchBar.style.display = 'none';
    } else if (state.selectionMode) {
      feed.setSelectionMode(false);
    }
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && state.currentUser) {
    e.preventDefault();
    chatController.openGlobalSearch();
  } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && state.currentUser) {
    const wsChats = state.showArchived === 0
      ? filterChatsByWorkspace(state.chats, state.activeWorkspaceId, state.workspaces)
      : state.chats;
    const visibleChats = state.showArchived === 0 ? filterChatsByFolder(wsChats, state.activeFolder) : state.chats;
    const nextChatId = getAdjacentChatId(visibleChats, state.currentChatId, e.key === 'ArrowDown' ? 1 : -1);
    if (nextChatId !== null && nextChatId !== state.currentChatId) {
      e.preventDefault();
      void chatController.selectChat(nextChatId);
    }
  } else if (e.key === '/' && !inField && state.currentChatId) {
    e.preventDefault();
    dom.searchBar.style.display = 'flex';
    dom.msgSearchInput.focus();
  } else if (e.key === '?' && !inField) {
    e.preventDefault();
    openHelpModal({ openModal });
  }
});

initPwaInstall({
  installButton: dom.installPwaBtn,
  updateBanner: dom.swUpdateBanner,
  updateButton: dom.swUpdateBtn,
  dismissButton: dom.swUpdateDismissBtn,
  openModal,
  showToast,
});

if (
  dom.authSection &&
  window.KrugAndroid &&
  typeof window.KrugAndroid.openServerSettings === 'function'
) {
  const srvAuthBtn = document.createElement('button');
  srvAuthBtn.type = 'button';
  srvAuthBtn.className = 'secondary sm';
  srvAuthBtn.style.marginTop = '0.6rem';
  srvAuthBtn.textContent = 'Адрес сервера (Android)';
  srvAuthBtn.addEventListener('click', () => window.KrugAndroid.openServerSettings());
  dom.authSection.appendChild(srvAuthBtn);
}

auth.loadOAuthProviders();
auth.initSession();
