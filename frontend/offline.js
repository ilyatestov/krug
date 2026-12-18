export function createOfflineQueueController({
  api,
  queueStore,
  getCurrentUser,
  getCurrentChatId,
  loadMessages,
  loadChats,
  showToast,
  banner,
  navigatorRef = globalThis.navigator,
  windowRef = globalThis.window,
}) {
  let queue = [];
  let flushPromise = null;

  function updateBanner() {
    if (!banner) return;

    const online = Boolean(navigatorRef?.onLine);
    const user = getCurrentUser();

    if (!online) {
      banner.textContent =
        queue.length > 0
          ? `Нет соединения с сервером — в очереди сообщений: ${queue.length}`
          : 'Нет соединения с сервером — сообщения будут отправлены при восстановлении сети';
      banner.style.display = 'block';
      return;
    }

    if (queue.length > 0 && user) {
      banner.textContent = `Отправка отложенных сообщений (${queue.length})…`;
      banner.style.display = 'block';
      return;
    }

    banner.style.display = 'none';
  }

  function refresh() {
    const user = getCurrentUser();
    if (user) queue = queueStore.read(user.id);
    updateBanner();
    return queue.length;
  }

  function enqueue(chatId, payload) {
    const user = getCurrentUser();
    if (user) {
      queue = queueStore.enqueue(user.id, chatId, payload);
    } else {
      queue.push({ id: String(Date.now()), chatId, payload });
    }
    updateBanner();
    return queue.length;
  }

  async function flush() {
    const user = getCurrentUser();
    if (!user || !navigatorRef?.onLine) return;

    queue = queueStore.read(user.id);
    if (queue.length === 0) {
      updateBanner();
      return;
    }
    if (flushPromise) return flushPromise;

    const userId = user.id;
    flushPromise = (async () => {
      const snapshot = [...queue];
      const sentIds = [];

      for (const item of snapshot) {
        try {
          await api(`/chats/${item.chatId}/messages`, {
            method: 'POST',
            body: JSON.stringify(item.payload),
          });
          sentIds.push(item.id);
        } catch (error) {
          if (
            error &&
            typeof error.status === 'number' &&
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 408 &&
            error.status !== 429
          ) {
            sentIds.push(item.id);
          } else {
            break;
          }
        }
      }

      if (sentIds.length > 0) {
        queue = queueStore.remove(userId, sentIds);
        const chatId = getCurrentChatId();
        if (chatId) void loadMessages(chatId);
        void loadChats();
        if (queue.length === 0) {
          showToast('Отложенные сообщения отправлены');
        }
      }

      updateBanner();
    })().finally(() => {
      flushPromise = null;
    });

    return flushPromise;
  }

  function updateOnlineState() {
    const user = getCurrentUser();
    if (user) queue = queueStore.read(user.id);
    updateBanner();
    if (navigatorRef?.onLine && queue.length > 0 && user) {
      void flush();
    }
  }

  function init() {
    windowRef?.addEventListener('online', updateOnlineState);
    windowRef?.addEventListener('offline', updateOnlineState);
    updateBanner();
  }

  return {
    enqueue,
    flush,
    hasQueuedMessages: () => queue.length > 0,
    getQueue: () => queue.slice(),
    init,
    refresh,
    updateBanner,
    updateOnlineState,
  };
}
