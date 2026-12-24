export function createChatListRenderer({
  documentRef = globalThis.document,
  performanceRef = globalThis.performance,
  listElement,
  getChats,
  getActiveFolder,
  getShowArchived,
  getActiveWorkspaceId = () => null,
  getWorkspaces = () => [],
  getCurrentChatId,
  getCurrentUser,
  localStorageRef,
  renderMetrics,
  syncDocumentTitleAndUnreadTab,
  filterChatsByFolder,
  filterChatsByWorkspace = (items) => items,
  createAvatarElement,
  fetchAvatarUrl,
  localizeChatKind,
  readChatDraft,
  selectChat,
  toggleChatPin,
  setButtonIcon,
}) {
  return function renderChatList() {
    if (performanceRef?.mark) {
      performanceRef.mark('krug:renderChats:start');
    }
    syncDocumentTitleAndUnreadTab();
    listElement.innerHTML = '';
    const chats = getChats();
    const showArchived = getShowArchived();
    const activeFolder = getActiveFolder();
    const activeWorkspaceId = getActiveWorkspaceId();
    const wsScopedChats = showArchived === 0
      ? filterChatsByWorkspace(chats, activeWorkspaceId, getWorkspaces())
      : chats;
    const visibleChats = showArchived === 0 ? filterChatsByFolder(wsScopedChats, activeFolder) : chats;
    if (visibleChats.length === 0) {
      const empty = documentRef.createElement('div');
      empty.className = 'card-item muted-text';
      empty.style.margin = '0.6rem';
      empty.textContent = showArchived
        ? 'Архив пуст'
        : activeWorkspaceId
          ? 'В этом пространстве пока нет подходящих чатов'
          : activeFolder === 'unread'
            ? 'Все чаты прочитаны'
            : activeFolder !== 'all'
              ? 'В этой папке пока нет чатов'
              : 'Нет чатов. Нажмите «+ Чат», чтобы создать первый.';
      listElement.appendChild(empty);
      return;
    }
    const listFrag = documentRef.createDocumentFragment();
    for (const item of visibleChats) {
      const c = item.chat;
      const unreadCount = Math.max(0, Number(item.unread_count || 0));
      const isPinned = Boolean(item.is_pinned);
      const row = documentRef.createElement('div');
      row.className =
        'chat-item' +
        (c.id === getCurrentChatId() ? ' active' : '') +
        (unreadCount > 0 ? ' has-unread' : '') +
        (isPinned ? ' pinned' : '');

      const mainBtn = documentRef.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'chat-item-main';

      const titleText = c.title || `Чат #${c.id}`;
      const avPath = item.direct_peer?.avatar_path || c.avatar_path || null;
      const avatar = createAvatarElement(titleText, c.id, false, avPath, fetchAvatarUrl);

      const content = documentRef.createElement('div');
      content.className = 'chat-item-content';

      const titleRow = documentRef.createElement('div');
      titleRow.className = 'chat-item-title';
      const titleSpan = documentRef.createElement('span');
      titleSpan.className = 'chat-item-name';
      titleSpan.textContent = titleText;

      const isSaved = Boolean(item.is_saved || c.is_saved);
      const kindText = isSaved ? 'Заметки' : localizeChatKind(c.kind);
      const rightMeta = documentRef.createElement('span');
      rightMeta.className = 'chat-item-meta-right';
      const kindSpan = documentRef.createElement('span');
      kindSpan.className = 'chat-item-kind';
      kindSpan.textContent = item.muted ? `${kindText} · тихо` : kindText;
      rightMeta.appendChild(kindSpan);
      if (unreadCount > 0) {
        const badge = documentRef.createElement('span');
        badge.className = 'unread-pill tabular-nums';
        badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
        rightMeta.appendChild(badge);
      }
      titleRow.append(titleSpan, rightMeta);

      const sub = documentRef.createElement('div');
      sub.className = 'chat-item-sub tabular-nums';
      const currentUser = getCurrentUser();
      const draft = currentUser ? readChatDraft(localStorageRef, currentUser.id, c.id) : '';
      if (draft) {
        const hint = documentRef.createElement('span');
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

      const pinBtn = documentRef.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = `chat-pin-btn${isPinned ? ' pinned' : ''}`;
      setButtonIcon(pinBtn, 'pin', '', 13);
      pinBtn.setAttribute('aria-label', isPinned ? `Открепить чат «${titleText}»` : `Закрепить чат «${titleText}»`);
      pinBtn.title = isPinned ? 'Открепить чат' : 'Закрепить чат наверху';
      pinBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        if (pinBtn.disabled) return;
        pinBtn.disabled = true;
        try {
          await toggleChatPin(c.id);
        } finally {
          pinBtn.disabled = false;
        }
      });

      row.append(mainBtn, pinBtn);
      listFrag.appendChild(row);
    }
    listElement.appendChild(listFrag);
    if (performanceRef?.mark && performanceRef?.measure) {
      performanceRef.mark('krug:renderChats:end');
      try {
        const measure = performanceRef.measure('krug:renderChats', 'krug:renderChats:start', 'krug:renderChats:end');
        renderMetrics.chatsMs = measure.duration;
      } catch {}
    }
  };
}
