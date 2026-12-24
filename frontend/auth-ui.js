import { clearToken, getToken, setToken } from './api.js';
import {
  getCompactModePreference,
  getSidebarCollapsedPreference,
  getTextScalePreference,
} from './format.js';
import { setButtonIcon } from './icons.js';

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) output[i] = raw.charCodeAt(i);
  return output;
}

export function createAuthController({
  state,
  dom,
  api,
  offline,
  realtime,
  media,
  actions,
  closeModal,
  showToast,
  onSyncTheme,
  onSyncToken,
}) {
  let firebaseClientAuthPromise = null;

  function updateThemeIcon() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    setButtonIcon(dom.themeBtn, isDark ? 'sun' : 'moon', '', 16);
    dom.themeBtn.title = isDark ? 'Переключить на светлую тему' : 'Переключить на темную тему';
    dom.themeBtn.setAttribute('aria-pressed', String(isDark));
    onSyncTheme(isDark ? 'dark' : 'light');
  }

  function initThemeAndCompactMode() {
    const savedTheme = localStorage.getItem('krug_theme') || 'light';
    document.documentElement.setAttribute('data-theme', savedTheme);
    document.documentElement.setAttribute('data-text-scale', getTextScalePreference(localStorage));
    document.body.classList.toggle('compact-feed', getCompactModePreference(localStorage));
    const collapsed = getSidebarCollapsedPreference(localStorage);
    document.body.classList.toggle('sidebar-collapsed', collapsed);
    if (dom.sidebarToggleBtn) {
      dom.sidebarToggleBtn.setAttribute('aria-pressed', collapsed ? 'true' : 'false');
    }
    updateThemeIcon();
  }

  function clearSession() {
    clearToken();
    onSyncToken('');
    state.currentUser = null;
    state.currentChatId = null;
    state.currentChatInfo = null;
    state.chats = [];
    state.workspaces = [];
    state.activeWorkspaceId = null;
    if (typeof actions.renderWorkspaceSelect === 'function') actions.renderWorkspaceSelect();
    if (typeof actions.resetCalls === 'function') actions.resetCalls();
    state.activeFolder = 'all';
    state.showArchived = 0;
    state.replyToMsg = null;
    state.oldestLoadedId = null;
    state.hasMoreOlder = false;
    state.loadedMessages = [];
    state.windowEnd = null;
    state.isSearchView = false;
    state.unreadWhileScrolled = 0;
    state.chatLastReadAt = null;
    state.firstUnreadMsgId = null;
    state.mentionState = null;
    state.mentionMatches = [];
    state.pinnedList = [];
    state.activePinnedIdx = 0;
    state.selectionMode = false;
    state.selectedMsgIds.clear();
    actions.syncSelectionUi();
    actions.closeEmojiPicker();
    if (dom.mentionPopup) dom.mentionPopup.classList.add('hidden');
    media.clearThumbCache();
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_MEDIA_CACHE' });
      }
      if (typeof caches !== 'undefined' && caches.delete) {
        void caches.delete('krug-media-v1').catch(() => {});
      }
    } catch {}
    realtime.disconnect();
    document.title = 'Круг — чат';
    if (dom.tabFolderUnread) dom.tabFolderUnread.textContent = 'Новые';
    actions.syncSidebarTabs();
    actions.updateComposerWriteAccess();
    dom.wsStatusEl.classList.add('hidden');
    closeModal();
    dom.pinnedBanner.style.display = 'none';
    dom.uploadProgressWrap.style.display = 'none';
    dom.chatHeaderAvatar.classList.add('hidden');
    dom.chatHeaderTitle.textContent = 'Выберите чат';
    dom.chatHeaderMeta.textContent = '';
    dom.appEl.style.display = 'none';
    dom.appEl.classList.remove('chat-open');
    dom.mobileBackBtn.classList.remove('visible');
    dom.authSection.style.display = 'block';
    dom.logoutBtn.classList.add('hidden');
    dom.adminBtn.classList.add('hidden');
    if (dom.sidebarToggleBtn) dom.sidebarToggleBtn.classList.add('hidden');
    if (dom.quickSwitchBtn) dom.quickSwitchBtn.classList.add('hidden');
    dom.chatlistEl.innerHTML = '';
    dom.messagesEl.innerHTML = '';
    actions.updateScrollBottomButton();
  }

  function showApp() {
    dom.authSection.style.display = 'none';
    dom.appEl.style.display = 'flex';
    dom.logoutBtn.classList.remove('hidden');
    dom.wsStatusEl.classList.remove('hidden');
    if (dom.sidebarToggleBtn) dom.sidebarToggleBtn.classList.remove('hidden');
    if (dom.quickSwitchBtn) dom.quickSwitchBtn.classList.remove('hidden');
    if (state.currentUser && state.currentUser.role === 'admin') {
      dom.adminBtn.classList.remove('hidden');
    } else {
      dom.adminBtn.classList.add('hidden');
    }
  }

  async function initSession() {
    try {
      const sess = await api('/auth/session');
      if (!sess || !sess.authenticated || !sess.user) {
        clearSession();
        if (state.pendingInviteToken && dom.authErr) {
          dom.authErr.style.color = 'var(--accent)';
          dom.authErr.textContent = 'Войдите или зарегистрируйтесь, чтобы принять приглашение в чат';
        }
        return;
      }
      state.currentUser = sess.user;
      onSyncToken(getToken() || '');
      if (state.currentUser.theme && (state.currentUser.theme === 'light' || state.currentUser.theme === 'dark')) {
        document.documentElement.setAttribute('data-theme', state.currentUser.theme);
        localStorage.setItem('krug_theme', state.currentUser.theme);
        updateThemeIcon();
      }
      showApp();
      offline.refresh();
      realtime.connect();
      await Promise.all([
        actions.loadChats(),
        actions.loadNotifications(),
        typeof actions.loadWorkspaces === 'function' ? actions.loadWorkspaces() : Promise.resolve(),
        typeof actions.syncActiveCalls === 'function' ? actions.syncActiveCalls() : Promise.resolve(),
        typeof actions.hydrateDrafts === 'function' ? actions.hydrateDrafts() : Promise.resolve(),
      ]);
      if (!state.currentChatId && state.chats.length === 0) {
        actions.renderEmptyState('no-chat');
      }
      if (navigator.onLine && offline.hasQueuedMessages()) {
        void offline.flush();
      }
      if (state.pendingInviteToken) {
        void actions.handlePendingInvite();
      }
    } catch {
      clearSession();
      if (state.pendingInviteToken && dom.authErr) {
        dom.authErr.style.color = 'var(--accent)';
        dom.authErr.textContent = 'Войдите или зарегистрируйтесь, чтобы принять приглашение в чат';
      }
    }
  }

  let authBusy = false;

  async function handleAuth(isRegister) {
    if (authBusy) return;
    dom.authErr.style.color = '';
    dom.authErr.textContent = '';
    const username = dom.uInput.value.trim();
    const password = dom.pInput.value;
    const totpCode = dom.totpInput.value.trim();
    if (!username || !password) {
      dom.authErr.textContent = 'Введите имя пользователя и пароль';
      (!username ? dom.uInput : dom.pInput)?.focus();
      return;
    }
    authBusy = true;
    if (dom.loginBtn) dom.loginBtn.disabled = true;
    if (dom.regBtn) dom.regBtn.disabled = true;
    if (dom.googleLoginBtn) dom.googleLoginBtn.disabled = true;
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
      onSyncToken(data.token || '');
      dom.pInput.value = '';
      dom.totpInput.value = '';
      dom.totpWrap.classList.add('hidden');
      await initSession();
    } catch (err) {
      if (err.data && err.data.two_factor_required) {
        dom.totpWrap.classList.remove('hidden');
        dom.totpInput.focus();
      }
      dom.authErr.textContent = err.message;
    } finally {
      authBusy = false;
      if (dom.loginBtn) dom.loginBtn.disabled = false;
      if (dom.regBtn) dom.regBtn.disabled = false;
      if (dom.googleLoginBtn) dom.googleLoginBtn.disabled = false;
    }
  }

  async function getFirebaseClientAuth() {
    if (firebaseClientAuthPromise) return firebaseClientAuthPromise;
    firebaseClientAuthPromise = (async () => {
      const cfg = await api('/auth/firebase-config');
      if (!cfg || !cfg.apiKey || !cfg.projectId) {
        throw new Error('Вход через Google не настроен');
      }
      const [{ initializeApp, getApps, getApp }, { getAuth, GoogleAuthProvider, signInWithPopup }] =
        await Promise.all([
          import('https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js'),
          import('https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js'),
        ]);
      const fbApp = getApps().length ? getApp() : initializeApp(cfg);
      return { auth: getAuth(fbApp), GoogleAuthProvider, signInWithPopup };
    })();
    return firebaseClientAuthPromise;
  }

  async function handleGoogleLogin() {
    if (authBusy) return;
    dom.authErr.textContent = '';
    authBusy = true;
    if (dom.loginBtn) dom.loginBtn.disabled = true;
    if (dom.regBtn) dom.regBtn.disabled = true;
    if (dom.googleLoginBtn) dom.googleLoginBtn.disabled = true;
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
      onSyncToken(data.token || '');
      await initSession();
    } catch (err) {
      firebaseClientAuthPromise = null;
      dom.authErr.textContent = err && err.message ? err.message : 'Не удалось войти через Google';
    } finally {
      authBusy = false;
      if (dom.loginBtn) dom.loginBtn.disabled = false;
      if (dom.regBtn) dom.regBtn.disabled = false;
      if (dom.googleLoginBtn) dom.googleLoginBtn.disabled = false;
    }
  }

  async function loadOAuthProviders() {
    const box = dom.$('oauthProvidersBox');
    if (!dom.extraOAuthBtns) return;
    try {
      const data = await api('/auth/oauth/providers');
      dom.extraOAuthBtns.innerHTML = '';
      let anyEnabled = false;
      for (const p of data.providers || []) {
        if (p.id === 'google') {
          if (p.enabled) anyEnabled = true;
          if (dom.googleLoginBtn) dom.googleLoginBtn.classList.toggle('hidden', !p.enabled);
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
          dom.extraOAuthBtns.appendChild(b);
        }
      }
      if (box) box.classList.toggle('hidden', !anyEnabled);
    } catch {
      if (box) box.classList.add('hidden');
    }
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

  function bindEvents() {
    dom.loginBtn.addEventListener('click', () => handleAuth(false));
    dom.regBtn.addEventListener('click', () => handleAuth(true));
    if (dom.googleLoginBtn) {
      dom.googleLoginBtn.addEventListener('click', handleGoogleLogin);
    }
    if (dom.togglePassBtn) {
      dom.togglePassBtn.addEventListener('click', () => {
        const showing = dom.pInput.type === 'text';
        const nextLabel = showing ? 'Показать пароль' : 'Скрыть пароль';
        dom.pInput.type = showing ? 'password' : 'text';
        setButtonIcon(dom.togglePassBtn, showing ? 'eye' : 'eyeOff', '', 16);
        dom.togglePassBtn.setAttribute('aria-label', nextLabel);
        dom.togglePassBtn.setAttribute('aria-pressed', String(!showing));
        dom.togglePassBtn.title = nextLabel;
      });
    }
    for (const authInp of [dom.uInput, dom.pInput, dom.totpInput].filter(Boolean)) {
      authInp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void handleAuth(false);
        }
      });
    }
    dom.logoutBtn.addEventListener('click', async () => {
      if (dom.logoutBtn.disabled) return;
      dom.logoutBtn.disabled = true;
      realtime.disconnect();
      try {
        await api('/auth/logout', { method: 'POST' });
      } catch {} finally {
        dom.logoutBtn.disabled = false;
      }
      clearSession();
    });
    dom.themeBtn.addEventListener('click', async () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('krug_theme', next);
      updateThemeIcon();
      if (state.currentUser) {
        try {
          await api('/users/me/theme', { method: 'PUT', body: JSON.stringify({ theme: next }) });
        } catch {}
      }
    });
    if (dom.wsStatusEl) {
      dom.wsStatusEl.addEventListener('click', () => {
        if (!state.currentUser) return;
        if (realtime.getMode() === 'ws') {
          showToast('Канал WebSocket уже активен');
          return;
        }
        realtime.reconnectNow();
        showToast('Повторное подключение к каналу связи…');
      });
    }
  }

  return {
    initThemeAndCompactMode,
    updateThemeIcon,
    clearSession,
    initSession,
    loadOAuthProviders,
    enableWebPush,
    bindEvents,
  };
}
