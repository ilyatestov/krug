import { buildSearchSnippet, filterChatsLocally } from '../format.js';
import { createAvatarElement } from './avatars.js';

export function openQuickSwitcherModal({
  chats,
  api,
  currentUser,
  fetchAvatarUrl,
  openModal,
  closeModal,
  showToast,
  onSelectChat,
  onJumpToMessage,
  onOpenDirectChat,
}) {
  openModal('Поиск и быстрый переход', (body) => {
    const stack = document.createElement('div');
    stack.className = 'stack';

    const input = document.createElement('input');
    input.placeholder = 'Поиск по чатам, сообщениям и людям…';
    input.setAttribute('aria-label', 'Глобальный поиск');

    const statusLine = document.createElement('div');
    statusLine.className = 'muted-text hidden';

    const listEl = document.createElement('div');
    listEl.className = 'stack';
    listEl.style.maxHeight = '52dvh';
    listEl.style.overflowY = 'auto';

    let activeIdx = 0;
    let actionButtons = [];
    let debounceTimer = null;
    let searchSeq = 0;
    let closed = false;

    const syncActiveButtons = () => {
      if (actionButtons.length === 0) return;
      if (activeIdx >= actionButtons.length) activeIdx = 0;
      if (activeIdx < 0) activeIdx = actionButtons.length - 1;
      actionButtons.forEach((btn, idx) => {
        btn.classList.toggle('active', idx === activeIdx);
      });
      actionButtons[activeIdx]?.scrollIntoView({ block: 'nearest' });
    };

    const makeSectionTitle = (text) => {
      const h = document.createElement('div');
      h.className = 'search-section-title';
      h.textContent = text;
      return h;
    };

    const renderChatButtons = (items) => {
      for (const item of items) {
        const c = item.chat || item;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'secondary search-result-btn';

        const avPath = item.direct_peer?.avatar_path || c.avatar_path || null;
        const left = document.createElement('span');
        left.className = 'row';
        left.style.minWidth = '0';
        left.append(createAvatarElement(c.title || `#${c.id}`, c.id, true, avPath, fetchAvatarUrl));
        const name = document.createElement('span');
        name.className = 'search-result-title';
        name.textContent = c.title || `Чат #${c.id}`;
        left.appendChild(name);

        const right = document.createElement('span');
        right.className = 'tabular-nums search-result-meta';
        const isSaved = Boolean(item.is_saved || c.is_saved);
        const kindLabel = isSaved
          ? 'Заметки'
          : c.kind === 'direct'
            ? 'Личный'
            : c.kind === 'channel'
              ? 'Канал'
              : c.kind === 'topic'
                ? 'Тема'
                : 'Группа';
        right.textContent = c.topic || kindLabel;

        btn.append(left, right);
        btn.addEventListener('click', () => {
          closed = true;
          closeModal();
          onSelectChat(c.id);
        });
        actionButtons.push(btn);
        listEl.appendChild(btn);
      }
    };

    const renderLocalOnly = (query) => {
      listEl.innerHTML = '';
      actionButtons = [];
      activeIdx = 0;
      const filtered = filterChatsLocally(chats, query);
      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'card-item muted-text';
        empty.textContent = 'Подходящих чатов не найдено';
        listEl.appendChild(empty);
        return;
      }
      renderChatButtons(filtered);
      syncActiveButtons();
    };

    const renderGlobalResults = (data, query) => {
      if (closed) return;
      listEl.innerHTML = '';
      actionButtons = [];
      activeIdx = 0;

      const chatRows = Array.isArray(data?.chats) ? data.chats : [];
      const msgRows = Array.isArray(data?.messages) ? data.messages : [];
      const userRows = Array.isArray(data?.users) ? data.users : [];

      if (chatRows.length > 0) {
        listEl.appendChild(makeSectionTitle(`Чаты (${chatRows.length})`));
        renderChatButtons(chatRows);
      }

      if (msgRows.length > 0) {
        listEl.appendChild(makeSectionTitle(`Сообщения (${msgRows.length})`));
        for (const m of msgRows) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'secondary search-result-btn search-result-msg';

          const top = document.createElement('div');
          top.className = 'search-result-top';
          const chatLbl = document.createElement('span');
          chatLbl.className = 'search-result-title';
          chatLbl.textContent = m.chat_title || `Чат #${m.chat_id}`;
          const senderLbl = document.createElement('span');
          senderLbl.className = 'search-result-meta';
          senderLbl.textContent = m.sender_username ? `@${m.sender_username}` : '';
          top.append(chatLbl, senderLbl);

          const snippet = document.createElement('div');
          snippet.className = 'search-result-snippet';
          snippet.textContent = buildSearchSnippet(m.body, query, 130);

          btn.append(top, snippet);
          btn.addEventListener('click', () => {
            closed = true;
            closeModal();
            if (typeof onJumpToMessage === 'function') {
              void onJumpToMessage(m.chat_id, m.id);
            } else {
              onSelectChat(m.chat_id);
            }
          });
          actionButtons.push(btn);
          listEl.appendChild(btn);
        }
      }

      if (userRows.length > 0) {
        listEl.appendChild(makeSectionTitle(`Люди (${userRows.length})`));
        for (const u of userRows) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'secondary search-result-btn';

          const label = u.display_name || u.username;
          const left = document.createElement('span');
          left.className = 'row';
          left.style.minWidth = '0';
          left.append(createAvatarElement(label, u.id, true, u.avatar_path || null, fetchAvatarUrl));
          const name = document.createElement('span');
          name.className = 'search-result-title';
          name.textContent = label;
          left.appendChild(name);

          const right = document.createElement('span');
          right.className = 'search-result-meta';
          right.textContent = `@${u.username}`;

          btn.append(left, right);
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            try {
              const isSelf = currentUser && Number(currentUser.id) === Number(u.id);
              const chat = await api(isSelf ? '/chats/saved' : '/chats/direct', {
                method: 'POST',
                body: JSON.stringify(isSelf ? {} : { user_id: u.id }),
              });
              closed = true;
              closeModal();
              if (typeof onOpenDirectChat === 'function') {
                await onOpenDirectChat(chat.id);
              } else {
                onSelectChat(chat.id);
              }
            } catch (err) {
              btn.disabled = false;
              if (typeof showToast === 'function') {
                showToast(err?.message || 'Не удалось открыть чат с пользователем');
              }
            }
          });
          actionButtons.push(btn);
          listEl.appendChild(btn);
        }
      }

      if (actionButtons.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'card-item muted-text';
        empty.textContent = 'По вашему запросу ничего не найдено';
        listEl.appendChild(empty);
      } else {
        syncActiveButtons();
      }
    };

    const runSearch = () => {
      const query = input.value.trim();
      clearTimeout(debounceTimer);
      if (!query || typeof api !== 'function') {
        statusLine.classList.add('hidden');
        renderLocalOnly(query);
        return;
      }
      renderLocalOnly(query);
      const seq = ++searchSeq;
      statusLine.textContent = 'Ищем по сообщениям и пользователям…';
      statusLine.classList.remove('hidden');
      debounceTimer = setTimeout(async () => {
        try {
          const data = await api(`/search?q=${encodeURIComponent(query)}&limit=12`);
          if (closed || seq !== searchSeq) return;
          statusLine.classList.add('hidden');
          renderGlobalResults(data, query);
        } catch {
          if (closed || seq !== searchSeq) return;
          statusLine.classList.add('hidden');
        }
      }, 180);
    };

    input.addEventListener('input', runSearch);

    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' && actionButtons.length > 0) {
        e.preventDefault();
        activeIdx = (activeIdx + 1) % actionButtons.length;
        syncActiveButtons();
      } else if (e.key === 'ArrowUp' && actionButtons.length > 0) {
        e.preventDefault();
        activeIdx = (activeIdx - 1 + actionButtons.length) % actionButtons.length;
        syncActiveButtons();
      } else if (e.key === 'Enter' && actionButtons[activeIdx]) {
        e.preventDefault();
        actionButtons[activeIdx].click();
      }
    });

    renderLocalOnly('');
    stack.append(input, statusLine, listEl);
    body.appendChild(stack);
    input.focus();
  });
}

export function openHelpModal({ openModal }) {
  openModal('Справка и горячие клавиши', (body) => {
    const stack = document.createElement('div');
    stack.className = 'stack';

    const shortcuts = [
      ['Отправить сообщение', 'Enter'],
      ['Перенос строки в сообщении', 'Shift + Enter'],
      ['Быстрый переход по чатам', 'Ctrl / Cmd + K'],
      ['Предыдущий / следующий чат', 'Alt + ↑ / ↓'],
      ['Поиск по текущему чату', '/'],
      ['Открыть эту справку', '?'],
      ['Закрыть окно / поиск', 'Esc'],
      ['Отправить картинку из буфера', 'Ctrl / Cmd + V'],
      ['Отправить файл перетаскиванием', 'Drag & Drop в чат'],
    ];

    for (const [desc, keys] of shortcuts) {
      const row = document.createElement('div');
      row.className = 'shortcut-row';
      const left = document.createElement('span');
      left.textContent = desc;
      const right = document.createElement('span');
      right.className = 'kbd-hint';
      right.textContent = keys;
      row.append(left, right);
      stack.appendChild(row);
    }

    const mdTitle = document.createElement('b');
    mdTitle.style.marginTop = '0.4rem';
    mdTitle.textContent = 'Возможности мессенджера';
    const mdInfo = document.createElement('div');
    mdInfo.className = 'card-item';
    mdInfo.textContent =
      'Поддерживаются **жирный**, *курсив*, `код`, блоки ```код```, списки (- пункт), предпросмотр ссылок https://..., упоминания (@имя), опросы, голосовые сообщения, закрепление чатов наверху и просмотр профиля собеседника по клику на аватар или имя.';

    stack.append(mdTitle, mdInfo);
    body.appendChild(stack);
  });
}
