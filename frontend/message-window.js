export function createMessageWindowRenderer({
  documentRef = globalThis.document,
  performanceRef = globalThis.performance,
  messagesElement,
  getLoadedMessages,
  getWindowEnd,
  setWindowEnd,
  getHasMoreOlder,
  getIsSearchView,
  getFirstUnreadMsgId,
  getUnreadWhileScrolled,
  setUnreadWhileScrolled,
  defaultMessageWindow,
  renderMetrics,
  computeMessageWindow,
  computeMessageGroupRoles,
  getMessageDateKey,
  formatDayLabel,
  buildMessageElement,
  createIcon,
  loadOlderMessages,
  updateScrollBottomButton,
}) {
  function renderEmptyState(mode) {
    messagesElement.innerHTML = '';
    const empty = documentRef.createElement('div');
    empty.className = 'messages-empty';

    const iconBox = documentRef.createElement('div');
    iconBox.className = 'empty-icon-box';
    iconBox.appendChild(createIcon(mode === 'search' ? 'search' : 'send', 24));

    const title = documentRef.createElement('div');
    title.className = 'empty-title';
    const sub = documentRef.createElement('div');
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
    messagesElement.appendChild(empty);
  }

  function ensureOlderButton(hiddenInMemory = 0) {
    let wrap = documentRef.getElementById('loadOlderWrap');
    if (!wrap) {
      wrap = documentRef.createElement('div');
      wrap.id = 'loadOlderWrap';
      const btn = documentRef.createElement('button');
      btn.id = 'loadOlderBtn';
      btn.type = 'button';
      btn.className = 'secondary sm';
      btn.addEventListener('click', loadOlderMessages);
      wrap.appendChild(btn);
      messagesElement.prepend(wrap);
    }
    const btn = documentRef.getElementById('loadOlderBtn');
    if (btn) {
      btn.textContent =
        hiddenInMemory > 0
          ? `Показать ранние сообщения (в памяти: ${hiddenInMemory})`
          : 'Показать ранние сообщения';
    }
    wrap.style.display = hiddenInMemory > 0 || getHasMoreOlder() ? 'flex' : 'none';
  }

  function ensureNewerButton(hiddenNewer = 0) {
    let wrap = documentRef.getElementById('loadNewerWrap');
    if (hiddenNewer <= 0) {
      if (wrap) wrap.style.display = 'none';
      return;
    }
    if (!wrap) {
      wrap = documentRef.createElement('div');
      wrap.id = 'loadNewerWrap';
      const btn = documentRef.createElement('button');
      btn.id = 'loadNewerBtn';
      btn.type = 'button';
      btn.className = 'secondary sm';
      btn.addEventListener('click', () => {
        setWindowEnd(null);
        renderMessageWindow({ scrollTo: 'bottom' });
      });
      wrap.appendChild(btn);
      messagesElement.appendChild(wrap);
    }
    const btn = documentRef.getElementById('loadNewerBtn');
    if (btn) {
      btn.textContent = `К последним сообщениям (скрыто: ${hiddenNewer})`;
    }
    wrap.style.display = 'flex';
    messagesElement.appendChild(wrap);
  }

  function createDayDivider(iso) {
    const div = documentRef.createElement('div');
    div.className = 'day-divider';
    div.dataset.dateKey = getMessageDateKey(iso);
    div.textContent = formatDayLabel(iso);
    return div;
  }

  function createUnreadDivider() {
    const div = documentRef.createElement('div');
    div.className = 'unread-divider';
    div.id = 'unreadDivider';
    const label = documentRef.createElement('span');
    label.textContent = 'Новые сообщения';
    div.appendChild(label);
    return div;
  }

  function renderMessageWindow({ scrollTo = 'bottom', preserveScrollFromBottom = null } = {}) {
    const loadedMessages = getLoadedMessages();
    const win = computeMessageWindow(loadedMessages.length, getWindowEnd(), defaultMessageWindow);
    if (performanceRef?.mark) {
      performanceRef.mark('krug:renderMessages:start');
    }
    messagesElement.innerHTML = '';
    ensureOlderButton(win.hiddenBefore);
    const visibleRows = loadedMessages.slice(win.start, win.end);
    if (visibleRows.length === 0) {
      renderEmptyState(getIsSearchView() ? 'search' : 'empty');
    } else {
      const frag = documentRef.createDocumentFragment();
      const searchView = getIsSearchView();
      const roles = computeMessageGroupRoles(visibleRows, searchView ? null : getFirstUnreadMsgId());
      let prevDateKey = '';
      for (let i = 0; i < visibleRows.length; i += 1) {
        const message = visibleRows[i];
        const dateKey = getMessageDateKey(message.created_at);
        if (dateKey && dateKey !== prevDateKey) {
          frag.appendChild(createDayDivider(message.created_at));
          prevDateKey = dateKey;
        }
        if (!searchView && getFirstUnreadMsgId() && message.id === getFirstUnreadMsgId()) {
          frag.appendChild(createUnreadDivider());
        }
        frag.appendChild(buildMessageElement(message, roles[i]));
      }
      messagesElement.appendChild(frag);
    }
    ensureNewerButton(win.hiddenAfter);
    if (performanceRef?.mark && performanceRef?.measure) {
      performanceRef.mark('krug:renderMessages:end');
      try {
        const measure = performanceRef.measure('krug:renderMessages', 'krug:renderMessages:start', 'krug:renderMessages:end');
        renderMetrics.messagesMs = measure.duration;
      } catch {}
    }
    if (preserveScrollFromBottom !== null) {
      messagesElement.scrollTop = Math.max(0, messagesElement.scrollHeight - preserveScrollFromBottom);
    } else if (scrollTo === 'unread') {
      const divider = documentRef.getElementById('unreadDivider');
      if (divider) {
        divider.scrollIntoView({ behavior: 'auto', block: 'center' });
      } else {
        messagesElement.scrollTop = messagesElement.scrollHeight;
        setUnreadWhileScrolled(0);
      }
    } else if (scrollTo === 'bottom') {
      messagesElement.scrollTop = messagesElement.scrollHeight;
      setUnreadWhileScrolled(0);
    }
    updateScrollBottomButton();
  }

  return {
    renderEmptyState,
    ensureOlderButton,
    ensureNewerButton,
    createDayDivider,
    createUnreadDivider,
    renderMessageWindow,
  };
}
