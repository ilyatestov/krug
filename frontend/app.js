import {
  clearToken,
  createApiClient,
  getAuthHeaders,
  getToken,
  setToken,
} from '/api.js';
import {
  DEFAULT_MESSAGE_WINDOW,
  computeMessageWindow,
  enqueueOfflineMessage,
  formatBytes,
  getFilePreviewKind,
  readChatDraft,
  readOfflineQueue,
  removeOfflineMessagesByIds,
  renderSafeMarkdownHtml,
  writeChatDraft,
} from '/format.js';
import {
  createModalController,
  openMediaPreviewModal,
  showToast,
  uploadFileWithProgress,
} from '/ui.js';

let currentUser = null;
let currentChatId = null;
let currentChatInfo = null;
let chats = [];
let showArchived = 0;
let replyToMsg = null;
let ws = null;
let wsReconnectTimer = null;
let wsReconnectAttempt = 0;
let typingTimer = null;
let lastTypingSentAt = 0;
let offlineQueue = [];
let oldestLoadedId = null;
let hasMoreOlder = false;
let loadedMessages = [];
let windowEnd = null;
let isSearchView = false;
const renderMetrics = { chatsMs: 0, messagesMs: 0 };
const thumbUrlCache = new Map();

const $ = (id) => document.getElementById(id);
const authSection = $('auth');
const appEl = $('app');
const chatlistEl = $('chatlist');
const messagesEl = $('messages');
const composerForm = $('composer');
const msgInput = $('msgInput');
const fileInput = $('fileInput');
const attachBtn = $('attachBtn');
const uInput = $('u');
const pInput = $('p');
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
const newChatBtn = $('newChatBtn');
const notifBtn = $('notifBtn');
const notifCountEl = $('notifCount');
const profileBtn = $('profileBtn');
const mobileBackBtn = $('mobileBackBtn');
const wsStatusEl = $('wsStatus');
const offlineBanner = $('offlineBanner');
const chatSearchInput = $('chatSearchInput');
const tabActiveChats = $('tabActiveChats');
const tabArchivedChats = $('tabArchivedChats');
const chatHeaderTitle = $('chatHeaderTitle');
const chatHeaderMeta = $('chatHeaderMeta');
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

// Theme initialization (non-sensitive UI preference)
const savedTheme = localStorage.getItem('krug_theme') || 'light';
document.documentElement.setAttribute('data-theme', savedTheme);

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

function clearSession() {
  clearToken();
  currentUser = null;
  currentChatId = null;
  currentChatInfo = null;
  chats = [];
  replyToMsg = null;
  oldestLoadedId = null;
  hasMoreOlder = false;
  loadedMessages = [];
  windowEnd = null;
  isSearchView = false;
  clearThumbCache();
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  wsReconnectAttempt = 0;
  if (ws) {
    try {
      ws.onclose = null;
      ws.close();
    } catch {}
    ws = null;
  }
  wsStatusEl.classList.add('off');
  closeModal();
  pinnedBanner.style.display = 'none';
  uploadProgressWrap.style.display = 'none';
  appEl.style.display = 'none';
  appEl.classList.remove('chat-open');
  mobileBackBtn.classList.remove('visible');
  authSection.style.display = 'block';
  logoutBtn.classList.add('hidden');
  adminBtn.classList.add('hidden');
  chatlistEl.innerHTML = '';
  messagesEl.innerHTML = '';
}

function showApp() {
  authSection.style.display = 'none';
  appEl.style.display = 'flex';
  logoutBtn.classList.remove('hidden');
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
  pinnedJumpBtn.textContent = `📌 ${sender}${pinned.body}`;
  pinnedJumpBtn.dataset.msgId = String(pinned.id);
  unpinBtn.classList.toggle('hidden', !canPinInCurrentChat());
}

function updateMuteButton() {
  if (!muteChatBtn) return;
  const muted = Boolean(currentChatInfo && currentChatInfo.muted);
  muteChatBtn.textContent = muted ? '🔕' : '🔔';
  muteChatBtn.setAttribute('aria-label', muted ? 'Включить уведомления чата' : 'Отключить уведомления чата');
  muteChatBtn.title = muted ? 'Уведомления отключены' : 'Отключить уведомления чата';
}

function connectWs() {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (ws) {
    try {
      ws.onclose = null;
      ws.close();
    } catch {}
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = getToken();
  const qs = token ? `?token=${encodeURIComponent(token)}` : '';
  ws = new WebSocket(`${proto}//${location.host}/ws${qs}`);
  ws.onopen = () => {
    wsReconnectAttempt = 0;
    wsStatusEl.classList.remove('off');
    void flushOfflineQueue();
  };
  ws.onmessage = (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.event === 'new_message') {
        if (msg.chat_id === currentChatId && msg.message) {
          appendMessage(msg.message);
          markRead([msg.message.id]);
        }
        loadChats();
        loadNotifications();
      } else if (msg.event === 'message_edited' && msg.chat_id === currentChatId && msg.message) {
        loadMessages(currentChatId);
      } else if (msg.event === 'chat_pinned' && msg.chat_id === currentChatId) {
        if (currentChatInfo) {
          currentChatInfo.pinned_message_id = msg.pinned_message_id;
          currentChatInfo.pinned_message = msg.pinned_message || null;
        }
        updatePinnedBanner(msg.pinned_message || null);
      } else if (
        (msg.event === 'message_deleted' ||
          msg.event === 'messages_deleted' ||
          msg.event === 'messages_read' ||
          msg.event === 'message_reaction') &&
        msg.chat_id === currentChatId
      ) {
        loadMessages(currentChatId);
      } else if (msg.event === 'typing' && msg.chat_id === currentChatId) {
        typingBar.textContent = `${msg.username || 'Собеседник'} печатает…`;
        clearTimeout(typingTimer);
        typingTimer = setTimeout(() => {
          typingBar.textContent = '';
        }, 2000);
      }
    } catch {}
  };
  ws.onclose = (evt) => {
    ws = null;
    wsStatusEl.classList.add('off');
    if (currentUser && (!evt || evt.code !== 4401)) {
      const delayMs = Math.min(30000, 500 * Math.pow(2, wsReconnectAttempt));
      wsReconnectAttempt += 1;
      wsReconnectTimer = setTimeout(() => {
        wsReconnectTimer = null;
        if (currentUser) connectWs();
      }, delayMs);
    }
  };
}

async function initSession() {
  try {
    const sess = await api('/auth/session');
    if (!sess || !sess.authenticated || !sess.user) {
      clearSession();
      return;
    }
    currentUser = sess.user;
    if (currentUser.theme && (currentUser.theme === 'light' || currentUser.theme === 'dark')) {
      document.documentElement.setAttribute('data-theme', currentUser.theme);
      localStorage.setItem('krug_theme', currentUser.theme);
    }
    showApp();
    offlineQueue = readOfflineQueue(localStorage, currentUser.id);
    updateOfflineBanner();
    connectWs();
    await Promise.all([loadChats(), loadNotifications()]);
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
    await initSession();
  } catch (err) {
    firebaseClientAuthPromise = null;
    authErr.textContent = err && err.message ? err.message : 'Не удалось войти через Google';
  }
}

async function loadOAuthProviders() {
  if (!extraOAuthBtns) return;
  try {
    const data = await api('/auth/oauth/providers');
    extraOAuthBtns.innerHTML = '';
    for (const p of data.providers || []) {
      if (p.id === 'google') {
        if (googleLoginBtn) googleLoginBtn.classList.toggle('hidden', !p.enabled);
        continue;
      }
      if (p.enabled) {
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
  } catch {}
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
    if (!currentChatId && chats.length > 0 && window.innerWidth > 640) {
      selectChat(chats[0].chat.id);
    }
  } catch {}
}

function renderChatList() {
  if (typeof performance !== 'undefined' && performance.mark) {
    performance.mark('krug:renderChats:start');
  }
  chatlistEl.innerHTML = '';
  if (chats.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'chat-item';
    empty.textContent = showArchived ? 'Архив пуст' : 'Нет чатов. Нажмите «+ Чат».';
    chatlistEl.appendChild(empty);
    return;
  }
  for (const item of chats) {
    const c = item.chat;
    const div = document.createElement('button');
    div.type = 'button';
    div.className = 'chat-item' + (c.id === currentChatId ? ' active' : '');
    div.style.cssText = 'width:100%;text-align:left;background:' + (c.id === currentChatId ? 'var(--accent-soft)' : 'transparent') + ';color:var(--text);border-radius:0;border:none;border-bottom:1px solid var(--border)';

    const titleRow = document.createElement('div');
    titleRow.className = 'chat-item-title';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = c.title || `Чат #${c.id}`;
    const kindSpan = document.createElement('span');
    kindSpan.style.cssText = 'font-size:.7rem;color:var(--muted)';
    kindSpan.textContent = item.muted ? `${c.kind} · без звука` : c.kind;
    titleRow.append(titleSpan, kindSpan);

    const sub = document.createElement('div');
    sub.className = 'chat-item-sub tabular-nums';
    const draft = currentUser ? readChatDraft(localStorage, currentUser.id, c.id) : '';
    if (draft) {
      const hint = document.createElement('span');
      hint.className = 'chat-draft-hint';
      hint.textContent = `Черновик: ${draft.slice(0, 28)} · `;
      sub.appendChild(hint);
    }
    const metaText = `${c.topic ? c.topic + ' · ' : ''}участников: ${item.member_count || 1}`;
    sub.appendChild(document.createTextNode(metaText));

    div.append(titleRow, sub);
    div.addEventListener('click', () => selectChat(c.id));
    chatlistEl.appendChild(div);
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
  appEl.classList.add('chat-open');
  mobileBackBtn.classList.add('visible');
  if (currentUser) {
    msgInput.value = readChatDraft(localStorage, currentUser.id, chatId);
  }
  renderChatList();
  try {
    currentChatInfo = await api(`/chats/${chatId}`);
    chatHeaderTitle.textContent = currentChatInfo.title || `Чат #${chatId}`;
    const onlineCount = (currentChatInfo.members || []).filter((m) => m.is_online).length;
    chatHeaderMeta.textContent = `${currentChatInfo.kind} · участников: ${(currentChatInfo.members || []).length} · онлайн: ${onlineCount}`;
    updateMuteButton();
    updatePinnedBanner(currentChatInfo.pinned_message || null);
  } catch {
    currentChatInfo = null;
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
  } catch {}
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
    wrap.style.cssText = 'display:flex;justify-content:center;padding:.35rem 0';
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

function renderMessageWindow({ scrollTo = 'bottom', preserveScrollFromBottom = null } = {}) {
  const win = computeMessageWindow(loadedMessages.length, windowEnd, DEFAULT_MESSAGE_WINDOW);
  if (typeof performance !== 'undefined' && performance.mark) {
    performance.mark('krug:renderMessages:start');
  }
  messagesEl.innerHTML = '';
  ensureOlderButton(win.hiddenBefore);
  const visibleRows = loadedMessages.slice(win.start, win.end);
  if (visibleRows.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'messages-empty';
    empty.textContent = isSearchView ? 'Ничего не найдено' : 'Сообщений пока нет — напишите первое сообщение!';
    messagesEl.appendChild(empty);
  } else {
    const frag = document.createDocumentFragment();
    for (const m of visibleRows) {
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
  } else if (scrollTo === 'bottom') {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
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

    const toMark = [];
    for (const m of rows) {
      if (!m.read_at && currentUser && m.sender_id !== currentUser.id) {
        toMark.push(m.id);
      }
    }
    renderMessageWindow({ scrollTo: 'bottom' });
    if (toMark.length > 0) markRead(toMark);
  } catch (err) {
    messagesEl.innerHTML = '';
    const e = document.createElement('div');
    e.style.color = 'var(--muted)';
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

function openForwardModal(m) {
  const targetOptions = chats.filter((item) => item.chat && !item.chat.is_archived);
  openModal('Переслать сообщение', (body) => {
    const stack = document.createElement('div');
    stack.className = 'stack';
    const preview = document.createElement('div');
    preview.className = 'card-item';
    preview.textContent = m.body.slice(0, 120);
    stack.appendChild(preview);

    if (targetOptions.length === 0) {
      const none = document.createElement('div');
      none.textContent = 'Нет доступных чатов';
      stack.appendChild(none);
    } else {
      for (const item of targetOptions) {
        const c = item.chat;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'secondary';
        btn.style.textAlign = 'left';
        btn.textContent = c.title || `Чат #${c.id}`;
        btn.addEventListener('click', async () => {
          try {
            await api(`/chats/${currentChatId}/messages/${m.id}/forward`, {
              method: 'POST',
              body: JSON.stringify({ target_chat_id: c.id }),
            });
            closeModal();
            showToast(`Переслано в «${c.title || '#' + c.id}»`);
            if (c.id === currentChatId) {
              loadMessages(currentChatId);
            } else {
              loadChats();
            }
          } catch (err) {
            showToast(err?.message || 'Не удалось переслать сообщение');
          }
        });
        stack.appendChild(btn);
      }
    }
    body.appendChild(stack);
  });
}

function buildMessageElement(m) {
  const isMe = currentUser && m.sender_id === currentUser.id;
  const div = document.createElement('div');
  div.className = 'msg' + (isMe ? ' me' : '');
  div.setAttribute('data-msg-id', String(m.id));

  if (m.reply_preview) {
    const rq = document.createElement('div');
    rq.className = 'reply-quote';
    rq.textContent = `↪ ${m.reply_preview.body}`;
    div.appendChild(rq);
  }

  const bodyEl = document.createElement('div');
  bodyEl.className = 'msg-body';
  bodyEl.innerHTML = renderSafeMarkdownHtml(m.body);
  div.appendChild(bodyEl);

  if (m.file) {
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
    fileBtn.className = 'secondary sm';
    fileBtn.style.marginTop = '.35rem';
    fileBtn.textContent = `📄 ${m.file.filename} (${formatBytes(m.file.size)})`;
    fileBtn.addEventListener('click', () => downloadOrPreviewFile(m.file, previewSupported));
    div.appendChild(fileBtn);
  }

  if (m.reactions && Object.keys(m.reactions).length > 0) {
    const reactRow = document.createElement('div');
    reactRow.className = 'msg-reactions';
    for (const [emoji, count] of Object.entries(m.reactions)) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'reaction-chip';
      chip.textContent = `${emoji} ${count}`;
      chip.addEventListener('click', async () => {
        try {
          await api(`/chats/${currentChatId}/messages/${m.id}/reactions`, {
            method: 'POST',
            body: JSON.stringify({ emoji }),
          });
          loadMessages(currentChatId);
        } catch (err) {
          showToast(err?.message || 'Не удалось обновить реакцию');
        }
      });
      reactRow.appendChild(chip);
    }
    div.appendChild(reactRow);
  }

  const meta = document.createElement('div');
  meta.className = 'meta tabular-nums';
  const author = isMe ? 'Вы' : m.sender_username || `#${m.sender_id}`;
  const status = isMe ? (m.read_at ? ' ✓✓' : ' ✓') : '';
  const edited = m.edited_at ? ' (изм.)' : '';
  const leftMeta = document.createElement('span');
  leftMeta.textContent = `${author} · ${formatTime(m.created_at)}${edited}${status}`;
  meta.appendChild(leftMeta);
  div.appendChild(meta);

  const actions = document.createElement('div');
  actions.className = 'msg-actions';

  const mkAction = (label, ariaLabel, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'secondary sm';
    b.textContent = label;
    b.setAttribute('aria-label', ariaLabel);
    b.title = ariaLabel;
    b.addEventListener('click', fn);
    return b;
  };

  actions.appendChild(
    mkAction('↩', 'Ответить', () => {
      replyToMsg = m;
      replyText.textContent = `Ответ на: ${m.body.slice(0, 60)}`;
      replyBanner.style.display = 'flex';
      msgInput.focus();
    })
  );

  actions.appendChild(
    mkAction('👍', 'Поставить реакцию', async () => {
      try {
        await api(`/chats/${currentChatId}/messages/${m.id}/reactions`, {
          method: 'POST',
          body: JSON.stringify({ emoji: '👍' }),
        });
        loadMessages(currentChatId);
      } catch (err) {
        showToast(err?.message || 'Не удалось поставить реакцию');
      }
    })
  );

  actions.appendChild(mkAction('⤴', 'Переслать сообщение', () => openForwardModal(m)));

  if (canPinInCurrentChat()) {
    actions.appendChild(
      mkAction('📌', 'Закрепить сообщение', async () => {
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

  if (isMe) {
    actions.appendChild(
      mkAction('✎', 'Редактировать', () => {
        openModal('Редактировать сообщение', (body) => {
          const inp = document.createElement('textarea');
          inp.rows = 3;
          inp.value = m.body;
          const save = document.createElement('button');
          save.type = 'button';
          save.style.marginTop = '.6rem';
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
        });
      })
    );
  }

  if (m.edited_at) {
    actions.appendChild(
      mkAction('🕒', 'История изменений', async () => {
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
              card.className = 'card-item';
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
      mkAction('🗑', 'Удалить сообщение', async () => {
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
  return div;
}

function appendMessage(m) {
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
      return;
    }
  }
  if (document.querySelector(`[data-msg-id="${m.id}"]`)) return;
  const emptyState = messagesEl.querySelector('.messages-empty');
  if (emptyState) emptyState.remove();
  const div = buildMessageElement(m);
  const newerWrap = document.getElementById('loadNewerWrap');
  if (newerWrap && newerWrap.parentNode === messagesEl) {
    newerWrap.insertAdjacentElement('beforebegin', div);
  } else {
    messagesEl.appendChild(div);
  }
  const renderedMsgs = messagesEl.querySelectorAll('.msg');
  if (!isSearchView && renderedMsgs.length > DEFAULT_MESSAGE_WINDOW) {
    const excess = renderedMsgs.length - DEFAULT_MESSAGE_WINDOW;
    for (let i = 0; i < excess; i++) {
      renderedMsgs[i].remove();
    }
    const win = computeMessageWindow(loadedMessages.length, windowEnd, DEFAULT_MESSAGE_WINDOW);
    ensureOlderButton(win.hiddenBefore);
  }
  messagesEl.scrollTop = messagesEl.scrollHeight;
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
        // Drop permanent 4xx errors so invalid messages do not block the queue forever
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
  if (currentUser) {
    try {
      await api('/users/me/theme', { method: 'PUT', body: JSON.stringify({ theme: next }) });
    } catch {}
  }
});

chatSearchInput.addEventListener('input', () => loadChats());
tabActiveChats.addEventListener('click', () => {
  showArchived = 0;
  tabActiveChats.classList.remove('secondary');
  tabArchivedChats.classList.add('secondary');
  loadChats();
});
tabArchivedChats.addEventListener('click', () => {
  showArchived = 1;
  tabArchivedChats.classList.remove('secondary');
  tabActiveChats.classList.add('secondary');
  loadChats();
});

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

msgInput.addEventListener('input', () => {
  if (currentUser && currentChatId) {
    writeChatDraft(localStorage, currentUser.id, currentChatId, msgInput.value);
    renderChatList();
  }
  const now = Date.now();
  if (ws && ws.readyState === WebSocket.OPEN && currentChatId && now - lastTypingSentAt >= 1200) {
    lastTypingSentAt = now;
    ws.send(JSON.stringify({ event: 'typing', chat_id: currentChatId }));
  }
});

composerForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = msgInput.value.trim();
  if (!body || !currentChatId) return;
  const payload = { body, reply_to: replyToMsg ? replyToMsg.id : undefined };
  msgInput.value = '';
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

fileInput.addEventListener('change', async () => {
  const file = fileInput.files && fileInput.files[0];
  fileInput.value = '';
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
    await sendPayload({
      body: `Файл: ${uploaded.filename}`,
      msg_type: uploaded.mime_type && uploaded.mime_type.startsWith('image/') ? 'media' : 'file',
      file_id: uploaded.id,
    });
  } catch (err) {
    showToast(err.message);
  } finally {
    setTimeout(() => {
      uploadProgressWrap.style.display = 'none';
      uploadProgressBar.style.width = '0%';
    }, 350);
  }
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
      const empty = document.createElement('div');
      empty.className = 'messages-empty';
      empty.textContent = 'Ничего не найдено';
      messagesEl.appendChild(empty);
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

membersBtn.addEventListener('click', async () => {
  if (!currentChatId) return;
  try {
    const members = await api(`/chats/${currentChatId}/members`);
    const dir = await api('/users');
    openModal('Участники чата', (body) => {
      const stack = document.createElement('div');
      stack.className = 'stack';
      for (const m of members) {
        const card = document.createElement('div');
        card.className = 'card-item row';
        card.style.justifyContent = 'space-between';
        const info = document.createElement('span');
        const dot = document.createElement('span');
        dot.className = 'dot' + (m.is_online ? '' : ' off');
        info.appendChild(dot);
        info.appendChild(document.createTextNode(`${m.display_name || m.username} (${m.role})`));
        card.appendChild(info);

        if (m.role !== 'owner' && currentChatInfo && ['owner', 'admin'].includes(currentChatInfo.my_role)) {
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'danger sm';
          rmBtn.textContent = 'Удалить';
          rmBtn.addEventListener('click', async () => {
            try {
              await api(`/chats/${currentChatId}/members/${m.user_id}`, { method: 'DELETE' });
              closeModal();
              selectChat(currentChatId);
            } catch (err) {
              showToast(err?.message || 'Не удалось удалить участника');
            }
          });
          card.appendChild(rmBtn);
        }
        stack.appendChild(card);
      }

      const existingIds = new Set(members.map((m) => m.user_id));
      const candidates = (dir.users || []).filter((u) => !existingIds.has(u.id));
      if (candidates.length > 0 && currentChatInfo && ['owner', 'admin'].includes(currentChatInfo.my_role)) {
        const addLbl = document.createElement('label');
        addLbl.textContent = 'Добавить участника';
        const sel = document.createElement('select');
        for (const u of candidates) {
          const opt = document.createElement('option');
          opt.value = String(u.id);
          opt.textContent = `${u.username}${u.display_name ? ' (' + u.display_name + ')' : ''}`;
          sel.appendChild(opt);
        }
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.textContent = 'Добавить';
        addBtn.addEventListener('click', async () => {
          try {
            await api(`/chats/${currentChatId}/members`, {
              method: 'POST',
              body: JSON.stringify({ user_id: Number(sel.value) }),
            });
            closeModal();
            selectChat(currentChatId);
          } catch (err) {
            showToast(err?.message || 'Не удалось добавить участника');
          }
        });
        stack.append(addLbl, sel, addBtn);
      }
      body.appendChild(stack);
    });
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить список участников');
  }
});

chatSettingsBtn.addEventListener('click', () => {
  if (!currentChatInfo) return;
  openModal('Настройки чата', (body) => {
    const stack = document.createElement('div');
    stack.className = 'stack';
    const titleInp = document.createElement('input');
    titleInp.value = currentChatInfo.title || '';
    titleInp.placeholder = 'Название чата';
    const topicInp = document.createElement('input');
    topicInp.value = currentChatInfo.topic || '';
    topicInp.placeholder = 'Тема чата';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.textContent = 'Сохранить';
    saveBtn.addEventListener('click', async () => {
      try {
        await api(`/chats/${currentChatId}`, {
          method: 'PUT',
          body: JSON.stringify({ title: titleInp.value.trim(), topic: topicInp.value.trim() }),
        });
        closeModal();
        loadChats();
        selectChat(currentChatId);
      } catch (err) {
        showToast(err?.message || 'Не удалось сохранить настройки чата');
      }
    });
    const archBtn = document.createElement('button');
    archBtn.type = 'button';
    archBtn.className = 'secondary';
    archBtn.textContent = currentChatInfo.is_archived ? 'Разархивировать' : 'В архив';
    archBtn.addEventListener('click', async () => {
      try {
        await api(`/chats/${currentChatId}/${currentChatInfo.is_archived ? 'unarchive' : 'archive'}`, {
          method: 'POST',
        });
        closeModal();
        currentChatId = null;
        currentChatInfo = null;
        updatePinnedBanner(null);
        loadChats();
      } catch (err) {
        showToast(err?.message || 'Не удалось обновить статус архива');
      }
    });
    stack.append(titleInp, topicInp, saveBtn, archBtn);
    body.appendChild(stack);
  });
});

newChatBtn.addEventListener('click', async () => {
  let dirUsers = [];
  try {
    const dir = await api('/users');
    dirUsers = (dir.users || []).filter((u) => currentUser && u.id !== currentUser.id);
  } catch {}
  openModal('Новый чат', (body) => {
    const stack = document.createElement('div');
    stack.className = 'stack';
    const kindSel = document.createElement('select');
    for (const [val, label] of [
      ['group', 'Групповой'],
      ['direct', 'Личный (Direct)'],
      ['topic', 'Тематический'],
    ]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      kindSel.appendChild(opt);
    }
    const titleInput = document.createElement('input');
    titleInput.placeholder = 'Название чата';
    const topicInput = document.createElement('input');
    topicInput.placeholder = 'Тема (необязательно)';

    const pickedIds = new Set();
    let membersBox = null;
    if (dirUsers.length > 0) {
      membersBox = document.createElement('div');
      membersBox.className = 'stack';
      const mLbl = document.createElement('label');
      mLbl.textContent = 'Пригласить участников';
      membersBox.appendChild(mLbl);
      for (const u of dirUsers.slice(0, 10)) {
        const lbl = document.createElement('label');
        lbl.className = 'row';
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.style.width = 'auto';
        chk.addEventListener('change', () => {
          if (chk.checked) pickedIds.add(u.id);
          else pickedIds.delete(u.id);
        });
        lbl.append(chk, document.createTextNode(u.display_name || u.username));
        membersBox.appendChild(lbl);
      }
    }

    const errP = document.createElement('div');
    errP.style.cssText = 'color:var(--danger);font-size:.85rem';
    const createBtn = document.createElement('button');
    createBtn.type = 'button';
    createBtn.textContent = 'Создать';
    createBtn.addEventListener('click', async () => {
      const title = titleInput.value.trim();
      if (!title) {
        errP.textContent = 'Укажите название чата';
        return;
      }
      try {
        const created = await api('/chats/', {
          method: 'POST',
          body: JSON.stringify({
            kind: kindSel.value,
            title,
            topic: topicInput.value.trim() || undefined,
            member_ids: Array.from(pickedIds),
          }),
        });
        closeModal();
        await loadChats();
        selectChat(created.id);
      } catch (err) {
        errP.textContent = err.message;
      }
    });
    stack.append(kindSel, titleInput, topicInput);
    if (membersBox) stack.appendChild(membersBox);
    stack.append(errP, createBtn);
    body.appendChild(stack);
    titleInput.focus();
  });
});

notifBtn.addEventListener('click', async () => {
  const items = await loadNotifications();
  openModal('Уведомления', (body) => {
    if (items.length === 0) {
      body.textContent = 'Нет уведомлений';
      return;
    }
    const list = document.createElement('div');
    list.className = 'stack';
    for (const n of items) {
      const row = document.createElement('div');
      row.className = 'card-item';
      row.textContent = `${n.is_read ? '' : '● '}${n.text}`;
      list.appendChild(row);
    }
    const markBtn = document.createElement('button');
    markBtn.type = 'button';
    markBtn.style.marginTop = '.6rem';
    markBtn.textContent = 'Прочитать все';
    markBtn.addEventListener('click', async () => {
      try {
        await api('/users/me/notifications/read', { method: 'POST' });
        await loadNotifications();
        closeModal();
      } catch (err) {
        showToast(err?.message || 'Не удалось обновить уведомления');
      }
    });
    body.append(list, markBtn);
  });
});

profileBtn.addEventListener('click', async () => {
  try {
    const [me, sessData] = await Promise.all([api('/auth/me'), api('/auth/sessions')]);
    openModal('Профиль и настройки', (body) => {
      const stack = document.createElement('div');
      stack.className = 'stack';
      const info = document.createElement('div');
      info.style.cssText = 'font-size:.85rem;color:var(--muted)';
      info.textContent = `@${me.username} · роль: ${me.role} · 2FA: ${me.two_factor_enabled ? 'вкл' : 'выкл'}`;

      const nameInp = document.createElement('input');
      nameInp.placeholder = 'Отображаемое имя';
      nameInp.value = me.display_name || '';
      const bioInp = document.createElement('input');
      bioInp.placeholder = 'О себе';
      bioInp.value = me.bio || '';
      const emailInp = document.createElement('input');
      emailInp.placeholder = 'Email';
      emailInp.value = me.email || '';

      const notifyChk = document.createElement('input');
      notifyChk.type = 'checkbox';
      notifyChk.style.width = 'auto';
      notifyChk.checked = Boolean(me.notify_enabled);
      const notifyLbl = document.createElement('label');
      notifyLbl.className = 'row';
      notifyLbl.append(notifyChk, document.createTextNode('Уведомления о сообщениях'));

      const onlineChk = document.createElement('input');
      onlineChk.type = 'checkbox';
      onlineChk.style.width = 'auto';
      onlineChk.checked = Boolean(me.privacy_online_visible);
      const onlineLbl = document.createElement('label');
      onlineLbl.className = 'row';
      onlineLbl.append(onlineChk, document.createTextNode('Показывать онлайн-статус'));

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.textContent = 'Сохранить профиль и настройки';
      saveBtn.addEventListener('click', async () => {
        try {
          const updatedProfile = await api('/users/me/profile', {
            method: 'PUT',
            body: JSON.stringify({
              display_name: nameInp.value.trim(),
              bio: bioInp.value.trim(),
              email: emailInp.value.trim(),
            }),
          });
          await api('/users/me/notifications', {
            method: 'PUT',
            body: JSON.stringify({ enabled: notifyChk.checked ? 1 : 0 }),
          });
          await api('/users/me/privacy', {
            method: 'PUT',
            body: JSON.stringify({ online_visible: onlineChk.checked ? 1 : 0 }),
          });
          if (currentUser && updatedProfile) {
            currentUser = { ...currentUser, ...updatedProfile };
          }
          showToast('Настройки сохранены');
          closeModal();
        } catch (err) {
          showToast(err?.message || 'Не удалось сохранить профиль');
        }
      });

      const tfaBtn = document.createElement('button');
      tfaBtn.type = 'button';
      tfaBtn.className = 'secondary';
      tfaBtn.textContent = me.two_factor_enabled ? 'Отключить 2FA' : 'Настроить 2FA';
      tfaBtn.addEventListener('click', async () => {
        try {
          if (me.two_factor_enabled) {
            openModal('Отключение 2FA', (b2) => {
              const s2 = document.createElement('div');
              s2.className = 'stack';
              const hint = document.createElement('div');
              hint.style.fontSize = '.85rem';
              hint.textContent = 'Введите текущий 6-значный код 2FA или пароль аккаунта:';
              const inp = document.createElement('input');
              inp.placeholder = 'Код 2FA (6 цифр) или пароль';
              const disBtn = document.createElement('button');
              disBtn.type = 'button';
              disBtn.className = 'danger';
              disBtn.textContent = 'Подтвердить отключение';
              disBtn.addEventListener('click', async () => {
                try {
                  const val = inp.value.trim();
                  const payload = /^\d{6}$/.test(val) ? { code: val } : { password: val };
                  await api('/auth/2fa/disable', { method: 'POST', body: JSON.stringify(payload) });
                  showToast('2FA отключена');
                  closeModal();
                } catch (err) {
                  showToast(err?.message || 'Не удалось отключить 2FA');
                }
              });
              s2.append(hint, inp, disBtn);
              b2.appendChild(s2);
            });
          } else {
            const setup = await api('/auth/2fa/setup', { method: 'POST' });
            openModal('Настройка 2FA (TOTP)', (b2) => {
              const s2 = document.createElement('div');
              s2.className = 'stack';
              const sec = document.createElement('div');
              sec.className = 'card-item';
              sec.textContent = `Секрет TOTP: ${setup.secret}`;
              const codeInp = document.createElement('input');
              codeInp.placeholder = 'Введите 6-значный код подтверждения';
              const enBtn = document.createElement('button');
              enBtn.type = 'button';
              enBtn.textContent = 'Подтвердить 2FA';
              enBtn.addEventListener('click', async () => {
                try {
                  await api('/auth/2fa/enable', {
                    method: 'POST',
                    body: JSON.stringify({ code: codeInp.value.trim() }),
                  });
                  showToast('2FA включена');
                  closeModal();
                } catch (err) {
                  showToast(err?.message || 'Неверный код 2FA');
                }
              });
              s2.append(sec, codeInp, enBtn);
              b2.appendChild(s2);
            });
          }
        } catch (err) {
          showToast(err?.message || 'Не удалось настроить 2FA');
        }
      });

      const pushRow = document.createElement('div');
      pushRow.className = 'row';
      const pushEnBtn = document.createElement('button');
      pushEnBtn.type = 'button';
      pushEnBtn.className = 'secondary sm';
      pushEnBtn.textContent = 'Включить Web Push';
      pushEnBtn.addEventListener('click', () => {
        enableWebPush().catch((err) => showToast(err && err.message ? err.message : 'Ошибка Web Push'));
      });
      const pushTestBtn = document.createElement('button');
      pushTestBtn.type = 'button';
      pushTestBtn.className = 'secondary sm';
      pushTestBtn.textContent = 'Тест Push';
      pushTestBtn.addEventListener('click', async () => {
        try {
          const res = await api('/users/me/push-test', { method: 'POST' });
          showToast(`Подписок: ${res.subscriptions}, отправлено: ${res.delivered}`);
        } catch (err) {
          showToast(err?.message || 'Не удалось отправить тест Push');
        }
      });
      pushRow.append(pushEnBtn, pushTestBtn);

      stack.append(info, nameInp, bioInp, emailInp, notifyLbl, onlineLbl, saveBtn, tfaBtn, pushRow);

      if (me.can_claim_admin && me.role !== 'admin') {
        const claimBtn = document.createElement('button');
        claimBtn.type = 'button';
        claimBtn.className = 'secondary';
        claimBtn.textContent = 'Стать администратором (первый запуск)';
        claimBtn.addEventListener('click', async () => {
          try {
            await api('/auth/claim-admin', { method: 'POST', body: JSON.stringify({}) });
            showToast('Вы получили права администратора');
            closeModal();
            initSession();
          } catch (err) {
            showToast(err?.message || 'Не удалось получить права администратора');
          }
        });
        stack.appendChild(claimBtn);
      }

      const sessTitle = document.createElement('b');
      sessTitle.style.marginTop = '.5rem';
      sessTitle.textContent = `Активные сессии (${(sessData.sessions || []).length})`;
      stack.appendChild(sessTitle);
      for (const s of (sessData.sessions || []).slice(0, 5)) {
        const card = document.createElement('div');
        card.className = 'card-item row';
        card.style.justifyContent = 'space-between';
        const span = document.createElement('span');
        span.textContent = `#${s.id} · ${s.ip_address || 'local'}`;
        const rev = document.createElement('button');
        rev.type = 'button';
        rev.className = 'danger sm';
        rev.textContent = 'Завершить';
        rev.addEventListener('click', async () => {
          try {
            await api(`/auth/sessions/${s.id}`, { method: 'DELETE' });
            card.remove();
          } catch (err) {
            showToast(err?.message || 'Не удалось завершить сессию');
          }
        });
        card.append(span, rev);
        stack.appendChild(card);
      }

      if (window.KrugAndroid && typeof window.KrugAndroid.openServerSettings === 'function') {
        const srvBtn = document.createElement('button');
        srvBtn.type = 'button';
        srvBtn.className = 'secondary';
        srvBtn.textContent = 'Адрес сервера (Android)';
        srvBtn.addEventListener('click', () => window.KrugAndroid.openServerSettings());
        stack.appendChild(srvBtn);
      }

      body.appendChild(stack);
    });
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить профиль');
  }
});

adminBtn.addEventListener('click', async () => {
  try {
    const [stats, usersData, metricsData, auditData, hooksData, logsData] = await Promise.all([
      api('/admin/stats'),
      api('/admin/users'),
      api('/metrics'),
      api('/admin/audit?limit=15'),
      api('/webhooks'),
      api('/admin/logs?limit=15'),
    ]);
    openModal('Панель администратора', (body) => {
      const stack = document.createElement('div');
      stack.className = 'stack';
      const statCard = document.createElement('div');
      statCard.className = 'card-item';
      statCard.textContent = `Пользователи: ${stats.users_total} (онлайн: ${stats.users_online}) · Чаты: ${stats.chats_total} · Сообщения: ${stats.messages_total} · Файлы: ${stats.files_total}`;
      const cacheCard = document.createElement('div');
      cacheCard.className = 'card-item';
      cacheCard.textContent = `Кэш: hits=${metricsData.cache.hits}, misses=${metricsData.cache.misses}, hit_rate=${metricsData.cache.hit_rate_percent}% · Запросы: ${metricsData.metrics.counters.requests_total || 0} · RAM: ${metricsData.metrics.memory_mb.heap_used} МБ · Рендер: ${renderMetrics.messagesMs.toFixed(1)} мс`;

      const toolsRow = document.createElement('div');
      toolsRow.className = 'row';
      toolsRow.style.flexWrap = 'wrap';
      const clrBtn = document.createElement('button');
      clrBtn.type = 'button';
      clrBtn.className = 'secondary sm';
      clrBtn.textContent = 'Очистить кэш';
      clrBtn.addEventListener('click', async () => {
        try {
          await api('/admin/cache/clear', { method: 'POST' });
          showToast('Кэш очищен');
        } catch (err) {
          showToast(err?.message || 'Не удалось очистить кэш');
        }
      });

      const fileClrBtn = document.createElement('button');
      fileClrBtn.type = 'button';
      fileClrBtn.className = 'secondary sm';
      fileClrBtn.textContent = 'Очистить старые файлы';
      fileClrBtn.addEventListener('click', async () => {
        try {
          const r = await api('/files/cleanup', { method: 'POST' });
          showToast(`Удалено файлов: ${r.removed}`);
        } catch (err) {
          showToast(err?.message || 'Не удалось очистить старые файлы');
        }
      });

      const exportBtn = document.createElement('button');
      exportBtn.type = 'button';
      exportBtn.className = 'secondary sm';
      exportBtn.textContent = 'Экспорт аудита';
      exportBtn.addEventListener('click', async () => {
        try {
          const res = await fetch('/admin/audit/export', {
            headers: getAuthHeaders(),
            credentials: 'same-origin',
          });
          if (!res.ok) throw new Error('Не удалось экспортировать аудит');
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = 'krug_audit_backup.json';
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 5000);
        } catch (err) {
          showToast(err?.message || 'Не удалось экспортировать аудит');
        }
      });
      const backupBtn = document.createElement('button');
      backupBtn.type = 'button';
      backupBtn.className = 'secondary sm';
      backupBtn.textContent = 'Снимок БД';
      backupBtn.addEventListener('click', async () => {
        try {
          const saved = await api('/admin/backup', { method: 'POST' });
          showToast(`Сохранено: ${saved.filename}`);
        } catch (err) {
          showToast(err?.message || 'Не удалось создать снимок БД');
        }
      });
      toolsRow.append(clrBtn, fileClrBtn, exportBtn, backupBtn);

      const usersTitle = document.createElement('b');
      usersTitle.textContent = 'Пользователи';
      stack.append(statCard, cacheCard, toolsRow, usersTitle);

      for (const u of usersData.items || []) {
        const row = document.createElement('div');
        row.className = 'card-item row';
        row.style.justifyContent = 'space-between';
        const lbl = document.createElement('span');
        lbl.textContent = `${u.username} (${u.role}) ${u.is_active ? '' : '[заблок.]'}`;
        row.appendChild(lbl);
        if (currentUser && u.id !== currentUser.id) {
          const blk = document.createElement('button');
          blk.type = 'button';
          blk.className = 'danger sm';
          blk.textContent = u.is_active ? 'Блок' : 'Разблок';
          blk.addEventListener('click', async () => {
            try {
              await api(`/admin/users/${u.id}/block?block=${u.is_active ? 1 : 0}`, { method: 'POST' });
              closeModal();
              adminBtn.click();
            } catch (err) {
              showToast(err?.message || 'Не удалось изменить статус пользователя');
            }
          });
          row.appendChild(blk);
        }
        stack.appendChild(row);
      }

      const hookTitle = document.createElement('b');
      hookTitle.textContent = `Вебхуки (${(hooksData.webhooks || []).length})`;
      stack.appendChild(hookTitle);
      for (const h of hooksData.webhooks || []) {
        const row = document.createElement('div');
        row.className = 'card-item row';
        row.style.justifyContent = 'space-between';
        const txt = document.createElement('span');
        txt.textContent = `[${h.channel || 'generic'}] ${h.event} → ${h.url}`;
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'danger sm';
        del.textContent = '✕';
        del.addEventListener('click', async () => {
          try {
            await api(`/webhooks/${h.id}`, { method: 'DELETE' });
            closeModal();
            adminBtn.click();
          } catch (err) {
            showToast(err?.message || 'Не удалось удалить вебхук');
          }
        });
        row.append(txt, del);
        stack.appendChild(row);
      }

      const hookForm = document.createElement('div');
      hookForm.className = 'row';
      hookForm.style.flexWrap = 'wrap';
      const hookCh = document.createElement('select');
      hookCh.style.flex = '1';
      for (const [val, label] of [
        ['generic', 'Generic JSON'],
        ['slack', 'Slack'],
        ['telegram', 'Telegram Bot'],
      ]) {
        const o = document.createElement('option');
        o.value = val;
        o.textContent = label;
        hookCh.appendChild(o);
      }
      const hookEv = document.createElement('select');
      hookEv.style.flex = '1';
      for (const ev of ['new_message', 'security_alert', 'chat_created', 'member_added', 'file_uploaded', 'system_error']) {
        const o = document.createElement('option');
        o.value = ev;
        o.textContent = ev;
        hookEv.appendChild(o);
      }
      const hookUrl = document.createElement('input');
      hookUrl.placeholder = 'https://example.com/webhook';
      const hookAddBtn = document.createElement('button');
      hookAddBtn.type = 'button';
      hookAddBtn.className = 'sm';
      hookAddBtn.textContent = '+ Вебхук';
      hookAddBtn.addEventListener('click', async () => {
        const url = hookUrl.value.trim();
        if (!url) return;
        try {
          await api('/webhooks', {
            method: 'POST',
            body: JSON.stringify({ url, event: hookEv.value, channel: hookCh.value }),
          });
          closeModal();
          adminBtn.click();
        } catch (err) {
          showToast(err?.message || 'Не удалось создать вебхук');
        }
      });
      hookForm.append(hookCh, hookEv, hookUrl, hookAddBtn);
      stack.appendChild(hookForm);

      const audTitle = document.createElement('b');
      audTitle.textContent = 'Последние события аудита';
      stack.appendChild(audTitle);
      for (const a of (auditData.entries || []).slice(0, 6)) {
        const card = document.createElement('div');
        card.className = 'card-item';
        card.textContent = `${formatTime(a.created_at)} · ${a.action} ${a.details || ''}`;
        stack.appendChild(card);
      }

      if (logsData.lines && logsData.lines.length > 0) {
        const logTitle = document.createElement('b');
        logTitle.textContent = 'Серверные логи (последние)';
        stack.appendChild(logTitle);
        for (const line of logsData.lines.slice(0, 5)) {
          const card = document.createElement('div');
          card.className = 'card-item';
          card.style.fontSize = '.76rem';
          card.textContent = line;
          stack.appendChild(card);
        }
      }
      body.appendChild(stack);
    });
  } catch (err) {
    showToast(err.message);
  }
});

// Keyboard shortcuts
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeModal();
  } else if (
    e.key === '/' &&
    document.activeElement &&
    !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName) &&
    currentChatId
  ) {
    e.preventDefault();
    searchBar.style.display = 'flex';
    msgSearchInput.focus();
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
  srvAuthBtn.style.marginTop = '.5rem';
  srvAuthBtn.textContent = 'Адрес сервера (Android)';
  srvAuthBtn.addEventListener('click', () => window.KrugAndroid.openServerSettings());
  authSection.appendChild(srvAuthBtn);
}

// Check existing cookie session on load
loadOAuthProviders();
initSession();
