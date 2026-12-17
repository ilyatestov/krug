import {
  clearToken,
  createApiClient,
  getAuthHeaders,
  getToken,
  setToken,
} from '/api.js';
import {
  BoundedBlobUrlCache,
  DEFAULT_MESSAGE_WINDOW,
  EMOJI_LIST,
  QUICK_REACTIONS,
  applyMarkdownFormat,
  computeMessageGroupRoles,
  computeMessageWindow,
  countFolderUnread,
  countUnreadStats,
  enqueueOfflineMessage,
  extractActiveMention,
  extractInviteTokenFromSearch,
  filterChatsByFolder,
  filterUnreadChats,
  formatBytes,
  formatDayLabel,
  formatLastSeen,
  formatVoiceDuration,
  getAdjacentChatId,
  getAvatarInitials,
  getAvatarTone,
  getCompactModePreference,
  getFilePreviewKind,
  getFirstUnreadMessageId,
  getMessageDateKey,
  insertMention,
  isGroupedMessage,
  isSafeHttpUrl,
  normalizePinnedMessages,
  readChatDraft,
  readOfflineQueue,
  removeOfflineMessagesByIds,
  renderSafeMarkdownHtml,
  sortChatsByPinAndRecent,
  writeChatDraft,
} from '/format.js';
import { createIcon, setButtonIcon } from '/icons.js';
import {
  applyAvatarElement,
  createAvatarElement,
  openAdminModal,
  openAttachmentCaptionModal,
  openChatSettingsModal,
  openCreatePollModal,
  openForwardMessageModal,
  openHelpModal,
  openInviteJoinModal,
  openMembersModal,
  openNewChatModal,
  openNotificationsModal,
  openPinnedMessagesModal,
  openProfileModal,
  openQuickSwitcherModal,
  openReadersModal,
  openSharedMediaModal,
  openUserProfileModal,
} from '/modals.js';
import { createPollCardRenderer } from '/polls.js';
import { createRealtimeClient } from '/realtime.js';
import {
  createModalController,
  openMediaPreviewModal,
  showToast,
  uploadFileWithProgress,
} from '/ui.js';
import {
  buildVoicePlayerElement,
  createVoiceRecorder,
  isVoiceRecordingSupported,
} from '/voice.js';

let currentUser = null;
let currentChatId = null;
let currentChatInfo = null;
let chats = [];
let activeFolder = 'all';
let showArchived = 0;
let replyToMsg = null;
let realtimeTransport = 'off';
let typingTimer = null;
let lastTypingSentAt = 0;
let lastTypingActivity = '';
let offlineQueue = [];
let oldestLoadedId = null;
let hasMoreOlder = false;
let loadedMessages = [];
let windowEnd = null;
let isSearchView = false;
let unreadWhileScrolled = 0;
let chatLastReadAt = null;
let firstUnreadMsgId = null;
let mentionState = null;
let mentionMatches = [];
let mentionSelectedIdx = 0;
let pinnedList = [];
let activePinnedIdx = 0;
let selectionMode = false;
const selectedMsgIds = new Set();
let lightboxSlides = [];
let lightboxIndex = 0;
let pendingInviteToken = extractInviteTokenFromSearch(window.location.search);
const renderMetrics = { chatsMs: 0, messagesMs: 0 };
const thumbUrlCache = new BoundedBlobUrlCache(180);
const avatarBlobCache = new BoundedBlobUrlCache(100);
const avatarPending = new Map();

const $ = (id) => document.getElementById(id);
const authSection = $('auth');
const appEl = $('app');
const mainEl = $('main');
const chatlistEl = $('chatlist');
const messagesEl = $('messages');
const composerWrap = $('composerWrap');
const composerForm = $('composer');
const formatToolbar = $('formatToolbar');
const channelReadOnlyBar = $('channelReadOnlyBar');
const mentionPopup = $('mentionPopup');
const emojiPicker = $('emojiPicker');
const msgInput = $('msgInput');
const fileInput = $('fileInput');
const attachBtn = $('attachBtn');
const emojiBtn = $('emojiBtn');
const pollBtn = $('pollBtn');
const voiceBtn = $('voiceBtn');
const sendBtn = $('sendBtn');
const voiceRecordBar = $('voiceRecordBar');
const voiceRecordTimer = $('voiceRecordTimer');
const voiceCancelBtn = $('voiceCancelBtn');
const voiceSendBtn = $('voiceSendBtn');
const selectionBar = $('selectionBar');
const selectionCount = $('selectionCount');
const selectionForwardBtn = $('selectionForwardBtn');
const selectionDeleteBtn = $('selectionDeleteBtn');
const selectionCancelBtn = $('selectionCancelBtn');
const uInput = $('u');
const pInput = $('p');
const togglePassBtn = $('togglePassBtn');
const totpInput = $('totp');
const totpWrap = $('totpWrap');
const authErr = $('authErr');
const loginBtn = $('loginBtn');
const regBtn = $('regBtn');
const googleLoginBtn = $('googleLoginBtn');
const extraOAuthBtns = $('extraOAuthBtns');
const logoutBtn = $('logoutBtn');
const installPwaBtn = $('installPwaBtn');
const themeBtn = $('themeBtn');
const adminBtn = $('adminBtn');
const quickSwitchBtn = $('quickSwitchBtn');
const helpBtn = $('helpBtn');
const newChatBtn = $('newChatBtn');
const notifBtn = $('notifBtn');
const notifCountEl = $('notifCount');
const profileBtn = $('profileBtn');
const mobileBackBtn = $('mobileBackBtn');
const wsStatusEl = $('wsStatus');
const offlineBanner = $('offlineBanner');
const chatSearchWrap = $('chatSearchWrap');
const chatSearchInput = $('chatSearchInput');
const globalSearchBtn = $('globalSearchBtn');
const savedChatBtn = $('savedChatBtn');
const savedQuickLabel = $('savedQuickLabel');
const folderTabButtons = Array.from(document.querySelectorAll('#sidebarTabs .folder-tab'));
const tabFolderUnread = $('tabFolderUnread');
const chatHeaderLeft = document.querySelector('.chat-header-left');
const chatHeaderAvatar = $('chatHeaderAvatar');
const chatHeaderTitle = $('chatHeaderTitle');
const chatHeaderMeta = $('chatHeaderMeta');
const sharedMediaBtn = $('sharedMediaBtn');
const selectModeBtn = $('selectModeBtn');
const pinChatBtn = $('pinChatBtn');
const muteChatBtn = $('muteChatBtn');
const pinnedBanner = $('pinnedBanner');
const pinnedJumpBtn = $('pinnedJumpBtn');
const pinnedCountLabel = $('pinnedCountLabel');
const pinnedListBtn = $('pinnedListBtn');
const unpinBtn = $('unpinBtn');
const searchToggleBtn = $('searchToggleBtn');
const searchBar = $('searchBar');
const msgSearchInput = $('msgSearchInput');
const msgSearchBtn = $('msgSearchBtn');
const msgSearchClearBtn = $('msgSearchClearBtn');
const membersBtn = $('membersBtn');
const chatSettingsBtn = $('chatSettingsBtn');
const scrollBottomBtn = $('scrollBottomBtn');
const scrollUnreadBadge = $('scrollUnreadBadge');
const typingBar = $('typingBar');
const uploadProgressWrap = $('uploadProgressWrap');
const uploadProgressBar = $('uploadProgressBar');
const uploadProgressLabel = $('uploadProgressLabel');
const replyBanner = $('replyBanner');
const replyText = $('replyText');
const cancelReplyBtn = $('cancelReplyBtn');
const lightboxOverlay = $('lightboxOverlay');
const lightboxImg = $('lightboxImg');
const lightboxCounter = $('lightboxCounter');
const lightboxCaption = $('lightboxCaption');
const lightboxPrevBtn = $('lightboxPrevBtn');
const lightboxNextBtn = $('lightboxNextBtn');
const lightboxDownloadBtn = $('lightboxDownloadBtn');
const lightboxJumpBtn = $('lightboxJumpBtn');
const lightboxCloseBtn = $('lightboxCloseBtn');
const modalBackdrop = $('modalBackdrop');
const modalTitle = $('modalTitle');
const modalBody = $('modalBody');
const modalCloseBtn = $('modalCloseBtn');

const { openModal, closeModal } = createModalController(modalBackdrop, modalTitle, modalBody);

// Static crisp icon hydration
function initIcons() {
  if (chatSearchWrap) {
    chatSearchWrap.prepend(createIcon('search', 15));
  }
  if (globalSearchBtn) setButtonIcon(globalSearchBtn, 'search', '', 16);
  if (savedQuickLabel) savedQuickLabel.prepend(createIcon('bookmark', 15));
  if (mobileBackBtn) setButtonIcon(mobileBackBtn, 'chevronLeft', 'Чаты', 15);
  if (sharedMediaBtn) setButtonIcon(sharedMediaBtn, 'layers', '', 16);
  if (selectModeBtn) setButtonIcon(selectModeBtn, 'checkSquare', '', 16);
  if (pinChatBtn) setButtonIcon(pinChatBtn, 'pin', '', 16);
  if (searchToggleBtn) setButtonIcon(searchToggleBtn, 'search', '', 16);
  if (membersBtn) setButtonIcon(membersBtn, 'users', '', 16);
  if (chatSettingsBtn) setButtonIcon(chatSettingsBtn, 'settings', '', 16);
  if (attachBtn) setButtonIcon(attachBtn, 'paperclip', '', 18);
  if (emojiBtn) setButtonIcon(emojiBtn, 'smile', '', 18);
  if (pollBtn) setButtonIcon(pollBtn, 'poll', '', 18);
  if (voiceBtn) setButtonIcon(voiceBtn, 'mic', '', 18);
  if (sendBtn) setButtonIcon(sendBtn, 'send', '', 18);
  if (togglePassBtn) setButtonIcon(togglePassBtn, 'eye', '', 16);
  if (lightboxPrevBtn) setButtonIcon(lightboxPrevBtn, 'chevronLeft', '', 22);
  if (lightboxNextBtn) setButtonIcon(lightboxNextBtn, 'chevronRight', '', 22);
  if (scrollBottomBtn) {
    scrollBottomBtn.prepend(createIcon('arrowDown', 18));
  }
}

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

function updateThemeIcon() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  setButtonIcon(themeBtn, isDark ? 'sun' : 'moon', '', 16);
  themeBtn.title = isDark ? 'Переключить на светлую тему' : 'Переключить на темную тему';
  syncAndroidTheme(isDark ? 'dark' : 'light');
}

initIcons();

// Theme & compact feed initialization (non-sensitive UI preferences)
const savedTheme = localStorage.getItem('krug_theme') || 'light';
document.documentElement.setAttribute('data-theme', savedTheme);
document.body.classList.toggle('compact-feed', getCompactModePreference(localStorage));
updateThemeIcon();

const api = createApiClient({
  onUnauthorized: () => {
    if (currentUser) clearSession();
  },
});

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function localizeChatKind(kind) {
  if (kind === 'direct') return 'Личный';
  if (kind === 'channel') return 'Канал';
  if (kind === 'topic') return 'Тема';
  return 'Группа';
}

function autoResizeComposer() {
  if (!msgInput) return;
  msgInput.style.height = 'auto';
  const nextHeight = Math.min(140, Math.max(44, msgInput.scrollHeight));
  msgInput.style.height = `${nextHeight}px`;
}

function isNearBottom() {
  if (!messagesEl) return true;
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 140;
}

function updateScrollBottomButton() {
  if (!scrollBottomBtn || !messagesEl) return;
  const shouldShow = currentChatId && !isNearBottom() && loadedMessages.length > 0;
  scrollBottomBtn.classList.toggle('hidden', !shouldShow);
  if (!shouldShow) unreadWhileScrolled = 0;
  if (scrollUnreadBadge) {
    scrollUnreadBadge.textContent = String(unreadWhileScrolled);
    scrollUnreadBadge.classList.toggle('hidden', unreadWhileScrolled <= 0);
  }
}

modalCloseBtn.addEventListener('click', closeModal);
modalBackdrop.addEventListener('click', (e) => {
  if (e.target === modalBackdrop) closeModal();
});

function clearThumbCache() {
  thumbUrlCache.clear();
  avatarBlobCache.clear();
  avatarPending.clear();
}

function fetchAvatarUrl(avatarPath) {
  const clean = avatarPath ? String(avatarPath) : '';
  if (!clean) return Promise.resolve(null);
  const cached = avatarBlobCache.get(clean);
  if (cached) return Promise.resolve(cached);
  const inflight = avatarPending.get(clean);
  if (inflight) return inflight;
  const url = clean.includes('?') ? clean : `${clean}?preview=1`;
  const req = fetch(url, {
    headers: getAuthHeaders(),
    credentials: 'same-origin',
  })
    .then((res) => {
      if (!res.ok) throw new Error('Avatar fetch failed');
      return res.blob();
    })
    .then((blob) => {
      const objUrl = URL.createObjectURL(blob);
      avatarBlobCache.set(clean, objUrl);
      avatarPending.delete(clean);
      return objUrl;
    })
    .catch(() => {
      avatarPending.delete(clean);
      return null;
    });
  avatarPending.set(clean, req);
  return req;
}

function setWsStatus(modeOrConnected) {
  if (!wsStatusEl) return;
  const mode =
    modeOrConnected === true
      ? 'ws'
      : modeOrConnected === false
        ? 'off'
        : String(modeOrConnected || 'off');
  realtimeTransport = mode;
  wsStatusEl.classList.toggle('off', mode === 'off');
  wsStatusEl.classList.toggle('sse', mode === 'sse');
  if (mode === 'ws') {
    wsStatusEl.textContent = 'Онлайн';
    wsStatusEl.title = 'Соединение реального времени (WebSocket)';
  } else if (mode === 'sse') {
    wsStatusEl.textContent = 'Онлайн (SSE)';
    wsStatusEl.title = 'Резервный канал SSE (нажмите, чтобы повторить WebSocket)';
  } else {
    wsStatusEl.textContent = 'Переподкл…';
    wsStatusEl.title = 'Переподключение канала реального времени (нажмите для повтора)';
  }
}

function syncSidebarTabs() {
  for (const btn of folderTabButtons) {
    const f = btn.dataset.folder;
    const active = f === activeFolder;
    btn.classList.toggle('secondary', !active);
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  }
}

function syncDocumentTitleAndUnreadTab() {
  if (showArchived !== 0) return;
  const stats = countUnreadStats(chats);
  const fCounts = countFolderUnread(chats);
  if (tabFolderUnread) {
    tabFolderUnread.textContent = fCounts.unread > 0 ? `Новые (${fCounts.unread})` : 'Новые';
  }
  document.title = stats.totalMessages > 0 ? `(${stats.totalMessages}) Круг — чат` : 'Круг — чат';
}

function syncSelectionUi() {
  if (selectModeBtn) {
    selectModeBtn.classList.toggle('active', selectionMode);
  }
  if (!selectionBar) return;
  selectionBar.classList.toggle('hidden', !selectionMode);
  if (selectionCount) {
    selectionCount.textContent = `Выбрано: ${selectedMsgIds.size}`;
  }
  const hasSelection = selectedMsgIds.size > 0;
  if (selectionForwardBtn) selectionForwardBtn.disabled = !hasSelection;
  if (selectionDeleteBtn) selectionDeleteBtn.disabled = !hasSelection;
}

function setSelectionMode(enabled) {
  selectionMode = Boolean(enabled);
  if (!selectionMode) selectedMsgIds.clear();
  syncSelectionUi();
  if (currentChatId && loadedMessages.length > 0 && !isSearchView) {
    renderMessageWindow({ scrollTo: null });
  } else if (isSearchView) {
    document.querySelectorAll('.msg-row').forEach((row) => {
      row.classList.remove('selected');
      const chk = row.querySelector('.msg-select-chk');
      if (chk) chk.remove();
    });
  }
}

function closeEmojiPicker() {
  if (emojiPicker) emojiPicker.classList.add('hidden');
  if (emojiBtn) emojiBtn.classList.remove('active');
}

function initEmojiPicker() {
  if (!emojiPicker) return;
  emojiPicker.innerHTML = '';
  for (const emoji of EMOJI_LIST) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'emoji-picker-btn';
    btn.textContent = emoji;
    btn.setAttribute('aria-label', `Вставить ${emoji}`);
    btn.addEventListener('click', () => {
      if (!canWriteInCurrentChat()) return;
      const val = msgInput.value || '';
      const start = Number.isInteger(msgInput.selectionStart) ? msgInput.selectionStart : val.length;
      const end = Number.isInteger(msgInput.selectionEnd) ? msgInput.selectionEnd : start;
      msgInput.value = val.slice(0, start) + emoji + val.slice(end);
      const nextPos = start + emoji.length;
      msgInput.focus();
      msgInput.setSelectionRange(nextPos, nextPos);
      autoResizeComposer();
      if (currentUser && currentChatId) {
        writeChatDraft(localStorage, currentUser.id, currentChatId, msgInput.value);
      }
      closeEmojiPicker();
    });
    emojiPicker.appendChild(btn);
  }
}

function canWriteInCurrentChat() {
  if (!currentChatInfo || !currentUser) return true;
  if (currentChatInfo.kind !== 'channel') return true;
  return currentUser.role === 'admin' || ['owner', 'admin'].includes(currentChatInfo.my_role);
}

function updateComposerWriteAccess() {
  const writable = canWriteInCurrentChat();
  if (channelReadOnlyBar) channelReadOnlyBar.classList.toggle('hidden', writable || !currentChatId);
  if (composerForm) composerForm.classList.toggle('hidden', !writable);
  if (formatToolbar) formatToolbar.classList.toggle('hidden', !writable);
  if (!writable) {
    closeEmojiPicker();
    hideMentionPopup();
  }
}

function clearSession() {
  clearToken();
  syncAndroidToken('');
  currentUser = null;
  currentChatId = null;
  currentChatInfo = null;
  chats = [];
  activeFolder = 'all';
  showArchived = 0;
  replyToMsg = null;
  oldestLoadedId = null;
  hasMoreOlder = false;
  loadedMessages = [];
  windowEnd = null;
  isSearchView = false;
  unreadWhileScrolled = 0;
  chatLastReadAt = null;
  firstUnreadMsgId = null;
  mentionState = null;
  mentionMatches = [];
  pinnedList = [];
  activePinnedIdx = 0;
  selectionMode = false;
  selectedMsgIds.clear();
  syncSelectionUi();
  closeEmojiPicker();
  if (mentionPopup) mentionPopup.classList.add('hidden');
  clearThumbCache();
  realtime.disconnect();
  document.title = 'Круг — чат';
  if (tabFolderUnread) tabFolderUnread.textContent = 'Новые';
  syncSidebarTabs();
  updateComposerWriteAccess();
  wsStatusEl.classList.add('hidden');
  closeModal();
  pinnedBanner.style.display = 'none';
  uploadProgressWrap.style.display = 'none';
  chatHeaderAvatar.classList.add('hidden');
  chatHeaderTitle.textContent = 'Выберите чат';
  chatHeaderMeta.textContent = '';
  appEl.style.display = 'none';
  appEl.classList.remove('chat-open');
  mobileBackBtn.classList.remove('visible');
  authSection.style.display = 'block';
  logoutBtn.classList.add('hidden');
  adminBtn.classList.add('hidden');
  if (quickSwitchBtn) quickSwitchBtn.classList.add('hidden');
  chatlistEl.innerHTML = '';
  messagesEl.innerHTML = '';
  updateScrollBottomButton();
}

function showApp() {
  authSection.style.display = 'none';
  appEl.style.display = 'flex';
  logoutBtn.classList.remove('hidden');
  wsStatusEl.classList.remove('hidden');
  if (quickSwitchBtn) quickSwitchBtn.classList.remove('hidden');
  if (currentUser && currentUser.role === 'admin') {
    adminBtn.classList.remove('hidden');
  } else {
    adminBtn.classList.add('hidden');
  }
}

function canPinInCurrentChat() {
  if (!currentChatInfo || !currentUser) return false;
  if (currentChatInfo.kind === 'direct') return true;
  if (currentUser.role === 'admin') return true;
  return ['owner', 'admin'].includes(currentChatInfo.my_role);
}

function applyPinnedState(data, opts = { rerender: true }) {
  if (currentChatInfo && data && typeof data === 'object') {
    currentChatInfo.pinned_message_id = data.pinned_message_id ?? null;
    currentChatInfo.pinned_message_ids = Array.isArray(data.pinned_message_ids) ? data.pinned_message_ids : [];
    currentChatInfo.pinned_message = data.pinned_message || null;
    currentChatInfo.pinned_messages = Array.isArray(data.pinned_messages) ? data.pinned_messages : [];
  }
  pinnedList = normalizePinnedMessages(currentChatInfo || data);
  if (activePinnedIdx >= pinnedList.length) activePinnedIdx = 0;
  updatePinnedBanner();
  if (opts?.rerender !== false && currentChatId && loadedMessages.length > 0 && !isSearchView) {
    renderMessageWindow({ scrollTo: null });
  }
}

function updatePinnedBanner(explicitPinned) {
  if (explicitPinned !== undefined) {
    if (!explicitPinned) {
      pinnedList = [];
      activePinnedIdx = 0;
    } else if (Array.isArray(explicitPinned)) {
      pinnedList = explicitPinned.filter((p) => p && p.id);
      activePinnedIdx = 0;
    } else {
      pinnedList = [explicitPinned];
      activePinnedIdx = 0;
    }
  }
  const current = pinnedList[activePinnedIdx] || pinnedList[0] || null;
  if (!current || !current.id) {
    pinnedBanner.style.display = 'none';
    pinnedJumpBtn.textContent = '';
    pinnedJumpBtn.dataset.msgId = '';
    if (pinnedCountLabel) pinnedCountLabel.classList.add('hidden');
    if (pinnedListBtn) pinnedListBtn.classList.add('hidden');
    unpinBtn.classList.add('hidden');
    return;
  }
  pinnedBanner.style.display = 'flex';
  const sender = current.sender_username ? `${current.sender_username}: ` : '';
  pinnedJumpBtn.textContent = `Закреплено · ${sender}${current.body}`;
  pinnedJumpBtn.dataset.msgId = String(current.id);
  const multi = pinnedList.length > 1;
  if (pinnedCountLabel) {
    pinnedCountLabel.textContent = multi ? `${activePinnedIdx + 1} из ${pinnedList.length}` : '';
    pinnedCountLabel.classList.toggle('hidden', !multi);
  }
  if (pinnedListBtn) {
    pinnedListBtn.classList.toggle('hidden', !multi);
  }
  unpinBtn.classList.toggle('hidden', !canPinInCurrentChat());
}

function updateMuteButton() {
  if (!muteChatBtn) return;
  const muted = Boolean(currentChatInfo && currentChatInfo.muted);
  setButtonIcon(muteChatBtn, muted ? 'bellOff' : 'bell', '', 16);
  muteChatBtn.setAttribute('aria-label', muted ? 'Включить уведомления чата' : 'Отключить уведомления чата');
  muteChatBtn.title = muted ? 'Уведомления отключены' : 'Отключить уведомления чата';
}

function updatePinChatButton() {
  if (!pinChatBtn) return;
  const pinned = Boolean(currentChatInfo && currentChatInfo.is_pinned);
  setButtonIcon(pinChatBtn, 'pin', '', 16);
  pinChatBtn.classList.toggle('active', pinned);
  pinChatBtn.setAttribute('aria-label', pinned ? 'Открепить чат из верха списка' : 'Закрепить чат наверху');
  pinChatBtn.title = pinned ? 'Чат закреплен (нажмите, чтобы открепить)' : 'Закрепить чат наверху';
}

function getDirectChatPeerId(chatInfo) {
  if (!chatInfo || chatInfo.kind !== 'direct' || !Array.isArray(chatInfo.members)) return null;
  const meId = currentUser ? Number(currentUser.id) : 0;
  const peer = chatInfo.members.find((m) => Number(m.user_id) !== meId) || chatInfo.members[0];
  return peer ? peer.user_id : null;
}

function showUserProfile(userId) {
  if (!userId) return;
  void openUserProfileModal({
    userId,
    currentUser,
    api,
    fetchAvatarUrl,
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
    if (currentChatInfo && currentChatInfo.id === chatId) {
      currentChatInfo.is_pinned = res.is_pinned;
      currentChatInfo.pinned_at = res.pinned_at;
      updatePinChatButton();
    }
    const entry = chats.find((item) => item.chat && item.chat.id === chatId);
    if (entry) {
      entry.is_pinned = res.is_pinned;
      entry.pinned_at = res.pinned_at;
      chats = sortChatsByPinAndRecent(chats);
      renderChatList();
    } else {
      await loadChats();
    }
    showToast(res.is_pinned ? 'Чат закреплен наверху списка' : 'Чат откреплен');
  } catch (err) {
    showToast(err?.message || 'Не удалось изменить закрепление чата');
  }
}

function handleRealtimeEvent(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.event === 'new_message') {
    if (msg.chat_id === currentChatId && msg.message) {
      appendMessage(msg.message);
      if (currentUser && msg.message.sender_id !== currentUser.id) {
        markRead([msg.message.id]);
      }
    }
    loadChats();
    loadNotifications();
  } else if (msg.event === 'message_edited' && msg.chat_id === currentChatId && msg.message) {
    const idx = loadedMessages.findIndex((item) => item.id === msg.message.id);
    if (idx >= 0) {
      loadedMessages[idx] = msg.message;
      const existingRow = document.querySelector(`[data-msg-id="${msg.message.id}"]`)?.closest('.msg-row');
      if (existingRow && existingRow.parentNode) {
        const preservedRole = existingRow.dataset.groupRole || 'single';
        existingRow.replaceWith(buildMessageElement(msg.message, preservedRole));
      } else {
        loadMessages(currentChatId);
      }
    } else {
      loadMessages(currentChatId);
    }
  } else if (msg.event === 'chat_pinned' && msg.chat_id === currentChatId) {
    applyPinnedState(msg);
  } else if (msg.event === 'chat_updated' && msg.chat_id) {
    const entry = chats.find((item) => item.chat && item.chat.id === msg.chat_id);
    if (entry && msg.chat) {
      entry.chat = { ...entry.chat, ...msg.chat };
      renderChatList();
    }
    if (currentChatInfo && currentChatInfo.id === msg.chat_id && msg.chat) {
      currentChatInfo = { ...currentChatInfo, ...msg.chat };
      const title = currentChatInfo.title || `Чат #${currentChatId}`;
      chatHeaderTitle.textContent = title;
      const peerMember = currentChatInfo.kind === 'direct'
        ? (currentChatInfo.members || []).find((m) => Number(m.user_id) !== Number(currentUser?.id))
        : null;
      const avPath = peerMember ? peerMember.avatar_path : currentChatInfo.avatar_path;
      applyAvatarElement(chatHeaderAvatar, avPath, title, currentChatId, fetchAvatarUrl);
    }
  } else if (msg.event === 'user_updated' && msg.user_id) {
    let listChanged = false;
    for (const item of chats) {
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
    if (listChanged) renderChatList();
    if (currentChatInfo && Array.isArray(currentChatInfo.members)) {
      const m = currentChatInfo.members.find((item) => Number(item.user_id) === Number(msg.user_id));
      if (m) {
        m.avatar_path = msg.avatar_path ?? null;
        if (msg.display_name !== undefined) m.display_name = msg.display_name;
        if (currentChatInfo.kind === 'direct' && !currentChatInfo.is_saved) {
          if (msg.display_name !== undefined) {
            const nextTitle = msg.display_name || m.username || currentChatInfo.title;
            currentChatInfo.title = nextTitle;
            chatHeaderTitle.textContent = nextTitle;
          }
          applyAvatarElement(chatHeaderAvatar, msg.avatar_path ?? null, currentChatInfo.title, currentChatId, fetchAvatarUrl);
        }
      }
    }
    let feedNeedsRefresh = false;
    for (const lm of loadedMessages) {
      if (Number(lm.sender_id) === Number(msg.user_id)) {
        lm.sender_avatar_path = msg.avatar_path ?? null;
        feedNeedsRefresh = true;
      }
    }
    if (feedNeedsRefresh && !isSearchView) renderMessageWindow({ scrollTo: null });
  } else if (msg.event === 'poll_updated' && msg.chat_id === currentChatId && msg.poll) {
    const targetMsgId = msg.message_id || msg.poll.message_id;
    const targetMsg = loadedMessages.find((item) => item.id === targetMsgId);
    if (targetMsg) {
      const prevMyVotes = targetMsg.poll && Array.isArray(targetMsg.poll.my_option_ids)
        ? targetMsg.poll.my_option_ids
        : [];
      const isMyAction =
        currentUser &&
        Number(msg.voter_id) === Number(currentUser.id) &&
        Array.isArray(msg.poll.my_option_ids);
      targetMsg.poll = {
        ...msg.poll,
        my_option_ids: isMyAction ? msg.poll.my_option_ids : prevMyVotes,
      };
      const existingEl = document.querySelector(`[data-msg-id="${targetMsgId}"] .poll-card`);
      if (existingEl && existingEl.parentNode) {
        existingEl.replaceWith(buildPollCardElement(targetMsg));
      } else {
        loadMessages(currentChatId);
      }
    }
  } else if (msg.event === 'messages_read' && msg.chat_id === currentChatId) {
    const readStamp = msg.last_read_at || new Date().toISOString();
    const idSet = new Set(Array.isArray(msg.message_ids) ? msg.message_ids.map(Number) : []);
    let updatedAny = false;
    for (const item of loadedMessages) {
      if (!item.read_at && (idSet.has(item.id) || (item.created_at && item.created_at <= readStamp))) {
        item.read_at = readStamp;
        updatedAny = true;
      }
    }
    if (updatedAny && !isSearchView) {
      renderMessageWindow({ scrollTo: null });
    }
  } else if (
    (msg.event === 'message_deleted' ||
      msg.event === 'messages_deleted' ||
      msg.event === 'message_reaction') &&
    msg.chat_id === currentChatId
  ) {
    loadMessages(currentChatId);
  } else if (msg.event === 'session_revoked') {
    if (currentUser) {
      clearSession();
      showToast(msg.reason === 'user_blocked' ? 'Учетная запись заблокирована' : 'Сессия завершена');
    }
  } else if (msg.event === 'typing' && msg.chat_id === currentChatId) {
    if (!currentUser || Number(msg.user_id) !== Number(currentUser.id)) {
      const who = msg.username || 'Собеседник';
      typingBar.textContent =
        msg.activity === 'recording_voice' ? `${who} записывает голосовое…` : `${who} печатает…`;
      clearTimeout(typingTimer);
      typingTimer = setTimeout(() => {
        typingBar.textContent = '';
      }, 2200);
    }
  }
}

const realtime = createRealtimeClient({
  getToken,
  hasActiveSession: () => Boolean(currentUser),
  onStatusChange: (mode) => setWsStatus(mode),
  onEvent: (evt) => handleRealtimeEvent(evt),
  onConnected: () => {
    void flushOfflineQueue();
  },
});

async function openSavedMessages() {
  if (!currentUser) return;
  try {
    const savedChat = await api('/chats/saved', { method: 'POST', body: '{}' });
    activeFolder = 'all';
    showArchived = 0;
    syncSidebarTabs();
    await loadChats();
    await selectChat(savedChat.id);
  } catch (err) {
    showToast(err?.message || 'Не удалось открыть «Избранное»');
  }
}

async function jumpToChatMessage(chatId, messageId) {
  if (!chatId || !messageId) return;
  if (currentChatId !== chatId || isSearchView) {
    await selectChat(chatId);
  }
  let targetEl = document.querySelector(`[data-msg-id="${messageId}"]`);
  if (!targetEl) {
    const inMemIdx = loadedMessages.findIndex((item) => Number(item.id) === Number(messageId));
    if (inMemIdx >= 0) {
      windowEnd = Math.min(loadedMessages.length, Math.max(DEFAULT_MESSAGE_WINDOW, inMemIdx + 10));
      renderMessageWindow({ scrollTo: null });
    } else {
      try {
        const descRows = await api(`/chats/${chatId}/messages?order=desc&limit=50&before_id=${Number(messageId) + 1}`);
        const olderRows = Array.isArray(descRows) ? descRows.slice().reverse() : [];
        if (olderRows.length > 0) {
          const map = new Map(loadedMessages.map((item) => [item.id, item]));
          for (const row of olderRows) map.set(row.id, row);
          loadedMessages = Array.from(map.values()).sort((a, b) => a.id - b.id);
          oldestLoadedId = loadedMessages[0].id;
          const idx = loadedMessages.findIndex((item) => Number(item.id) === Number(messageId));
          windowEnd =
            idx >= 0
              ? Math.min(loadedMessages.length, Math.max(DEFAULT_MESSAGE_WINDOW, idx + 15))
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

function openGlobalSearch() {
  if (!currentUser) return;
  openQuickSwitcherModal({
    chats,
    api,
    currentUser,
    fetchAvatarUrl,
    openModal,
    closeModal,
    showToast,
    onSelectChat: selectChat,
    onJumpToMessage: jumpToChatMessage,
    onOpenDirectChat: async (chatId) => {
      await loadChats();
      await selectChat(chatId);
    },
  });
}

async function handlePendingInvite() {
  if (!pendingInviteToken || !currentUser) return;
  const token = pendingInviteToken;
  pendingInviteToken = null;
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
      fetchAvatarUrl,
      openModal,
      closeModal,
      showToast,
      onJoined: async (joinedChatId) => {
        activeFolder = 'all';
        showArchived = 0;
        syncSidebarTabs();
        await loadChats();
        await selectChat(joinedChatId);
      },
    });
  } catch (err) {
    showToast(err?.message || 'Пригласительная ссылка недействительна или отозвана');
  }
}

async function initSession() {
  try {
    const sess = await api('/auth/session');
    if (!sess || !sess.authenticated || !sess.user) {
      clearSession();
      if (pendingInviteToken && authErr) {
        authErr.style.color = 'var(--accent)';
        authErr.textContent = 'Войдите или зарегистрируйтесь, чтобы принять приглашение в чат';
      }
      return;
    }
    currentUser = sess.user;
    syncAndroidToken(getToken() || '');
    if (currentUser.theme && (currentUser.theme === 'light' || currentUser.theme === 'dark')) {
      document.documentElement.setAttribute('data-theme', currentUser.theme);
      localStorage.setItem('krug_theme', currentUser.theme);
      updateThemeIcon();
    }
    showApp();
    offlineQueue = readOfflineQueue(localStorage, currentUser.id);
    updateOfflineBanner();
    realtime.connect();
    await Promise.all([loadChats(), loadNotifications()]);
    if (!currentChatId && chats.length === 0) {
      renderEmptyState('no-chat');
    }
    if (navigator.onLine && offlineQueue.length > 0) {
      void flushOfflineQueue();
    }
    if (pendingInviteToken) {
      void handlePendingInvite();
    }
  } catch {
    clearSession();
    if (pendingInviteToken && authErr) {
      authErr.style.color = 'var(--accent)';
      authErr.textContent = 'Войдите или зарегистрируйтесь, чтобы принять приглашение в чат';
    }
  }
}

async function handleAuth(isRegister) {
  authErr.style.color = '';
  authErr.textContent = '';
  const username = uInput.value.trim();
  const password = pInput.value;
  const totpCode = totpInput.value.trim();
  if (!username || !password) {
    authErr.textContent = 'Введите имя пользователя и пароль';
    return;
  }
  try {
    if (isRegister) {
      await api('/auth/register', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
    }
    const data = await api('/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        username,
        password,
        totp_code: totpCode || undefined,
      }),
    });
    setToken(data.token);
    syncAndroidToken(data.token || '');
    pInput.value = '';
    totpInput.value = '';
    totpWrap.classList.add('hidden');
    await initSession();
  } catch (err) {
    if (err.data && err.data.two_factor_required) {
      totpWrap.classList.remove('hidden');
      totpInput.focus();
    }
    authErr.textContent = err.message;
  }
}

let firebaseClientAuthPromise = null;
async function getFirebaseClientAuth() {
  if (firebaseClientAuthPromise) return firebaseClientAuthPromise;
  firebaseClientAuthPromise = (async () => {
    const cfg = await api('/auth/firebase-config');
    if (!cfg || !cfg.apiKey || !cfg.projectId) {
      throw new Error('Вход через Google не настроен');
    }
    const [{ initializeApp, getApps, getApp }, { getAuth, GoogleAuthProvider, signInWithPopup }] = await Promise.all([
      import('https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js'),
      import('https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js'),
    ]);
    const fbApp = getApps().length ? getApp() : initializeApp(cfg);
    return { auth: getAuth(fbApp), GoogleAuthProvider, signInWithPopup };
  })();
  return firebaseClientAuthPromise;
}

async function handleGoogleLogin() {
  authErr.textContent = '';
  try {
    const { auth, GoogleAuthProvider, signInWithPopup } = await getFirebaseClientAuth();
    const provider = new GoogleAuthProvider();
    const cred = await signInWithPopup(auth, provider);
    const idToken = await cred.user.getIdToken();
    const data = await api('/auth/firebase', {
      method: 'POST',
      body: JSON.stringify({ idToken }),
    });
    setToken(data.token);
    syncAndroidToken(data.token || '');
    await initSession();
  } catch (err) {
    firebaseClientAuthPromise = null;
    authErr.textContent = err && err.message ? err.message : 'Не удалось войти через Google';
  }
}

async function loadOAuthProviders() {
  const box = $('oauthProvidersBox');
  if (!extraOAuthBtns) return;
  try {
    const data = await api('/auth/oauth/providers');
    extraOAuthBtns.innerHTML = '';
    let anyEnabled = false;
    for (const p of data.providers || []) {
      if (p.id === 'google') {
        if (p.enabled) anyEnabled = true;
        if (googleLoginBtn) googleLoginBtn.classList.toggle('hidden', !p.enabled);
        continue;
      }
      if (p.enabled) {
        anyEnabled = true;
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'secondary';
        b.textContent = `Войти через ${p.name}`;
        b.addEventListener('click', () => {
          window.location.href = `/auth/oauth/${encodeURIComponent(p.id)}/start?redirect=1`;
        });
        extraOAuthBtns.appendChild(b);
      }
    }
    if (box) box.classList.toggle('hidden', !anyEnabled);
  } catch {
    if (box) box.classList.add('hidden');
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) output[i] = raw.charCodeAt(i);
  return output;
}

async function enableWebPush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    showToast('Браузер не поддерживает Web Push');
    return;
  }
  if (typeof Notification !== 'undefined') {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      showToast('Доступ к уведомлениям запрещен');
      return;
    }
  }
  const { public_key } = await api('/users/me/push-vapid-key');
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(public_key),
  });
  const json = sub.toJSON();
  await api('/users/me/push-subscribe', {
    method: 'POST',
    body: JSON.stringify(json),
  });
  showToast('Web Push уведомления подключены');
}

async function loadChats() {
  try {
    const q = chatSearchInput.value.trim();
    const params = new URLSearchParams({ archived: String(showArchived) });
    if (q) params.set('q', q);
    const data = await api(`/chats/?${params.toString()}`);
    chats = data.items || [];
    renderChatList();
    if (!currentChatId && chats.length > 0 && window.innerWidth > 720) {
      selectChat(chats[0].chat.id);
    }
  } catch {}
}

function renderChatList() {
  if (typeof performance !== 'undefined' && performance.mark) {
    performance.mark('krug:renderChats:start');
  }
  syncDocumentTitleAndUnreadTab();
  chatlistEl.innerHTML = '';
  const visibleChats = showArchived === 0 ? filterChatsByFolder(chats, activeFolder) : chats;
  if (visibleChats.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'card-item muted-text';
    empty.style.margin = '0.6rem';
    empty.textContent = showArchived
      ? 'Архив пуст'
      : activeFolder === 'unread'
        ? 'Все чаты прочитаны'
        : activeFolder !== 'all'
          ? 'В этой папке пока нет чатов'
          : 'Нет чатов. Нажмите «+ Чат», чтобы создать первый.';
    chatlistEl.appendChild(empty);
    return;
  }
  const listFrag = document.createDocumentFragment();
  for (const item of visibleChats) {
    const c = item.chat;
    const unreadCount = Math.max(0, Number(item.unread_count || 0));
    const isPinned = Boolean(item.is_pinned);
    const row = document.createElement('div');
    row.className =
      'chat-item' +
      (c.id === currentChatId ? ' active' : '') +
      (unreadCount > 0 ? ' has-unread' : '') +
      (isPinned ? ' pinned' : '');

    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'chat-item-main';

    const titleText = c.title || `Чат #${c.id}`;
    const avPath = item.direct_peer?.avatar_path || c.avatar_path || null;
    const avatar = createAvatarElement(titleText, c.id, false, avPath, fetchAvatarUrl);

    const content = document.createElement('div');
    content.className = 'chat-item-content';

    const titleRow = document.createElement('div');
    titleRow.className = 'chat-item-title';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'chat-item-name';
    titleSpan.textContent = titleText;

    const isSaved = Boolean(item.is_saved || c.is_saved);
    const kindText = isSaved ? 'Заметки' : localizeChatKind(c.kind);
    const rightMeta = document.createElement('span');
    rightMeta.className = 'chat-item-meta-right';
    const kindSpan = document.createElement('span');
    kindSpan.className = 'chat-item-kind';
    kindSpan.textContent = item.muted ? `${kindText} · тихо` : kindText;
    rightMeta.appendChild(kindSpan);
    if (unreadCount > 0) {
      const badge = document.createElement('span');
      badge.className = 'unread-pill tabular-nums';
      badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
      rightMeta.appendChild(badge);
    }
    titleRow.append(titleSpan, rightMeta);

    const sub = document.createElement('div');
    sub.className = 'chat-item-sub tabular-nums';
    const draft = currentUser ? readChatDraft(localStorage, currentUser.id, c.id) : '';
    if (draft) {
      const hint = document.createElement('span');
      hint.className = 'chat-draft-hint';
      hint.textContent = `Черновик: ${draft.slice(0, 26)}`;
      sub.appendChild(hint);
    } else if (item.last_message_preview) {
      const lp = item.last_message_preview;
      if (typeof lp === 'string') {
        sub.textContent = lp;
      } else if (lp && typeof lp === 'object') {
        const senderPrefix = lp.sender_username ? `${lp.sender_username}: ` : '';
        sub.textContent = `${senderPrefix}${lp.body || ''}`;
      }
    } else {
      const metaText = `${c.topic ? c.topic + ' · ' : ''}${item.member_count || 1} уч.`;
      sub.textContent = metaText;
    }

    content.append(titleRow, sub);
    mainBtn.append(avatar, content);
    mainBtn.addEventListener('click', () => selectChat(c.id));

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = `chat-pin-btn${isPinned ? ' pinned' : ''}`;
    setButtonIcon(pinBtn, 'pin', '', 13);
    pinBtn.setAttribute('aria-label', isPinned ? `Открепить чат «${titleText}»` : `Закрепить чат «${titleText}»`);
    pinBtn.title = isPinned ? 'Открепить чат' : 'Закрепить чат наверху';
    pinBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void toggleChatPin(c.id);
    });

    row.append(mainBtn, pinBtn);
    listFrag.appendChild(row);
  }
  chatlistEl.appendChild(listFrag);
  if (typeof performance !== 'undefined' && performance.mark && performance.measure) {
    performance.mark('krug:renderChats:end');
    try {
      const m = performance.measure('krug:renderChats', 'krug:renderChats:start', 'krug:renderChats:end');
      renderMetrics.chatsMs = m.duration;
    } catch {}
  }
}

async function selectChat(chatId) {
  if (currentUser && currentChatId && currentChatId !== chatId) {
    writeChatDraft(localStorage, currentUser.id, currentChatId, msgInput.value);
  }
  currentChatId = chatId;
  oldestLoadedId = null;
  hasMoreOlder = false;
  loadedMessages = [];
  windowEnd = null;
  isSearchView = false;
  unreadWhileScrolled = 0;
  chatLastReadAt = null;
  firstUnreadMsgId = null;
  selectionMode = false;
  selectedMsgIds.clear();
  syncSelectionUi();
  closeEmojiPicker();
  hideMentionPopup();
  appEl.classList.add('chat-open');
  mobileBackBtn.classList.add('visible');
  if (currentUser) {
    msgInput.value = readChatDraft(localStorage, currentUser.id, chatId);
    autoResizeComposer();
  }
  renderChatList();
  try {
    currentChatInfo = await api(`/chats/${chatId}`);
    chatLastReadAt = currentChatInfo.last_read_at || null;
    const title = currentChatInfo.title || `Чат #${chatId}`;
    chatHeaderTitle.textContent = title;
    const membersList = currentChatInfo.members || [];
    const peerId = currentChatInfo.is_saved ? null : getDirectChatPeerId(currentChatInfo);
    const peerMember = peerId ? membersList.find((m) => Number(m.user_id) === Number(peerId)) : null;
    const headerAvPath = peerMember ? peerMember.avatar_path : currentChatInfo.avatar_path;
    chatHeaderAvatar.classList.remove('hidden');
    applyAvatarElement(chatHeaderAvatar, headerAvPath, title, chatId, fetchAvatarUrl);

    if (chatHeaderLeft) {
      chatHeaderLeft.classList.toggle('clickable', Boolean(peerId));
      chatHeaderLeft.title = peerId ? 'Нажмите, чтобы открыть профиль собеседника' : '';
    }
    if (currentChatInfo.is_saved) {
      chatHeaderMeta.textContent = 'Личные заметки и сохраненные сообщения';
    } else if (currentChatInfo.kind === 'direct' && peerId) {
      const presenceLabel = peerMember
        ? formatLastSeen(Boolean(peerMember.is_online), peerMember.last_seen_at)
        : 'Личный чат';
      chatHeaderMeta.textContent = `Личный · ${presenceLabel}`;
    } else if (currentChatInfo.kind === 'channel') {
      chatHeaderMeta.textContent = `Канал · подписчиков: ${membersList.length}`;
    } else {
      const onlineCount = membersList.filter((m) => m.is_online).length;
      chatHeaderMeta.textContent = `${localizeChatKind(currentChatInfo.kind)} · участников: ${membersList.length} · онлайн: ${onlineCount}`;
    }
    updateComposerWriteAccess();
    updatePinChatButton();
    updateMuteButton();
    applyPinnedState(currentChatInfo, { rerender: false });
  } catch {
    currentChatInfo = null;
    chatLastReadAt = null;
    if (chatHeaderLeft) chatHeaderLeft.classList.remove('clickable');
    updateComposerWriteAccess();
    updatePinChatButton();
    updatePinnedBanner(null);
  }
  await loadMessages(chatId);
}

async function markRead(messageIds) {
  if (!currentChatId || !messageIds.length) return;
  try {
    await api(`/chats/${currentChatId}/messages/read`, {
      method: 'POST',
      body: JSON.stringify({ message_ids: messageIds }),
    });
    const chatEntry = chats.find((item) => item.chat && item.chat.id === currentChatId);
    if (chatEntry && chatEntry.unread_count > 0) {
      chatEntry.unread_count = 0;
      renderChatList();
    }
  } catch {}
}

function renderEmptyState(mode) {
  messagesEl.innerHTML = '';
  const empty = document.createElement('div');
  empty.className = 'messages-empty';

  const iconBox = document.createElement('div');
  iconBox.className = 'empty-icon-box';
  iconBox.appendChild(createIcon(mode === 'search' ? 'search' : 'send', 24));

  const title = document.createElement('div');
  title.className = 'empty-title';
  const sub = document.createElement('div');
  sub.className = 'empty-sub';

  if (mode === 'search') {
    title.textContent = 'Ничего не найдено';
    sub.textContent = 'Попробуйте изменить поисковый запрос или сбросить фильтр.';
  } else if (mode === 'no-chat') {
    title.textContent = 'Создайте первый чат';
    sub.textContent = 'Нажмите «+ Чат» на панели слева, чтобы начать командную или личную переписку.';
  } else {
    title.textContent = 'Сообщений пока нет';
    sub.textContent = 'Напишите первое сообщение, перетащите файл в окно или вставьте изображение через Ctrl+V.';
  }

  empty.append(iconBox, title, sub);
  messagesEl.appendChild(empty);
}

function ensureOlderButton(hiddenInMemory = 0) {
  let wrap = document.getElementById('loadOlderWrap');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'loadOlderWrap';
    const btn = document.createElement('button');
    btn.id = 'loadOlderBtn';
    btn.type = 'button';
    btn.className = 'secondary sm';
    btn.addEventListener('click', loadOlderMessages);
    wrap.appendChild(btn);
    messagesEl.prepend(wrap);
  }
  const btn = document.getElementById('loadOlderBtn');
  if (btn) {
    btn.textContent =
      hiddenInMemory > 0
        ? `Показать ранние сообщения (в памяти: ${hiddenInMemory})`
        : 'Показать ранние сообщения';
  }
  wrap.style.display = hiddenInMemory > 0 || hasMoreOlder ? 'flex' : 'none';
}

function ensureNewerButton(hiddenNewer = 0) {
  let wrap = document.getElementById('loadNewerWrap');
  if (hiddenNewer <= 0) {
    if (wrap) wrap.style.display = 'none';
    return;
  }
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'loadNewerWrap';
    const btn = document.createElement('button');
    btn.id = 'loadNewerBtn';
    btn.type = 'button';
    btn.className = 'secondary sm';
    btn.addEventListener('click', () => {
      windowEnd = null;
      renderMessageWindow({ scrollTo: 'bottom' });
    });
    wrap.appendChild(btn);
    messagesEl.appendChild(wrap);
  }
  const btn = document.getElementById('loadNewerBtn');
  if (btn) {
    btn.textContent = `К последним сообщениям (скрыто: ${hiddenNewer})`;
  }
  wrap.style.display = 'flex';
  messagesEl.appendChild(wrap);
}

function createDayDivider(iso) {
  const div = document.createElement('div');
  div.className = 'day-divider';
  div.dataset.dateKey = getMessageDateKey(iso);
  div.textContent = formatDayLabel(iso);
  return div;
}

function createUnreadDivider() {
  const div = document.createElement('div');
  div.className = 'unread-divider';
  div.id = 'unreadDivider';
  const label = document.createElement('span');
  label.textContent = 'Новые сообщения';
  div.appendChild(label);
  return div;
}

function renderMessageWindow({ scrollTo = 'bottom', preserveScrollFromBottom = null } = {}) {
  const win = computeMessageWindow(loadedMessages.length, windowEnd, DEFAULT_MESSAGE_WINDOW);
  if (typeof performance !== 'undefined' && performance.mark) {
    performance.mark('krug:renderMessages:start');
  }
  messagesEl.innerHTML = '';
  ensureOlderButton(win.hiddenBefore);
  const visibleRows = loadedMessages.slice(win.start, win.end);
  if (visibleRows.length === 0) {
    renderEmptyState(isSearchView ? 'search' : 'empty');
  } else {
    const frag = document.createDocumentFragment();
    const roles = computeMessageGroupRoles(visibleRows, isSearchView ? null : firstUnreadMsgId);
    let prevDateKey = '';
    for (let i = 0; i < visibleRows.length; i += 1) {
      const m = visibleRows[i];
      const dateKey = getMessageDateKey(m.created_at);
      if (dateKey && dateKey !== prevDateKey) {
        frag.appendChild(createDayDivider(m.created_at));
        prevDateKey = dateKey;
      }
      if (!isSearchView && firstUnreadMsgId && m.id === firstUnreadMsgId) {
        frag.appendChild(createUnreadDivider());
      }
      frag.appendChild(buildMessageElement(m, roles[i]));
    }
    messagesEl.appendChild(frag);
  }
  ensureNewerButton(win.hiddenAfter);
  if (typeof performance !== 'undefined' && performance.mark && performance.measure) {
    performance.mark('krug:renderMessages:end');
    try {
      const m = performance.measure('krug:renderMessages', 'krug:renderMessages:start', 'krug:renderMessages:end');
      renderMetrics.messagesMs = m.duration;
    } catch {}
  }
  if (preserveScrollFromBottom !== null) {
    messagesEl.scrollTop = Math.max(0, messagesEl.scrollHeight - preserveScrollFromBottom);
  } else if (scrollTo === 'unread') {
    const divider = document.getElementById('unreadDivider');
    if (divider) {
      divider.scrollIntoView({ behavior: 'auto', block: 'center' });
    } else {
      messagesEl.scrollTop = messagesEl.scrollHeight;
      unreadWhileScrolled = 0;
    }
  } else if (scrollTo === 'bottom') {
    messagesEl.scrollTop = messagesEl.scrollHeight;
    unreadWhileScrolled = 0;
  }
  updateScrollBottomButton();
}

async function loadMessages(chatId) {
  try {
    isSearchView = false;
    const descRows = await api(`/chats/${chatId}/messages?order=desc&limit=50`);
    if (chatId !== currentChatId || isSearchView) return;
    const rows = Array.isArray(descRows) ? descRows.slice().reverse() : [];
    const fetchedIds = new Set(rows.map((r) => r.id));
    const maxFetchedId = rows.length > 0 ? rows[rows.length - 1].id : 0;
    const extraNewer = loadedMessages.filter(
      (m) => m.chat_id === chatId && !fetchedIds.has(m.id) && m.id > maxFetchedId
    );
    loadedMessages = rows.concat(extraNewer);
    windowEnd = null;
    hasMoreOlder = rows.length === 50;
    oldestLoadedId = loadedMessages.length > 0 ? loadedMessages[0].id : null;

    const chatEntry = chats.find((item) => item.chat && item.chat.id === chatId);
    const hasUnreadBanner =
      chatLastReadAt || (chatEntry && Number(chatEntry.unread_count || 0) > 0);
    if (hasUnreadBanner && firstUnreadMsgId === null) {
      firstUnreadMsgId = getFirstUnreadMessageId(loadedMessages, chatLastReadAt, currentUser?.id);
    }

    const toMark = [];
    for (const m of rows) {
      if (!m.read_at && currentUser && m.sender_id !== currentUser.id) {
        toMark.push(m.id);
      }
    }
    renderMessageWindow({ scrollTo: firstUnreadMsgId ? 'unread' : 'bottom' });
    if (toMark.length > 0) {
      markRead(toMark);
    } else if (chatEntry && Number(chatEntry.unread_count || 0) > 0) {
      const lastId = rows.length > 0 ? rows[rows.length - 1].id : null;
      if (lastId) markRead([lastId]);
    }
  } catch (err) {
    messagesEl.innerHTML = '';
    const e = document.createElement('div');
    e.className = 'muted-text';
    e.textContent = err.message;
    messagesEl.appendChild(e);
  }
}

async function loadOlderMessages() {
  if (!currentChatId || !oldestLoadedId) return;
  try {
    const prevHeight = messagesEl.scrollHeight;
    const curWin = computeMessageWindow(loadedMessages.length, windowEnd, DEFAULT_MESSAGE_WINDOW);
    if (curWin.hiddenBefore > 0) {
      const step = Math.floor(DEFAULT_MESSAGE_WINDOW / 2);
      const nextEnd = Math.max(DEFAULT_MESSAGE_WINDOW, curWin.end - step);
      windowEnd = nextEnd >= loadedMessages.length ? null : nextEnd;
      renderMessageWindow({ preserveScrollFromBottom: prevHeight });
      return;
    }

    const descRows = await api(`/chats/${currentChatId}/messages?order=desc&limit=50&before_id=${oldestLoadedId}`);
    const rows = Array.isArray(descRows) ? descRows.slice().reverse() : [];
    hasMoreOlder = rows.length === 50;
    if (rows.length > 0) {
      const existingIds = new Set(loadedMessages.map((m) => m.id));
      const uniqueOlder = rows.filter((m) => !existingIds.has(m.id));
      loadedMessages = uniqueOlder.concat(loadedMessages);
      oldestLoadedId = loadedMessages[0].id;
      if (loadedMessages.length > DEFAULT_MESSAGE_WINDOW) {
        windowEnd = Math.min(loadedMessages.length, DEFAULT_MESSAGE_WINDOW);
      } else {
        windowEnd = null;
      }
    }
    renderMessageWindow({ preserveScrollFromBottom: prevHeight });
  } catch (err) {
    showToast(err.message);
  }
}

async function fetchFileBlob(file, preview) {
  const res = await fetch(`/files/${file.id}?preview=${preview ? 1 : 0}`, {
    headers: getAuthHeaders(),
    credentials: 'same-origin',
  });
  if (!res.ok) throw new Error('Не удалось загрузить файл');
  return res.blob();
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

async function downloadOrPreviewFile(file, preview) {
  try {
    const kind = getFilePreviewKind(file.mime_type, file.filename);
    const canInline = preview && kind !== 'binary';
    const blob = await fetchFileBlob(file, canInline);
    if (canInline) {
      const blobUrl = URL.createObjectURL(blob);
      openMediaPreviewModal({
        file,
        blob,
        blobUrl,
        previewKind: kind,
        openModal,
        onDownload: () => triggerFileSave(file, blob),
      });
    } else {
      triggerFileSave(file, blob);
    }
  } catch (err) {
    showToast(err.message);
  }
}

function loadInlineImageThumbnail(file, imgEl) {
  const cached = thumbUrlCache.get(file.id);
  if (cached) {
    imgEl.src = cached;
    return;
  }
  fetchFileBlob(file, true)
    .then((blob) => {
      const url = URL.createObjectURL(blob);
      thumbUrlCache.set(file.id, url);
      imgEl.src = url;
    })
    .catch(() => {
      imgEl.style.display = 'none';
    });
}

function renderLightboxSlide() {
  if (!lightboxOverlay || lightboxSlides.length === 0) return;
  if (lightboxIndex < 0) lightboxIndex = 0;
  if (lightboxIndex >= lightboxSlides.length) lightboxIndex = lightboxSlides.length - 1;
  const slide = lightboxSlides[lightboxIndex];
  if (lightboxCounter) {
    lightboxCounter.textContent = `${lightboxIndex + 1} / ${lightboxSlides.length}`;
  }
  if (lightboxCaption) {
    lightboxCaption.textContent = slide.caption || slide.file?.filename || '';
  }
  if (lightboxPrevBtn) lightboxPrevBtn.classList.toggle('hidden', lightboxSlides.length <= 1);
  if (lightboxNextBtn) lightboxNextBtn.classList.toggle('hidden', lightboxSlides.length <= 1);
  if (lightboxJumpBtn) lightboxJumpBtn.classList.toggle('hidden', !slide.messageId);
  if (lightboxImg && slide.file) {
    const cached = thumbUrlCache.get(slide.file.id);
    if (cached) {
      lightboxImg.src = cached;
    } else {
      lightboxImg.removeAttribute('src');
      fetchFileBlob(slide.file, true)
        .then((blob) => {
          const url = URL.createObjectURL(blob);
          thumbUrlCache.set(slide.file.id, url);
          if (lightboxSlides[lightboxIndex]?.file?.id === slide.file.id) {
            lightboxImg.src = url;
          }
        })
        .catch(() => {});
    }
  }
}

function openLightbox(slides, startIndex = 0) {
  if (!lightboxOverlay || !Array.isArray(slides) || slides.length === 0) return;
  lightboxSlides = slides;
  lightboxIndex = Math.max(0, Math.min(slides.length - 1, Number(startIndex) || 0));
  lightboxOverlay.classList.remove('hidden');
  renderLightboxSlide();
}

function closeLightbox() {
  if (lightboxOverlay) lightboxOverlay.classList.add('hidden');
  if (lightboxImg) lightboxImg.removeAttribute('src');
  lightboxSlides = [];
  lightboxIndex = 0;
}

function openLightboxForMessage(messageId) {
  const imageSlides = loadedMessages
    .filter((item) => item && !item.is_deleted && item.file && getFilePreviewKind(item.file.mime_type, item.file.filename) === 'image')
    .map((item) => ({
      file: item.file,
      messageId: item.id,
      caption: item.body && !item.body.startsWith('Файл:') ? item.body : item.file.filename,
    }));
  const idx = imageSlides.findIndex((s) => Number(s.messageId) === Number(messageId));
  if (idx >= 0) {
    openLightbox(imageSlides, idx);
  }
}

async function toggleReaction(messageId, emoji) {
  try {
    await api(`/chats/${currentChatId}/messages/${messageId}/reactions`, {
      method: 'POST',
      body: JSON.stringify({ emoji }),
    });
    loadMessages(currentChatId);
  } catch (err) {
    showToast(err?.message || 'Не удалось обновить реакцию');
  }
}

const buildPollCardElement = createPollCardRenderer({
  api,
  getCurrentChatId: () => currentChatId,
  getCurrentUser: () => currentUser,
  getCurrentChatInfo: () => currentChatInfo,
  showToast,
});

function buildLinkPreviewCard(preview) {
  if (!preview || !isSafeHttpUrl(preview.url)) return null;
  const card = document.createElement('a');
  card.className = 'link-preview-card';
  card.href = preview.url;
  card.target = '_blank';
  card.rel = 'noopener noreferrer';

  const textWrap = document.createElement('div');
  textWrap.className = 'link-preview-text';

  if (preview.site_name) {
    const siteEl = document.createElement('div');
    siteEl.className = 'link-preview-site';
    siteEl.textContent = preview.site_name;
    textWrap.appendChild(siteEl);
  }
  if (preview.title) {
    const titleEl = document.createElement('div');
    titleEl.className = 'link-preview-title';
    titleEl.textContent = preview.title;
    textWrap.appendChild(titleEl);
  }
  if (preview.description) {
    const descEl = document.createElement('div');
    descEl.className = 'link-preview-desc';
    descEl.textContent = preview.description;
    textWrap.appendChild(descEl);
  }

  card.appendChild(textWrap);
  if (preview.image && isSafeHttpUrl(preview.image)) {
    const img = document.createElement('img');
    img.className = 'link-preview-thumb';
    img.src = preview.image;
    img.alt = preview.title || preview.site_name || '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => img.remove());
    card.appendChild(img);
  }
  return card;
}

function buildMessageElement(m, groupRole = 'single') {
  const isMe = currentUser && m.sender_id === currentUser.id;
  const role = ['single', 'start', 'mid', 'end'].includes(groupRole) ? groupRole : 'single';
  const showAvatar = role === 'single' || role === 'end';
  const showSenderName = role === 'single' || role === 'start';

  const row = document.createElement('div');
  const isSelected = selectionMode && selectedMsgIds.has(m.id);
  row.className = `msg-row${isMe ? ' me' : ''} group-${role}${selectionMode ? ' selecting' : ''}${isSelected ? ' selected' : ''}`;
  row.dataset.groupRole = role;

  if (selectionMode) {
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.className = 'msg-select-chk';
    chk.checked = isSelected;
    chk.setAttribute('aria-label', 'Выбрать сообщение');
    chk.addEventListener('change', () => {
      if (chk.checked) selectedMsgIds.add(m.id);
      else selectedMsgIds.delete(m.id);
      row.classList.toggle('selected', chk.checked);
      syncSelectionUi();
    });
    row.appendChild(chk);
  }

  if (!isMe) {
    if (showAvatar) {
      const senderLabel = m.sender_username || `#${m.sender_id}`;
      const avBtn = document.createElement('button');
      avBtn.type = 'button';
      avBtn.className = 'msg-avatar-btn';
      avBtn.setAttribute('aria-label', `Профиль: ${senderLabel}`);
      avBtn.title = `Открыть профиль (${senderLabel})`;
      avBtn.appendChild(createAvatarElement(senderLabel, m.sender_id, true, m.sender_avatar_path || null, fetchAvatarUrl));
      avBtn.addEventListener('click', () => showUserProfile(m.sender_id));
      row.appendChild(avBtn);
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'msg-avatar-spacer';
      spacer.setAttribute('aria-hidden', 'true');
      row.appendChild(spacer);
    }
  }

  const div = document.createElement('div');
  div.className = `msg${isMe ? ' me' : ''} group-${role}`;
  div.setAttribute('data-msg-id', String(m.id));

  if (!isMe && showSenderName) {
    const senderLabel = m.sender_username || `Пользователь #${m.sender_id}`;
    const senderBtn = document.createElement('button');
    senderBtn.type = 'button';
    senderBtn.className = 'msg-sender-btn';
    senderBtn.textContent = senderLabel;
    senderBtn.title = `Открыть профиль (${senderLabel})`;
    senderBtn.addEventListener('click', () => showUserProfile(m.sender_id));
    div.appendChild(senderBtn);
  }

  if (m.reply_preview) {
    const rq = document.createElement('div');
    rq.className = 'reply-quote';
    rq.textContent = `↪ ${m.reply_preview.body}`;
    div.appendChild(rq);
  }

  const hidePollFallbackBody = Boolean(m.poll && typeof m.body === 'string' && m.body.startsWith('📊 Опрос:'));
  const isVoiceMsg = Boolean(m.msg_type === 'voice' && m.file);
  const hideVoiceFallbackBody =
    isVoiceMsg && (!m.body || m.body === '🎤 Голосовое сообщение' || m.body.startsWith('Файл: voice_'));

  if (!hidePollFallbackBody && !hideVoiceFallbackBody) {
    const bodyEl = document.createElement('div');
    bodyEl.className = 'msg-body';
    bodyEl.innerHTML = renderSafeMarkdownHtml(m.body);
    div.appendChild(bodyEl);
  }

  if (m.link_preview) {
    const previewCard = buildLinkPreviewCard(m.link_preview);
    if (previewCard) div.appendChild(previewCard);
  }

  if (m.poll) {
    div.appendChild(buildPollCardElement(m));
  }

  if (isVoiceMsg) {
    div.appendChild(
      buildVoicePlayerElement({
        file: m.file,
        durationSec: m.voice_duration_sec,
        fetchFileBlob,
        thumbUrlCache,
        showToast,
      })
    );
  } else if (m.file) {
    const kind = getFilePreviewKind(m.file.mime_type, m.file.filename);
    const previewSupported = kind !== 'binary';
    if (kind === 'image') {
      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'msg-thumb-wrap';
      const img = document.createElement('img');
      img.className = 'msg-thumb';
      img.alt = m.file.filename;
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('click', () => openLightboxForMessage(m.id));
      loadInlineImageThumbnail(m.file, img);
      thumbWrap.appendChild(img);
      div.appendChild(thumbWrap);
    }

    const fileBtn = document.createElement('button');
    fileBtn.type = 'button';
    fileBtn.className = 'secondary sm msg-file-btn';
    fileBtn.textContent = `${m.file.filename} (${formatBytes(m.file.size)})`;
    fileBtn.addEventListener('click', () => downloadOrPreviewFile(m.file, previewSupported));
    div.appendChild(fileBtn);
  }

  if (m.reactions && Object.keys(m.reactions).length > 0) {
    const reactRow = document.createElement('div');
    reactRow.className = 'msg-reactions';
    for (const [emoji, count] of Object.entries(m.reactions)) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'reaction-chip tabular-nums';
      chip.textContent = `${emoji} ${count}`;
      chip.addEventListener('click', () => toggleReaction(m.id, emoji));
      reactRow.appendChild(chip);
    }
    div.appendChild(reactRow);
  }

  const meta = document.createElement('div');
  meta.className = 'meta tabular-nums';
  const edited = m.edited_at ? ' (изм.)' : '';
  const leftMeta = document.createElement('span');
  if (isMe && m.read_at && currentChatInfo && !currentChatInfo.is_saved) {
    leftMeta.textContent = `${formatTime(m.created_at)}${edited}`;
    const rBtn = document.createElement('button');
    rBtn.type = 'button';
    rBtn.className = 'msg-readers-btn';
    rBtn.textContent = '✓✓';
    rBtn.title = 'Кто прочитал';
    rBtn.setAttribute('aria-label', 'Посмотреть список прочитавших');
    rBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void openReadersModal({
        chatId: currentChatId,
        messageId: m.id,
        api,
        fetchAvatarUrl,
        formatTime,
        openModal,
        closeModal,
        showToast,
        onOpenUserProfile: showUserProfile,
      });
    });
    leftMeta.appendChild(rBtn);
  } else {
    const status = isMe ? (m.read_at ? ' ✓✓' : ' ✓') : '';
    leftMeta.textContent = `${formatTime(m.created_at)}${edited}${status}`;
  }
  meta.appendChild(leftMeta);
  div.appendChild(meta);

  const actions = document.createElement('div');
  actions.className = 'msg-actions';

  const mkIconAction = (iconName, ariaLabel, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'secondary sm';
    setButtonIcon(b, iconName, '', 13);
    b.setAttribute('aria-label', ariaLabel);
    b.title = ariaLabel;
    b.addEventListener('click', fn);
    return b;
  };

  if (canWriteInCurrentChat()) {
    actions.appendChild(
      mkIconAction('reply', 'Ответить', () => {
        replyToMsg = m;
        replyText.textContent = `Ответ на: ${m.body.slice(0, 60)}`;
        replyBanner.style.display = 'flex';
        msgInput.focus();
      })
    );
  }

  const thumbBtn = document.createElement('button');
  thumbBtn.type = 'button';
  thumbBtn.className = 'secondary sm';
  thumbBtn.textContent = '👍';
  thumbBtn.setAttribute('aria-label', 'Поставить 👍');
  thumbBtn.title = 'Поставить 👍';
  thumbBtn.addEventListener('click', () => toggleReaction(m.id, '👍'));
  actions.appendChild(thumbBtn);

  const pickerBtn = mkIconAction('smile', 'Выбрать реакцию', () => {
    const existing = actions.querySelector('.reaction-popover');
    if (existing) {
      existing.remove();
      return;
    }
    const pop = document.createElement('div');
    pop.className = 'reaction-popover';
    for (const emoji of QUICK_REACTIONS) {
      const eb = document.createElement('button');
      eb.type = 'button';
      eb.textContent = emoji;
      eb.addEventListener('click', () => {
        pop.remove();
        toggleReaction(m.id, emoji);
      });
      pop.appendChild(eb);
    }
    actions.appendChild(pop);
  });
  actions.appendChild(pickerBtn);

  actions.appendChild(
    mkIconAction('forward', 'Переслать сообщение', () =>
      openForwardMessageModal({
        message: m,
        chats,
        currentChatId,
        api,
        fetchAvatarUrl,
        openModal,
        closeModal,
        showToast,
        onForwarded: (targetId) => {
          if (targetId === currentChatId) loadMessages(currentChatId);
          else loadChats();
        },
      })
    )
  );

  actions.appendChild(
    mkIconAction('checkSquare', 'Выбрать сообщение', () => {
      selectedMsgIds.add(m.id);
      setSelectionMode(true);
    })
  );

  if (canPinInCurrentChat()) {
    const currentPinnedIds = Array.isArray(currentChatInfo?.pinned_message_ids)
      ? currentChatInfo.pinned_message_ids
      : (currentChatInfo?.pinned_message_id ? [currentChatInfo.pinned_message_id] : []);
    const isPinned = currentPinnedIds.includes(m.id);
    actions.appendChild(
      mkIconAction('pin', isPinned ? 'Открепить сообщение' : 'Закрепить сообщение', async () => {
        try {
          const res = await api(`/chats/${currentChatId}/pin`, {
            method: 'POST',
            body: JSON.stringify({ message_id: m.id, action: isPinned ? 'unpin' : 'pin' }),
          });
          applyPinnedState(res);
          showToast(isPinned ? 'Сообщение откреплено' : 'Сообщение закреплено');
        } catch (err) {
          showToast(err?.message || 'Не удалось изменить закрепление');
        }
      })
    );
  }

  actions.appendChild(
    mkIconAction('copy', 'Копировать текст', async () => {
      try {
        await navigator.clipboard.writeText(m.body);
        showToast('Текст скопирован');
      } catch {
        showToast('Не удалось скопировать текст');
      }
    })
  );

  if (isMe && canWriteInCurrentChat()) {
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'secondary sm';
    editBtn.textContent = '✎';
    editBtn.setAttribute('aria-label', 'Редактировать');
    editBtn.title = 'Редактировать';
    editBtn.addEventListener('click', () => {
      openModal('Редактировать сообщение', (body) => {
        const inp = document.createElement('textarea');
        inp.rows = 4;
        inp.value = m.body;
        const save = document.createElement('button');
        save.type = 'button';
        save.style.marginTop = '0.7rem';
        save.textContent = 'Сохранить';
        save.addEventListener('click', async () => {
          try {
            await api(`/chats/${currentChatId}/messages/${m.id}`, {
              method: 'PUT',
              body: JSON.stringify({ body: inp.value }),
            });
            closeModal();
            loadMessages(currentChatId);
          } catch (err) {
            showToast(err?.message || 'Не удалось сохранить изменения');
          }
        });
        body.append(inp, save);
        inp.focus();
      });
    });
    actions.appendChild(editBtn);
  }

  if (m.edited_at) {
    actions.appendChild(
      mkIconAction('history', 'История изменений', async () => {
        try {
          const res = await api(`/chats/${currentChatId}/messages/${m.id}/history`);
          openModal('История изменений', (body) => {
            if (!res.history || res.history.length === 0) {
              body.textContent = 'Нет истории';
              return;
            }
            const stack = document.createElement('div');
            stack.className = 'stack';
            for (const h of res.history) {
              const card = document.createElement('div');
              card.className = 'card-item tabular-nums';
              card.textContent = `${formatTime(h.edited_at)}: ${h.old_body}`;
              stack.appendChild(card);
            }
            body.appendChild(stack);
          });
        } catch (err) {
          showToast(err?.message || 'Не удалось загрузить историю изменений');
        }
      })
    );
  }

  const canDelete =
    isMe ||
    (currentChatInfo && ['owner', 'admin'].includes(currentChatInfo.my_role)) ||
    (currentUser && currentUser.role === 'admin');
  if (canDelete) {
    actions.appendChild(
      mkIconAction('trash', 'Удалить сообщение', async () => {
        try {
          await api(`/chats/${currentChatId}/messages/${m.id}`, { method: 'DELETE' });
          loadMessages(currentChatId);
        } catch (err) {
          showToast(err?.message || 'Не удалось удалить сообщение');
        }
      })
    );
  }

  div.appendChild(actions);
  row.appendChild(div);
  return row;
}

function appendMessage(m) {
  const wasNearBottom = isNearBottom();
  if (!isSearchView) {
    if (!loadedMessages.some((item) => item.id === m.id)) {
      loadedMessages.push(m);
      if (oldestLoadedId === null || m.id < oldestLoadedId) {
        oldestLoadedId = m.id;
      }
    }
    if (windowEnd !== null) {
      const win = computeMessageWindow(loadedMessages.length, windowEnd, DEFAULT_MESSAGE_WINDOW);
      ensureNewerButton(win.hiddenAfter);
      unreadWhileScrolled += 1;
      updateScrollBottomButton();
      return;
    }
  }
  if (document.querySelector(`[data-msg-id="${m.id}"]`)) return;
  const emptyState = messagesEl.querySelector('.messages-empty');
  if (emptyState) emptyState.remove();

  const newKey = getMessageDateKey(m.created_at);
  const dividers = messagesEl.querySelectorAll('.day-divider');
  const lastDivider = dividers.length > 0 ? dividers[dividers.length - 1] : null;
  const needDayDivider = newKey && (!lastDivider || lastDivider.dataset.dateKey !== newKey);

  let groupRole = 'single';
  const existingRows = messagesEl.querySelectorAll('.msg-row');
  const lastRow = existingRows.length > 0 ? existingRows[existingRows.length - 1] : null;
  if (!needDayDivider && lastRow) {
    const lastId = Number(lastRow.querySelector('[data-msg-id]')?.getAttribute('data-msg-id'));
    const prevMsg = loadedMessages.find((item) => Number(item.id) === lastId);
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
  if (newerWrap && newerWrap.parentNode === messagesEl) {
    if (needDayDivider) newerWrap.insertAdjacentElement('beforebegin', createDayDivider(m.created_at));
    newerWrap.insertAdjacentElement('beforebegin', rowEl);
  } else {
    if (needDayDivider) messagesEl.appendChild(createDayDivider(m.created_at));
    messagesEl.appendChild(rowEl);
  }

  const renderedMsgs = messagesEl.querySelectorAll('.msg-row');
  if (!isSearchView && renderedMsgs.length > DEFAULT_MESSAGE_WINDOW) {
    const excess = renderedMsgs.length - DEFAULT_MESSAGE_WINDOW;
    for (let i = 0; i < excess; i++) {
      renderedMsgs[i].remove();
    }
    const win = computeMessageWindow(loadedMessages.length, windowEnd, DEFAULT_MESSAGE_WINDOW);
    ensureOlderButton(win.hiddenBefore);
  }

  if (wasNearBottom || (currentUser && m.sender_id === currentUser.id)) {
    messagesEl.scrollTop = messagesEl.scrollHeight;
    unreadWhileScrolled = 0;
  } else {
    unreadWhileScrolled += 1;
  }
  updateScrollBottomButton();
}

async function loadNotifications() {
  try {
    const data = await api('/users/me/notifications?unread_only=0&limit=20');
    const unread = data.unread || 0;
    notifCountEl.textContent = String(unread);
    notifCountEl.classList.toggle('hidden', unread <= 0);
    return data.notifications || [];
  } catch {
    return [];
  }
}

async function sendPayload(payload) {
  const msg = await api(`/chats/${currentChatId}/messages`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  appendMessage(msg);
  loadChats();
}

async function uploadAndSendFile(file, opts = {}) {
  if (!file || !currentChatId) return;
  if (!canWriteInCurrentChat()) {
    showToast('В канале могут публиковать только администраторы');
    return;
  }
  const fd = new FormData();
  fd.append('upload', file);
  uploadProgressWrap.style.display = 'flex';
  uploadProgressBar.style.width = '0%';
  uploadProgressLabel.textContent = `${file.name}: 0%`;
  try {
    const uploaded = await uploadFileWithProgress(
      `/files/upload?chat_id=${currentChatId}`,
      fd,
      getToken(),
      (pct) => {
        uploadProgressBar.style.width = `${pct}%`;
        uploadProgressLabel.textContent = `${file.name}: ${pct}%`;
      }
    );
    const isVoice = opts.msgType === 'voice';
    const msgType = isVoice
      ? 'voice'
      : uploaded.mime_type && uploaded.mime_type.startsWith('image/')
        ? 'media'
        : 'file';
    const caption = opts.caption ? String(opts.caption).trim() : '';
    await sendPayload({
      body: isVoice ? '🎤 Голосовое сообщение' : (caption || `Файл: ${uploaded.filename}`),
      msg_type: msgType,
      file_id: uploaded.id,
      voice_duration_sec: isVoice ? opts.voiceDurationSec : undefined,
    });
  } catch (err) {
    showToast(err.message);
  } finally {
    setTimeout(() => {
      uploadProgressWrap.style.display = 'none';
      uploadProgressBar.style.width = '0%';
    }, 350);
  }
}

function promptAndUploadFile(file) {
  if (!file || !currentChatId) return;
  if (!canWriteInCurrentChat()) {
    showToast('В канале могут публиковать только администраторы');
    return;
  }
  const kind = getFilePreviewKind(file.type, file.name);
  const previewUrl = kind === 'image' ? URL.createObjectURL(file) : null;
  openAttachmentCaptionModal({
    file,
    previewUrl,
    initialCaption: '',
    openModal,
    closeModal,
    onSubmit: (caption) => {
      void uploadAndSendFile(file, { caption });
    },
  });
}

// Offline handling
let offlineFlushPromise = null;

function updateOfflineBanner() {
  const online = navigator.onLine;
  if (!online) {
    const queuedCount = offlineQueue.length;
    offlineBanner.textContent =
      queuedCount > 0
        ? `Нет соединения с сервером — в очереди сообщений: ${queuedCount}`
        : 'Нет соединения с сервером — сообщения будут отправлены при восстановлении сети';
    offlineBanner.style.display = 'block';
    return;
  }
  if (offlineQueue.length > 0 && currentUser) {
    offlineBanner.textContent = `Отправка отложенных сообщений (${offlineQueue.length})…`;
    offlineBanner.style.display = 'block';
    return;
  }
  offlineBanner.style.display = 'none';
}

async function flushOfflineQueue() {
  if (!currentUser || !navigator.onLine) return;
  offlineQueue = readOfflineQueue(localStorage, currentUser.id);
  if (offlineQueue.length === 0) {
    updateOfflineBanner();
    return;
  }
  if (offlineFlushPromise) return offlineFlushPromise;

  const userId = currentUser.id;
  offlineFlushPromise = (async () => {
    const snapshot = [...offlineQueue];
    const sentIds = [];
    for (const item of snapshot) {
      try {
        await api(`/chats/${item.chatId}/messages`, {
          method: 'POST',
          body: JSON.stringify(item.payload),
        });
        sentIds.push(item.id);
      } catch (err) {
        if (err && typeof err.status === 'number' && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
          sentIds.push(item.id);
        } else {
          break;
        }
      }
    }
    if (sentIds.length > 0) {
      offlineQueue = removeOfflineMessagesByIds(localStorage, userId, sentIds);
      if (currentChatId) void loadMessages(currentChatId);
      void loadChats();
      if (offlineQueue.length === 0) {
        showToast('Отложенные сообщения отправлены');
      }
    }
    updateOfflineBanner();
  })().finally(() => {
    offlineFlushPromise = null;
  });
  return offlineFlushPromise;
}

function updateOnlineState() {
  if (currentUser) {
    offlineQueue = readOfflineQueue(localStorage, currentUser.id);
  }
  updateOfflineBanner();
  if (navigator.onLine && offlineQueue.length > 0 && currentUser) {
    void flushOfflineQueue();
  }
}
window.addEventListener('online', updateOnlineState);
window.addEventListener('offline', updateOnlineState);
updateOfflineBanner();

// Listeners
loginBtn.addEventListener('click', () => handleAuth(false));
regBtn.addEventListener('click', () => handleAuth(true));
if (googleLoginBtn) {
  googleLoginBtn.addEventListener('click', handleGoogleLogin);
}
if (togglePassBtn) {
  togglePassBtn.addEventListener('click', () => {
    const showing = pInput.type === 'text';
    pInput.type = showing ? 'password' : 'text';
    setButtonIcon(togglePassBtn, showing ? 'eye' : 'eyeOff', '', 16);
    togglePassBtn.setAttribute('aria-label', showing ? 'Показать пароль' : 'Скрыть пароль');
  });
}
pInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    handleAuth(false);
  }
});

logoutBtn.addEventListener('click', async () => {
  realtime.disconnect();
  try {
    await api('/auth/logout', { method: 'POST' });
  } catch {}
  clearSession();
});

mobileBackBtn.addEventListener('click', () => {
  appEl.classList.remove('chat-open');
  mobileBackBtn.classList.remove('visible');
});

themeBtn.addEventListener('click', async () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('krug_theme', next);
  updateThemeIcon();
  if (currentUser) {
    try {
      await api('/users/me/theme', { method: 'PUT', body: JSON.stringify({ theme: next }) });
    } catch {}
  }
});

if (quickSwitchBtn) {
  quickSwitchBtn.addEventListener('click', openGlobalSearch);
}
if (globalSearchBtn) {
  globalSearchBtn.addEventListener('click', openGlobalSearch);
}
if (savedChatBtn) {
  savedChatBtn.addEventListener('click', () => {
    void openSavedMessages();
  });
}

if (helpBtn) {
  helpBtn.addEventListener('click', () => openHelpModal({ openModal }));
}

messagesEl.addEventListener('scroll', updateScrollBottomButton);
if (scrollBottomBtn) {
  scrollBottomBtn.addEventListener('click', () => {
    messagesEl.scrollTop = messagesEl.scrollHeight;
    unreadWhileScrolled = 0;
    updateScrollBottomButton();
  });
}

chatSearchInput.addEventListener('input', () => loadChats());
if (wsStatusEl) {
  wsStatusEl.addEventListener('click', () => {
    if (!currentUser) return;
    if (realtime.getMode() === 'ws') {
      showToast('Канал WebSocket уже активен');
      return;
    }
    realtime.reconnectNow();
    showToast('Повторное подключение к каналу связи…');
  });
}
for (const btn of folderTabButtons) {
  btn.addEventListener('click', () => {
    const nextFolder = btn.dataset.folder || 'all';
    const wasArchived = showArchived !== 0;
    activeFolder = nextFolder;
    showArchived = nextFolder === 'archived' ? 1 : 0;
    syncSidebarTabs();
    if (wasArchived !== (showArchived !== 0)) {
      loadChats();
    } else {
      renderChatList();
    }
  });
}

if (chatHeaderLeft) {
  chatHeaderLeft.addEventListener('click', () => {
    const peerId = getDirectChatPeerId(currentChatInfo);
    if (peerId) showUserProfile(peerId);
  });
}

if (sharedMediaBtn) {
  sharedMediaBtn.addEventListener('click', () => {
    if (!currentChatId) return;
    void openSharedMediaModal({
      chatId: currentChatId,
      api,
      fetchFileBlob,
      thumbUrlCache,
      formatTime,
      openModal,
      closeModal,
      showToast,
      onOpenLightbox: openLightbox,
      onJumpToMessage: (msgId) => jumpToChatMessage(currentChatId, msgId),
    });
  });
}

if (selectModeBtn) {
  selectModeBtn.addEventListener('click', () => {
    if (!currentChatId) return;
    setSelectionMode(!selectionMode);
  });
}

if (selectionCancelBtn) {
  selectionCancelBtn.addEventListener('click', () => setSelectionMode(false));
}

if (selectionForwardBtn) {
  selectionForwardBtn.addEventListener('click', () => {
    const ids = Array.from(selectedMsgIds);
    if (!currentChatId || ids.length === 0) return;
    openForwardMessageModal({
      messageIds: ids,
      chats,
      currentChatId,
      api,
      fetchAvatarUrl,
      openModal,
      closeModal,
      showToast,
      onForwarded: (targetId) => {
        setSelectionMode(false);
        if (targetId === currentChatId) loadMessages(currentChatId);
        else loadChats();
      },
    });
  });
}

if (selectionDeleteBtn) {
  selectionDeleteBtn.addEventListener('click', async () => {
    const ids = Array.from(selectedMsgIds);
    if (!currentChatId || ids.length === 0) return;
    selectionDeleteBtn.disabled = true;
    try {
      const res = await api(`/chats/${currentChatId}/messages/bulk-delete`, {
        method: 'POST',
        body: JSON.stringify({ message_ids: ids }),
      });
      setSelectionMode(false);
      showToast(`Удалено сообщений: ${res.deleted || 0}`);
      loadMessages(currentChatId);
      loadChats();
    } catch (err) {
      selectionDeleteBtn.disabled = false;
      showToast(err?.message || 'Не удалось удалить выбранные сообщения');
    }
  });
}

if (pinChatBtn) {
  pinChatBtn.addEventListener('click', () => {
    if (!currentChatId) return;
    void toggleChatPin(currentChatId);
  });
}

if (muteChatBtn) {
  muteChatBtn.addEventListener('click', async () => {
    if (!currentChatId) return;
    try {
      const res = await api(`/chats/${currentChatId}/mute`, { method: 'POST', body: JSON.stringify({}) });
      if (currentChatInfo) currentChatInfo.muted = res.muted;
      updateMuteButton();
      loadChats();
      showToast(res.muted ? 'Уведомления чата отключены' : 'Уведомления чата включены');
    } catch (err) {
      showToast(err.message);
    }
  });
}

pinnedJumpBtn.addEventListener('click', () => {
  const targetId = pinnedJumpBtn.dataset.msgId;
  if (!targetId) return;
  void jumpToChatMessage(currentChatId, Number(targetId));
  if (pinnedList.length > 1) {
    activePinnedIdx = (activePinnedIdx + 1) % pinnedList.length;
    updatePinnedBanner();
  }
});

if (pinnedListBtn) {
  pinnedListBtn.addEventListener('click', () => {
    if (!currentChatId || pinnedList.length === 0) return;
    openPinnedMessagesModal({
      chatId: currentChatId,
      pinnedMessages: pinnedList,
      canUnpin: canPinInCurrentChat(),
      api,
      formatTime,
      openModal,
      closeModal,
      showToast,
      onJump: (msgId) => void jumpToChatMessage(currentChatId, msgId),
      onPinnedUpdated: (res) => applyPinnedState(res),
    });
  });
}

unpinBtn.addEventListener('click', async () => {
  if (!currentChatId) return;
  const activePinned = pinnedList[activePinnedIdx] || pinnedList[0];
  try {
    const res = await api(`/chats/${currentChatId}/pin`, {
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

if (lightboxCloseBtn) lightboxCloseBtn.addEventListener('click', closeLightbox);
if (lightboxPrevBtn) {
  lightboxPrevBtn.addEventListener('click', () => {
    if (lightboxSlides.length <= 1) return;
    lightboxIndex = (lightboxIndex - 1 + lightboxSlides.length) % lightboxSlides.length;
    renderLightboxSlide();
  });
}
if (lightboxNextBtn) {
  lightboxNextBtn.addEventListener('click', () => {
    if (lightboxSlides.length <= 1) return;
    lightboxIndex = (lightboxIndex + 1) % lightboxSlides.length;
    renderLightboxSlide();
  });
}
if (lightboxDownloadBtn) {
  lightboxDownloadBtn.addEventListener('click', async () => {
    const slide = lightboxSlides[lightboxIndex];
    if (!slide?.file) return;
    try {
      const blob = await fetchFileBlob(slide.file, false);
      triggerFileSave(slide.file, blob);
    } catch (err) {
      showToast(err?.message || 'Не удалось скачать файл');
    }
  });
}
if (lightboxJumpBtn) {
  lightboxJumpBtn.addEventListener('click', () => {
    const slide = lightboxSlides[lightboxIndex];
    const targetId = slide?.messageId;
    closeLightbox();
    if (targetId && currentChatId) void jumpToChatMessage(currentChatId, targetId);
  });
}
if (lightboxOverlay) {
  lightboxOverlay.addEventListener('click', (e) => {
    if (e.target === lightboxOverlay || e.target.classList.contains('lightbox-stage')) {
      closeLightbox();
    }
  });
}

initEmojiPicker();
if (emojiBtn && emojiPicker) {
  emojiBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!canWriteInCurrentChat()) return;
    const isHidden = emojiPicker.classList.contains('hidden');
    emojiPicker.classList.toggle('hidden', !isHidden);
    emojiBtn.classList.toggle('active', isHidden);
  });
  document.addEventListener('click', (e) => {
    if (!emojiPicker.classList.contains('hidden') && !emojiPicker.contains(e.target) && !emojiBtn.contains(e.target)) {
      closeEmojiPicker();
    }
  });
}

cancelReplyBtn.addEventListener('click', () => {
  replyToMsg = null;
  replyBanner.style.display = 'none';
});

// Markdown format bar buttons
document.querySelectorAll('#formatToolbar button[data-md]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const kind = btn.getAttribute('data-md');
    const result = applyMarkdownFormat(msgInput.value, msgInput.selectionStart, msgInput.selectionEnd, kind);
    msgInput.value = result.value;
    msgInput.focus();
    msgInput.setSelectionRange(result.selectionStart, result.selectionEnd);
    autoResizeComposer();
    if (currentUser && currentChatId) {
      writeChatDraft(localStorage, currentUser.id, currentChatId, msgInput.value);
    }
  });
});

function hideMentionPopup() {
  mentionState = null;
  mentionMatches = [];
  mentionSelectedIdx = 0;
  if (mentionPopup) {
    mentionPopup.classList.add('hidden');
    mentionPopup.innerHTML = '';
  }
}

function applySelectedMention(idx) {
  const picked = mentionMatches[idx];
  if (!picked || !mentionState) return;
  const result = insertMention(msgInput.value, mentionState, picked.username);
  msgInput.value = result.value;
  msgInput.focus();
  msgInput.setSelectionRange(result.caret, result.caret);
  autoResizeComposer();
  if (currentUser && currentChatId) {
    writeChatDraft(localStorage, currentUser.id, currentChatId, msgInput.value);
  }
  hideMentionPopup();
}

function renderMentionPopup() {
  if (!mentionPopup) return;
  mentionPopup.innerHTML = '';
  if (!mentionMatches.length) {
    mentionPopup.classList.add('hidden');
    return;
  }
  if (mentionSelectedIdx >= mentionMatches.length) mentionSelectedIdx = 0;
  mentionMatches.forEach((member, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `mention-item${idx === mentionSelectedIdx ? ' active' : ''}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', idx === mentionSelectedIdx ? 'true' : 'false');

    const left = document.createElement('span');
    left.textContent = `@${member.username}`;
    const right = document.createElement('span');
    right.className = 'mention-item-sub';
    right.textContent = member.display_name || (member.is_online ? 'в сети' : '');
    btn.append(left, right);

    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      applySelectedMention(idx);
    });
    mentionPopup.appendChild(btn);
  });
  mentionPopup.classList.remove('hidden');
}

function updateMentionPopup() {
  if (!mentionPopup || !currentChatInfo || !Array.isArray(currentChatInfo.members)) {
    hideMentionPopup();
    return;
  }
  const active = extractActiveMention(msgInput.value, msgInput.selectionStart);
  if (!active) {
    hideMentionPopup();
    return;
  }
  const q = active.query.toLowerCase();
  const matches = currentChatInfo.members
    .filter((m) => {
      if (!m || !m.username) return false;
      if (currentUser && Number(m.user_id) === Number(currentUser.id)) return false;
      if (!q) return true;
      const u = String(m.username).toLowerCase();
      const d = String(m.display_name || '').toLowerCase();
      return u.includes(q) || d.includes(q);
    })
    .slice(0, 6);

  if (matches.length === 0) {
    hideMentionPopup();
    return;
  }
  mentionState = active;
  mentionMatches = matches;
  mentionSelectedIdx = 0;
  renderMentionPopup();
}

function sendTypingSignal(activity = 'typing') {
  const now = Date.now();
  if (!currentChatId) return;
  if (activity === lastTypingActivity && now - lastTypingSentAt < 1200) return;
  lastTypingSentAt = now;
  lastTypingActivity = activity;
  if (!realtime.sendWs({ event: 'typing', chat_id: currentChatId, activity }) && realtimeTransport === 'sse') {
    void api(`/chats/${currentChatId}/typing`, {
      method: 'POST',
      body: JSON.stringify({ activity }),
    }).catch(() => {});
  }
}

msgInput.addEventListener('input', () => {
  autoResizeComposer();
  updateMentionPopup();
  if (currentUser && currentChatId) {
    writeChatDraft(localStorage, currentUser.id, currentChatId, msgInput.value);
    renderChatList();
  }
  sendTypingSignal('typing');
});

msgInput.addEventListener('click', () => {
  updateMentionPopup();
});

msgInput.addEventListener('blur', () => {
  setTimeout(() => hideMentionPopup(), 120);
});

msgInput.addEventListener('keydown', (e) => {
  if (mentionMatches.length > 0 && mentionPopup && !mentionPopup.classList.contains('hidden')) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      mentionSelectedIdx = (mentionSelectedIdx + 1) % mentionMatches.length;
      renderMentionPopup();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      mentionSelectedIdx = (mentionSelectedIdx - 1 + mentionMatches.length) % mentionMatches.length;
      renderMentionPopup();
      return;
    }
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
      e.preventDefault();
      applySelectedMention(mentionSelectedIdx);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      hideMentionPopup();
      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (typeof composerForm.requestSubmit === 'function') {
      composerForm.requestSubmit();
    } else {
      composerForm.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    }
  }
});

msgInput.addEventListener('paste', (e) => {
  if (!currentChatId || !e.clipboardData || !canWriteInCurrentChat()) return;
  const items = Array.from(e.clipboardData.items || []);
  const imgItem = items.find((item) => item.kind === 'file' && item.type.startsWith('image/'));
  if (!imgItem) return;
  const file = imgItem.getAsFile();
  if (file) {
    e.preventDefault();
    const namedFile =
      file.name && file.name !== 'image.png'
        ? file
        : new File([file], `screenshot_${Date.now()}.png`, { type: file.type || 'image/png' });
    promptAndUploadFile(namedFile);
  }
});

// Drag-and-drop file upload inside chat pane
let dragDepth = 0;
if (mainEl) {
  mainEl.addEventListener('dragenter', (e) => {
    if (!currentChatId || !canWriteInCurrentChat() || !e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    dragDepth += 1;
    mainEl.classList.add('drag-active');
  });
  mainEl.addEventListener('dragover', (e) => {
    if (!currentChatId || !canWriteInCurrentChat() || !e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
  });
  mainEl.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) mainEl.classList.remove('drag-active');
  });
  mainEl.addEventListener('drop', (e) => {
    dragDepth = 0;
    mainEl.classList.remove('drag-active');
    if (!currentChatId || !canWriteInCurrentChat() || !e.dataTransfer || !e.dataTransfer.files || e.dataTransfer.files.length === 0) return;
    e.preventDefault();
    promptAndUploadFile(e.dataTransfer.files[0]);
  });
}

composerForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  hideMentionPopup();
  const body = msgInput.value.trim();
  if (!body || !currentChatId) return;
  const payload = { body, reply_to: replyToMsg ? replyToMsg.id : undefined };
  msgInput.value = '';
  autoResizeComposer();
  if (currentUser) {
    writeChatDraft(localStorage, currentUser.id, currentChatId, '');
    renderChatList();
  }
  replyToMsg = null;
  replyBanner.style.display = 'none';

  if (!navigator.onLine) {
    if (currentUser) {
      offlineQueue = enqueueOfflineMessage(localStorage, currentUser.id, currentChatId, payload);
    } else {
      offlineQueue.push({ id: String(Date.now()), chatId: currentChatId, payload });
    }
    updateOfflineBanner();
    showToast('Сохранено в очередь до появления сети');
    return;
  }

  try {
    await sendPayload(payload);
  } catch (err) {
    if (err && typeof err.status === 'number') {
      msgInput.value = body;
      autoResizeComposer();
      if (currentUser) {
        writeChatDraft(localStorage, currentUser.id, currentChatId, body);
        renderChatList();
      }
      showToast(err.message);
    } else if (currentUser) {
      offlineQueue = enqueueOfflineMessage(localStorage, currentUser.id, currentChatId, payload);
      updateOfflineBanner();
      showToast('Сеть недоступна — сообщение сохранено в очередь');
    } else {
      showToast(err.message);
    }
  }
});

attachBtn.addEventListener('click', () => {
  if (!currentChatId) return;
  fileInput.click();
});

if (pollBtn) {
  pollBtn.addEventListener('click', () => {
    if (!currentChatId) return;
    openCreatePollModal({
      currentChatId,
      api,
      openModal,
      closeModal,
      showToast,
      onCreated: (createdMsg) => {
        if (createdMsg) appendMessage(createdMsg);
        loadChats();
      },
    });
  });
}

const voiceRecorder = createVoiceRecorder({
  onTick: (sec) => {
    if (voiceRecordTimer) voiceRecordTimer.textContent = formatVoiceDuration(sec);
    sendTypingSignal('recording_voice');
  },
  onFinish: (file, durationSec) => {
    if (voiceRecordBar) voiceRecordBar.classList.add('hidden');
    if (voiceBtn) {
      voiceBtn.classList.remove('recording');
      setButtonIcon(voiceBtn, 'mic', '', 18);
    }
    void uploadAndSendFile(file, { msgType: 'voice', voiceDurationSec: durationSec });
  },
  onCancel: () => {
    if (voiceRecordBar) voiceRecordBar.classList.add('hidden');
    if (voiceBtn) {
      voiceBtn.classList.remove('recording');
      setButtonIcon(voiceBtn, 'mic', '', 18);
    }
  },
  onError: (err) => {
    if (voiceRecordBar) voiceRecordBar.classList.add('hidden');
    if (voiceBtn) {
      voiceBtn.classList.remove('recording');
      setButtonIcon(voiceBtn, 'mic', '', 18);
    }
    showToast(err?.message || 'Ошибка записи голосового сообщения');
  },
});

if (voiceBtn) {
  voiceBtn.addEventListener('click', async () => {
    if (!currentChatId || !canWriteInCurrentChat()) return;
    if (voiceRecorder.isRecording()) {
      voiceRecorder.stop();
      return;
    }
    if (!isVoiceRecordingSupported()) {
      showToast('Браузер не поддерживает запись голосовых сообщений');
      return;
    }
    try {
      await voiceRecorder.start();
      if (voiceRecordBar) voiceRecordBar.classList.remove('hidden');
      voiceBtn.classList.add('recording');
      setButtonIcon(voiceBtn, 'stop', '', 18);
      sendTypingSignal('recording_voice');
    } catch (err) {
      showToast(err?.message || 'Не удалось начать запись голосового сообщения');
    }
  });
}

if (voiceCancelBtn) {
  voiceCancelBtn.addEventListener('click', () => {
    voiceRecorder.cancel();
  });
}

if (voiceSendBtn) {
  voiceSendBtn.addEventListener('click', () => {
    voiceRecorder.stop();
  });
}

fileInput.addEventListener('change', () => {
  const file = fileInput.files && fileInput.files[0];
  fileInput.value = '';
  if (file) promptAndUploadFile(file);
});

searchToggleBtn.addEventListener('click', () => {
  const visible = searchBar.style.display === 'flex';
  searchBar.style.display = visible ? 'none' : 'flex';
  if (!visible) msgSearchInput.focus();
});

msgSearchBtn.addEventListener('click', async () => {
  if (!currentChatId) return;
  const q = msgSearchInput.value.trim();
  if (!q) return loadMessages(currentChatId);
  try {
    isSearchView = true;
    const res = await api(`/chats/${currentChatId}/messages/search?q=${encodeURIComponent(q)}`);
    messagesEl.innerHTML = '';
    const found = res.messages || [];
    if (found.length === 0) {
      renderEmptyState('search');
    } else {
      for (const m of found) appendMessage(m);
    }
  } catch (err) {
    showToast(err?.message || 'Не удалось выполнить поиск');
  }
});

msgSearchClearBtn.addEventListener('click', () => {
  msgSearchInput.value = '';
  searchBar.style.display = 'none';
  if (currentChatId) loadMessages(currentChatId);
});

membersBtn.addEventListener('click', () => {
  if (!currentChatId) return;
  void openMembersModal({
    currentChatId,
    currentChatInfo,
    api,
    fetchAvatarUrl,
    openModal,
    closeModal,
    showToast,
    onChanged: () => selectChat(currentChatId),
    onOpenUserProfile: showUserProfile,
  });
});

chatSettingsBtn.addEventListener('click', () => {
  openChatSettingsModal({
    currentChatId,
    currentChatInfo,
    currentUser,
    api,
    fetchAvatarUrl,
    openModal,
    closeModal,
    showToast,
    onSaved: () => {
      loadChats();
      selectChat(currentChatId);
    },
    onTogglePinChat: toggleChatPin,
    onArchived: () => {
      currentChatId = null;
      currentChatInfo = null;
      setSelectionMode(false);
      closeEmojiPicker();
      hideMentionPopup();
      chatHeaderAvatar.classList.add('hidden');
      chatHeaderTitle.textContent = 'Выберите чат';
      chatHeaderMeta.textContent = '';
      if (chatHeaderLeft) chatHeaderLeft.classList.remove('clickable');
      updateComposerWriteAccess();
      updatePinChatButton();
      updatePinnedBanner(null);
      loadChats();
      renderEmptyState('no-chat');
    },
  });
});

newChatBtn.addEventListener('click', () => {
  openNewChatModal({
    currentUser,
    api,
    openModal,
    closeModal,
    onCreated: async (id) => {
      await loadChats();
      await selectChat(id);
    },
  });
});

notifBtn.addEventListener('click', () => {
  void openNotificationsModal({
    loadNotifications,
    api,
    openModal,
    closeModal,
    showToast,
  });
});

profileBtn.addEventListener('click', () => {
  const hasAndroidSettings = Boolean(
    window.KrugAndroid && typeof window.KrugAndroid.openServerSettings === 'function'
  );
  void openProfileModal({
    currentUser,
    setCurrentUser: (u) => {
      currentUser = u;
    },
    api,
    fetchAvatarUrl,
    openModal,
    closeModal,
    showToast,
    enableWebPush,
    initSession,
    hasAndroidSettings,
    onAndroidSettings: () => window.KrugAndroid.openServerSettings(),
    onProfileUpdated: () => {
      loadChats();
      if (currentChatId) selectChat(currentChatId);
    },
  });
});

adminBtn.addEventListener('click', () => {
  void openAdminModal({
    currentUser,
    renderMetrics,
    api,
    getAuthHeaders,
    formatTime,
    openModal,
    closeModal,
    showToast,
    reopenAdmin: () => adminBtn.click(),
  });
});

// Keyboard shortcuts
document.addEventListener('keydown', (e) => {
  const inField =
    document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);

  if (lightboxOverlay && !lightboxOverlay.classList.contains('hidden')) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeLightbox();
      return;
    }
    if (e.key === 'ArrowLeft' && lightboxSlides.length > 1) {
      e.preventDefault();
      lightboxIndex = (lightboxIndex - 1 + lightboxSlides.length) % lightboxSlides.length;
      renderLightboxSlide();
      return;
    }
    if (e.key === 'ArrowRight' && lightboxSlides.length > 1) {
      e.preventDefault();
      lightboxIndex = (lightboxIndex + 1) % lightboxSlides.length;
      renderLightboxSlide();
      return;
    }
  }

  if (e.key === 'Escape') {
    if (emojiPicker && !emojiPicker.classList.contains('hidden')) {
      closeEmojiPicker();
    } else if (modalBackdrop.style.display === 'flex') {
      closeModal();
    } else if (searchBar.style.display === 'flex') {
      searchBar.style.display = 'none';
    } else if (selectionMode) {
      setSelectionMode(false);
    }
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && currentUser) {
    e.preventDefault();
    openGlobalSearch();
  } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && currentUser) {
    const visibleChats = showArchived === 0 ? filterChatsByFolder(chats, activeFolder) : chats;
    const nextChatId = getAdjacentChatId(visibleChats, currentChatId, e.key === 'ArrowDown' ? 1 : -1);
    if (nextChatId !== null && nextChatId !== currentChatId) {
      e.preventDefault();
      void selectChat(nextChatId);
    }
  } else if (e.key === '/' && !inField && currentChatId) {
    e.preventDefault();
    searchBar.style.display = 'flex';
    msgSearchInput.focus();
  } else if (e.key === '?' && !inField) {
    e.preventDefault();
    openHelpModal({ openModal });
  }
});

// PWA install prompt & Safari fallback
let deferredInstallPrompt = null;

function isStandalonePwa() {
  return (
    (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) ||
    window.navigator.standalone === true
  );
}

function isIosBrowser() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
}

function updatePwaInstallButton() {
  if (!installPwaBtn) return;
  if (isStandalonePwa()) {
    installPwaBtn.classList.add('hidden');
    return;
  }
  const shouldShow = Boolean(deferredInstallPrompt) || isIosBrowser();
  installPwaBtn.classList.toggle('hidden', !shouldShow);
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  updatePwaInstallButton();
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  updatePwaInstallButton();
  showToast('Приложение «Круг» установлено');
});

if (installPwaBtn) {
  installPwaBtn.addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      try {
        await deferredInstallPrompt.userChoice;
      } catch {}
      deferredInstallPrompt = null;
      updatePwaInstallButton();
      return;
    }
    if (isIosBrowser()) {
      openModal('Установить «Круг» на iOS', (body) => {
        const stack = document.createElement('div');
        stack.className = 'stack';
        const step1 = document.createElement('div');
        step1.className = 'card-item';
        step1.textContent = '1. Нажмите кнопку «Поделиться» в нижней или верхней панели Safari.';
        const step2 = document.createElement('div');
        step2.className = 'card-item';
        step2.textContent = '2. Выберите пункт «На экран „Домой“» (Add to Home Screen).';
        stack.append(step1, step2);
        body.appendChild(stack);
      });
    }
  });
}

updatePwaInstallButton();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

if (
  authSection &&
  window.KrugAndroid &&
  typeof window.KrugAndroid.openServerSettings === 'function'
) {
  const srvAuthBtn = document.createElement('button');
  srvAuthBtn.type = 'button';
  srvAuthBtn.className = 'secondary sm';
  srvAuthBtn.style.marginTop = '0.6rem';
  srvAuthBtn.textContent = 'Адрес сервера (Android)';
  srvAuthBtn.addEventListener('click', () => window.KrugAndroid.openServerSettings());
  authSection.appendChild(srvAuthBtn);
}

// Check existing cookie session on load
loadOAuthProviders();
initSession();
