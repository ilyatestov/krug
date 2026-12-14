import {
  clearToken,
  createApiClient,
  getAuthHeaders,
  getToken,
  setToken,
} from '/api.js';
import {
  DEFAULT_MESSAGE_WINDOW,
  QUICK_REACTIONS,
  applyMarkdownFormat,
  computeMessageWindow,
  countUnreadStats,
  enqueueOfflineMessage,
  extractActiveMention,
  filterUnreadChats,
  formatBytes,
  formatDayLabel,
  formatLastSeen,
  formatVoiceDuration,
  getAdjacentChatId,
  getAvatarInitials,
  getAvatarTone,
  getFilePreviewKind,
  getFirstUnreadMessageId,
  getMessageDateKey,
  insertMention,
  isSafeHttpUrl,
  readChatDraft,
  readOfflineQueue,
  removeOfflineMessagesByIds,
  renderSafeMarkdownHtml,
  sortChatsByPinAndRecent,
  writeChatDraft,
} from '/format.js';
import { createIcon, setButtonIcon } from '/icons.js';
import {
  createAvatarElement,
  openAdminModal,
  openChatSettingsModal,
  openCreatePollModal,
  openForwardMessageModal,
  openHelpModal,
  openMembersModal,
  openNewChatModal,
  openNotificationsModal,
  openProfileModal,
  openQuickSwitcherModal,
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
let showArchived = 0;
let unreadOnlyFilter = false;
let replyToMsg = null;
let realtimeTransport = 'off';
let typingTimer = null;
let lastTypingSentAt = 0;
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
const renderMetrics = { chatsMs: 0, messagesMs: 0 };
const thumbUrlCache = new Map();

const $ = (id) => document.getElementById(id);
const authSection = $('auth');
const appEl = $('app');
const mainEl = $('main');
const chatlistEl = $('chatlist');
const messagesEl = $('messages');
const composerForm = $('composer');
const mentionPopup = $('mentionPopup');
const msgInput = $('msgInput');
const fileInput = $('fileInput');
const attachBtn = $('attachBtn');
const pollBtn = $('pollBtn');
const voiceBtn = $('voiceBtn');
const sendBtn = $('sendBtn');
const voiceRecordBar = $('voiceRecordBar');
const voiceRecordTimer = $('voiceRecordTimer');
const voiceCancelBtn = $('voiceCancelBtn');
const voiceSendBtn = $('voiceSendBtn');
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
const tabActiveChats = $('tabActiveChats');
const tabUnreadChats = $('tabUnreadChats');
const tabArchivedChats = $('tabArchivedChats');
const chatHeaderLeft = document.querySelector('.chat-header-left');
const chatHeaderAvatar = $('chatHeaderAvatar');
const chatHeaderTitle = $('chatHeaderTitle');
const chatHeaderMeta = $('chatHeaderMeta');
const pinChatBtn = $('pinChatBtn');
const muteChatBtn = $('muteChatBtn');
const pinnedBanner = $('pinnedBanner');
const pinnedJumpBtn = $('pinnedJumpBtn');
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
  if (mobileBackBtn) setButtonIcon(mobileBackBtn, 'chevronLeft', 'Чаты', 15);
  if (pinChatBtn) setButtonIcon(pinChatBtn, 'pin', '', 16);
  if (searchToggleBtn) setButtonIcon(searchToggleBtn, 'search', '', 16);
  if (membersBtn) setButtonIcon(membersBtn, 'users', '', 16);
  if (chatSettingsBtn) setButtonIcon(chatSettingsBtn, 'settings', '', 16);
  if (attachBtn) setButtonIcon(attachBtn, 'paperclip', '', 18);
  if (pollBtn) setButtonIcon(pollBtn, 'poll', '', 18);
  if (voiceBtn) setButtonIcon(voiceBtn, 'mic', '', 18);
  if (sendBtn) setButtonIcon(sendBtn, 'send', '', 18);
  if (togglePassBtn) setButtonIcon(togglePassBtn, 'eye', '', 16);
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

// Theme initialization (non-sensitive UI preference)
const savedTheme = localStorage.getItem('krug_theme') || 'light';
document.documentElement.setAttribute('data-theme', savedTheme);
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
  for (const url of thumbUrlCache.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {}
  }
  thumbUrlCache.clear();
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
  if (tabActiveChats) tabActiveChats.classList.toggle('secondary', showArchived !== 0 || unreadOnlyFilter);
  if (tabUnreadChats) tabUnreadChats.classList.toggle('secondary', showArchived !== 0 || !unreadOnlyFilter);
  if (tabArchivedChats) tabArchivedChats.classList.toggle('secondary', showArchived !== 1);
}

function syncDocumentTitleAndUnreadTab() {
  if (showArchived !== 0) return;
  const stats = countUnreadStats(chats);
  if (tabUnreadChats) {
    tabUnreadChats.textContent = stats.unreadChats > 0 ? `Новые (${stats.unreadChats})` : 'Новые';
  }
  document.title = stats.totalMessages > 0 ? `(${stats.totalMessages}) Круг — чат` : 'Круг — чат';
}

function clearSession() {
  clearToken();
  syncAndroidToken('');
  currentUser = null;
  currentChatId = null;
  currentChatInfo = null;
  chats = [];
  showArchived = 0;
  unreadOnlyFilter = false;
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
  if (mentionPopup) mentionPopup.classList.add('hidden');
  clearThumbCache();
  realtime.disconnect();
  document.title = 'Круг — чат';
  if (tabUnreadChats) tabUnreadChats.textContent = 'Новые';
  syncSidebarTabs();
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

function updatePinnedBanner(pinned) {
  if (!pinned || !pinned.id) {
    pinnedBanner.style.display = 'none';
    pinnedJumpBtn.textContent = '';
    pinnedJumpBtn.dataset.msgId = '';
    unpinBtn.classList.add('hidden');
    return;
  }
  pinnedBanner.style.display = 'flex';
  const sender = pinned.sender_username ? `${pinned.sender_username}: ` : '';
  pinnedJumpBtn.textContent = `Закреплено · ${sender}${pinned.body}`;
  pinnedJumpBtn.dataset.msgId = String(pinned.id);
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
        existingRow.replaceWith(buildMessageElement(msg.message));
      } else {
        loadMessages(currentChatId);
      }
    } else {
      loadMessages(currentChatId);
    }
  } else if (msg.event === 'chat_pinned' && msg.chat_id === currentChatId) {
    if (currentChatInfo) {
      currentChatInfo.pinned_message_id = msg.pinned_message_id;
      currentChatInfo.pinned_message = msg.pinned_message || null;
    }
    updatePinnedBanner(msg.pinned_message || null);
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
  } else if (
    (msg.event === 'message_deleted' ||
      msg.event === 'messages_deleted' ||
      msg.event === 'messages_read' ||
      msg.event === 'message_reaction') &&
    msg.chat_id === currentChatId
  ) {
    loadMessages(currentChatId);
  } else if (msg.event === 'typing' && msg.chat_id === currentChatId) {
    if (!currentUser || Number(msg.user_id) !== Number(currentUser.id)) {
      typingBar.textContent = `${msg.username || 'Собеседник'} печатает…`;
      clearTimeout(typingTimer);
      typingTimer = setTimeout(() => {
        typingBar.textContent = '';
      }, 2000);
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

async function initSession() {
  try {
    const sess = await api('/auth/session');
    if (!sess || !sess.authenticated || !sess.user) {
      clearSession();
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
  } catch {
    clearSession();
  }
}

async function handleAuth(isRegister) {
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
  const visibleChats = unreadOnlyFilter && showArchived === 0 ? filterUnreadChats(chats) : chats;
  if (visibleChats.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'card-item muted-text';
    empty.style.margin = '0.6rem';
    empty.textContent = showArchived
      ? 'Архив пуст'
      : unreadOnlyFilter
        ? 'Все чаты прочитаны'
        : 'Нет чатов. Нажмите «+ Чат», чтобы создать первый.';
    chatlistEl.appendChild(empty);
    return;
  }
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
    const avatar = createAvatarElement(titleText, c.id, false);

    const content = document.createElement('div');
    content.className = 'chat-item-content';

    const titleRow = document.createElement('div');
    titleRow.className = 'chat-item-title';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'chat-item-name';
    titleSpan.textContent = titleText;

    const rightMeta = document.createElement('span');
    rightMeta.className = 'chat-item-meta-right';
    const kindSpan = document.createElement('span');
    kindSpan.className = 'chat-item-kind';
    kindSpan.textContent = item.muted ? `${localizeChatKind(c.kind)} · тихо` : localizeChatKind(c.kind);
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
    chatlistEl.appendChild(row);
  }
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
    chatHeaderAvatar.className = `avatar tone-${getAvatarTone(chatId)}`;
    chatHeaderAvatar.textContent = getAvatarInitials(title);
    chatHeaderAvatar.classList.remove('hidden');

    const membersList = currentChatInfo.members || [];
    const peerId = getDirectChatPeerId(currentChatInfo);
    if (chatHeaderLeft) {
      chatHeaderLeft.classList.toggle('clickable', Boolean(peerId));
      chatHeaderLeft.title = peerId ? 'Нажмите, чтобы открыть профиль собеседника' : '';
    }
    if (currentChatInfo.kind === 'direct' && peerId) {
      const peerMember = membersList.find((m) => Number(m.user_id) === Number(peerId));
      const presenceLabel = peerMember
        ? formatLastSeen(Boolean(peerMember.is_online), peerMember.last_seen_at)
        : 'Личный чат';
      chatHeaderMeta.textContent = `Личный · ${presenceLabel}`;
    } else {
      const onlineCount = membersList.filter((m) => m.is_online).length;
      chatHeaderMeta.textContent = `${localizeChatKind(currentChatInfo.kind)} · участников: ${membersList.length} · онлайн: ${onlineCount}`;
    }
    updatePinChatButton();
    updateMuteButton();
    updatePinnedBanner(currentChatInfo.pinned_message || null);
  } catch {
    currentChatInfo = null;
    chatLastReadAt = null;
    if (chatHeaderLeft) chatHeaderLeft.classList.remove('clickable');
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
    let prevDateKey = '';
    for (const m of visibleRows) {
      const dateKey = getMessageDateKey(m.created_at);
      if (dateKey && dateKey !== prevDateKey) {
        frag.appendChild(createDayDivider(m.created_at));
        prevDateKey = dateKey;
      }
      if (!isSearchView && firstUnreadMsgId && m.id === firstUnreadMsgId) {
        frag.appendChild(createUnreadDivider());
      }
      frag.appendChild(buildMessageElement(m));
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

function buildMessageElement(m) {
  const isMe = currentUser && m.sender_id === currentUser.id;
  const row = document.createElement('div');
  row.className = 'msg-row' + (isMe ? ' me' : '');

  if (!isMe) {
    const senderLabel = m.sender_username || `#${m.sender_id}`;
    const avBtn = document.createElement('button');
    avBtn.type = 'button';
    avBtn.className = 'msg-avatar-btn';
    avBtn.setAttribute('aria-label', `Профиль: ${senderLabel}`);
    avBtn.title = `Открыть профиль (${senderLabel})`;
    avBtn.appendChild(createAvatarElement(senderLabel, m.sender_id, true));
    avBtn.addEventListener('click', () => showUserProfile(m.sender_id));
    row.appendChild(avBtn);
  }

  const div = document.createElement('div');
  div.className = 'msg' + (isMe ? ' me' : '');
  div.setAttribute('data-msg-id', String(m.id));

  if (!isMe) {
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
      img.addEventListener('click', () => downloadOrPreviewFile(m.file, true));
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
  const status = isMe ? (m.read_at ? ' ✓✓' : ' ✓') : '';
  const edited = m.edited_at ? ' (изм.)' : '';
  const leftMeta = document.createElement('span');
  leftMeta.textContent = `${formatTime(m.created_at)}${edited}${status}`;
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

  actions.appendChild(
    mkIconAction('reply', 'Ответить', () => {
      replyToMsg = m;
      replyText.textContent = `Ответ на: ${m.body.slice(0, 60)}`;
      replyBanner.style.display = 'flex';
      msgInput.focus();
    })
  );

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

  if (canPinInCurrentChat()) {
    actions.appendChild(
      mkIconAction('pin', 'Закрепить сообщение', async () => {
        try {
          const isPinned = currentChatInfo && currentChatInfo.pinned_message_id === m.id;
          const res = await api(`/chats/${currentChatId}/pin`, {
            method: 'POST',
            body: JSON.stringify({ message_id: isPinned ? null : m.id }),
          });
          if (currentChatInfo) {
            currentChatInfo.pinned_message_id = res.pinned_message_id;
            currentChatInfo.pinned_message = res.pinned_message;
          }
          updatePinnedBanner(res.pinned_message);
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

  if (isMe) {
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

  const rowEl = buildMessageElement(m);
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
    await sendPayload({
      body: isVoice ? '🎤 Голосовое сообщение' : `Файл: ${uploaded.filename}`,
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
  quickSwitchBtn.addEventListener('click', () =>
    openQuickSwitcherModal({ chats, openModal, closeModal, onSelectChat: selectChat })
  );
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
tabActiveChats.addEventListener('click', () => {
  showArchived = 0;
  unreadOnlyFilter = false;
  syncSidebarTabs();
  loadChats();
});
if (tabUnreadChats) {
  tabUnreadChats.addEventListener('click', () => {
    const wasArchived = showArchived !== 0;
    showArchived = 0;
    unreadOnlyFilter = true;
    syncSidebarTabs();
    if (wasArchived) {
      loadChats();
    } else {
      renderChatList();
    }
  });
}
tabArchivedChats.addEventListener('click', () => {
  showArchived = 1;
  unreadOnlyFilter = false;
  syncSidebarTabs();
  loadChats();
});

if (chatHeaderLeft) {
  chatHeaderLeft.addEventListener('click', () => {
    const peerId = getDirectChatPeerId(currentChatInfo);
    if (peerId) showUserProfile(peerId);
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
  const el = document.querySelector(`[data-msg-id="${targetId}"]`);
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('msg-flash');
    setTimeout(() => el.classList.remove('msg-flash'), 1200);
  }
});

unpinBtn.addEventListener('click', async () => {
  if (!currentChatId) return;
  try {
    const res = await api(`/chats/${currentChatId}/pin`, {
      method: 'POST',
      body: JSON.stringify({ message_id: null }),
    });
    if (currentChatInfo) {
      currentChatInfo.pinned_message_id = res.pinned_message_id;
      currentChatInfo.pinned_message = null;
    }
    updatePinnedBanner(null);
    showToast('Сообщение откреплено');
  } catch (err) {
    showToast(err.message);
  }
});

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

function sendTypingSignal() {
  const now = Date.now();
  if (!currentChatId || now - lastTypingSentAt < 1200) return;
  lastTypingSentAt = now;
  if (!realtime.sendWs({ event: 'typing', chat_id: currentChatId }) && realtimeTransport === 'sse') {
    void api(`/chats/${currentChatId}/typing`, { method: 'POST', body: '{}' }).catch(() => {});
  }
}

msgInput.addEventListener('input', () => {
  autoResizeComposer();
  updateMentionPopup();
  if (currentUser && currentChatId) {
    writeChatDraft(localStorage, currentUser.id, currentChatId, msgInput.value);
    renderChatList();
  }
  sendTypingSignal();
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
  if (!currentChatId || !e.clipboardData) return;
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
    void uploadAndSendFile(namedFile);
  }
});

// Drag-and-drop file upload inside chat pane
let dragDepth = 0;
if (mainEl) {
  mainEl.addEventListener('dragenter', (e) => {
    if (!currentChatId || !e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    dragDepth += 1;
    mainEl.classList.add('drag-active');
  });
  mainEl.addEventListener('dragover', (e) => {
    if (!currentChatId || !e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
  });
  mainEl.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) mainEl.classList.remove('drag-active');
  });
  mainEl.addEventListener('drop', (e) => {
    dragDepth = 0;
    mainEl.classList.remove('drag-active');
    if (!currentChatId || !e.dataTransfer || !e.dataTransfer.files || e.dataTransfer.files.length === 0) return;
    e.preventDefault();
    void uploadAndSendFile(e.dataTransfer.files[0]);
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
    if (!currentChatId) return;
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

fileInput.addEventListener('change', async () => {
  const file = fileInput.files && fileInput.files[0];
  fileInput.value = '';
  if (file) await uploadAndSendFile(file);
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
    api,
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
      chatHeaderAvatar.classList.add('hidden');
      chatHeaderTitle.textContent = 'Выберите чат';
      chatHeaderMeta.textContent = '';
      if (chatHeaderLeft) chatHeaderLeft.classList.remove('clickable');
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
    openModal,
    closeModal,
    showToast,
    enableWebPush,
    initSession,
    hasAndroidSettings,
    onAndroidSettings: () => window.KrugAndroid.openServerSettings(),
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

  if (e.key === 'Escape') {
    if (modalBackdrop.style.display === 'flex') {
      closeModal();
    } else if (searchBar.style.display === 'flex') {
      searchBar.style.display = 'none';
    }
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && currentUser) {
    e.preventDefault();
    openQuickSwitcherModal({ chats, openModal, closeModal, onSelectChat: selectChat });
  } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && currentUser) {
    const visibleChats = unreadOnlyFilter && showArchived === 0 ? filterUnreadChats(chats) : chats;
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
