import {
  buildSearchSnippet,
  filterChatsLocally,
  formatBytes,
  formatLastSeen,
  formatVoiceDuration,
  getAvatarInitials,
  getAvatarTone,
  getCompactModePreference,
  isSafeHttpUrl,
  setCompactModePreference,
} from '/format.js';

export function applyAvatarElement(el, avatarPath, label, seed, fetchAvatarUrl) {
  if (!el) return;
  const isSm = el.classList.contains('sm');
  const isLg = el.classList.contains('lg');
  const isHidden = el.classList.contains('hidden');
  el.className = `avatar${isSm ? ' sm' : ''}${isLg ? ' lg' : ''} tone-${getAvatarTone(seed ?? label)}${isHidden ? ' hidden' : ''}`;
  const cleanPath = avatarPath ? String(avatarPath) : '';
  el.dataset.avatarPath = cleanPath;
  el.textContent = getAvatarInitials(label);

  if (cleanPath && typeof fetchAvatarUrl === 'function') {
    Promise.resolve(fetchAvatarUrl(cleanPath))
      .then((blobUrl) => {
        if (!blobUrl || el.dataset.avatarPath !== cleanPath) return;
        const img = document.createElement('img');
        img.className = 'avatar-img';
        img.src = blobUrl;
        img.alt = '';
        img.referrerPolicy = 'no-referrer';
        img.addEventListener('error', () => {
          if (el.dataset.avatarPath === cleanPath) {
            el.textContent = getAvatarInitials(label);
          }
        });
        el.textContent = '';
        el.appendChild(img);
      })
      .catch(() => {});
  }
}

export function createAvatarElement(label, seed, small = false, avatarPath = null, fetchAvatarUrl = null) {
  const av = document.createElement('span');
  av.className = `avatar${small ? ' sm' : ''} tone-${getAvatarTone(seed ?? label)}`;
  av.setAttribute('aria-hidden', 'true');
  applyAvatarElement(av, avatarPath, label, seed, fetchAvatarUrl);
  return av;
}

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

export async function openUserProfileModal({
  userId,
  currentUser,
  api,
  fetchAvatarUrl,
  openModal,
  closeModal,
  showToast,
  onOpenDirectChat,
}) {
  if (!userId) return;
  try {
    const profile = await api(`/users/${userId}`);
    const displayName = profile.display_name || profile.username || `#${userId}`;
    openModal('Профиль пользователя', (body) => {
      const stack = document.createElement('div');
      stack.className = 'stack';

      const hero = document.createElement('div');
      hero.className = 'profile-card-hero';
      const av = createAvatarElement(displayName, profile.id, false, profile.avatar_path || null, fetchAvatarUrl);
      av.classList.add('lg');

      const heroText = document.createElement('div');
      heroText.className = 'profile-card-meta';
      const titleEl = document.createElement('div');
      titleEl.className = 'profile-card-name';
      titleEl.textContent = displayName;
      const handleEl = document.createElement('div');
      handleEl.className = 'muted-text';
      const roleLabel =
        profile.role === 'admin' ? 'администратор' : profile.role === 'moderator' ? 'модератор' : 'участник';
      handleEl.textContent = `@${profile.username} · ${roleLabel}`;

      const statusEl = document.createElement('div');
      statusEl.className = `profile-presence${profile.is_online ? ' online' : ''}`;
      statusEl.textContent = formatLastSeen(
        Boolean(profile.is_online),
        profile.last_seen_at,
        new Date(),
        Boolean(profile.presence_hidden)
      );

      heroText.append(titleEl, handleEl, statusEl);
      hero.append(av, heroText);
      stack.appendChild(hero);

      if (profile.bio) {
        const bioCard = document.createElement('div');
        bioCard.className = 'card-item';
        const bioLbl = document.createElement('div');
        bioLbl.className = 'muted-text';
        bioLbl.textContent = 'О себе';
        const bioVal = document.createElement('div');
        bioVal.style.marginTop = '0.2rem';
        bioVal.textContent = profile.bio;
        bioCard.append(bioLbl, bioVal);
        stack.appendChild(bioCard);
      }

      if (profile.email || profile.phone) {
        const contactCard = document.createElement('div');
        contactCard.className = 'card-item stack';
        if (profile.email) {
          const emailRow = document.createElement('div');
          emailRow.textContent = `Email: ${profile.email}`;
          contactCard.appendChild(emailRow);
        }
        if (profile.phone) {
          const phoneRow = document.createElement('div');
          phoneRow.textContent = `Телефон: ${profile.phone}`;
          contactCard.appendChild(phoneRow);
        }
        stack.appendChild(contactCard);
      }

      if (typeof onOpenDirectChat === 'function') {
        const isSelf = currentUser && Number(currentUser.id) === Number(profile.id);
        const msgBtn = document.createElement('button');
        msgBtn.type = 'button';
        msgBtn.textContent = isSelf ? 'Открыть «Избранное»' : 'Написать сообщение';
        msgBtn.addEventListener('click', async () => {
          msgBtn.disabled = true;
          try {
            const directChat = await api('/chats/direct', {
              method: 'POST',
              body: JSON.stringify({ user_id: profile.id }),
            });
            closeModal();
            await onOpenDirectChat(directChat.id);
          } catch (err) {
            showToast(err?.message || 'Не удалось открыть личный чат');
            msgBtn.disabled = false;
          }
        });
        stack.appendChild(msgBtn);
      }

      body.appendChild(stack);
    });
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить профиль пользователя');
  }
}

export function openForwardMessageModal({
  message,
  messageIds,
  chats,
  currentChatId,
  api,
  fetchAvatarUrl,
  openModal,
  closeModal,
  showToast,
  onForwarded,
}) {
  const bulkIds = Array.isArray(messageIds) && messageIds.length > 0 ? messageIds : null;
  const isSavedTarget = (item) =>
    Boolean(item?.is_saved || item?.chat?.is_saved || (item?.chat?.kind === 'direct' && item?.chat?.title === 'Избранное'));
  const targetOptions = chats
    .filter((item) => item.chat && !item.chat.is_archived)
    .slice()
    .sort((a, b) => Number(isSavedTarget(b)) - Number(isSavedTarget(a)));

  openModal(bulkIds ? `Переслать сообщений: ${bulkIds.length}` : 'Переслать сообщение', (body) => {
    const stack = document.createElement('div');
    stack.className = 'stack';
    const preview = document.createElement('div');
    preview.className = 'card-item';
    preview.textContent = bulkIds
      ? `Выбрано сообщений: ${bulkIds.length}`
      : (message?.body || '').slice(0, 140);
    stack.appendChild(preview);

    if (targetOptions.length === 0) {
      const none = document.createElement('div');
      none.className = 'muted-text';
      none.textContent = 'Нет доступных чатов';
      stack.appendChild(none);
    } else {
      for (const item of targetOptions) {
        const c = item.chat;
        const avPath = item.direct_peer?.avatar_path || c.avatar_path || null;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'secondary';
        btn.style.justifyContent = 'space-between';
        const left = document.createElement('span');
        left.className = 'row';
        left.append(createAvatarElement(c.title || `#${c.id}`, c.id, true, avPath, fetchAvatarUrl));
        const label = document.createElement('span');
        label.textContent = c.title || `Чат #${c.id}`;
        left.appendChild(label);
        btn.appendChild(left);
        if (isSavedTarget(item)) {
          const hint = document.createElement('span');
          hint.className = 'muted-text';
          hint.textContent = 'Заметки';
          btn.appendChild(hint);
        } else if (c.kind === 'channel') {
          const hint = document.createElement('span');
          hint.className = 'muted-text';
          hint.textContent = 'Канал';
          btn.appendChild(hint);
        }
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            if (bulkIds) {
              await api(`/chats/${currentChatId}/messages/bulk-forward`, {
                method: 'POST',
                body: JSON.stringify({ target_chat_id: c.id, message_ids: bulkIds }),
              });
            } else {
              await api(`/chats/${currentChatId}/messages/${message.id}/forward`, {
                method: 'POST',
                body: JSON.stringify({ target_chat_id: c.id }),
              });
            }
            closeModal();
            showToast(`Переслано в «${c.title || '#' + c.id}»`);
            onForwarded(c.id);
          } catch (err) {
            btn.disabled = false;
            showToast(err?.message || 'Не удалось переслать сообщение');
          }
        });
        stack.appendChild(btn);
      }
    }
    body.appendChild(stack);
  });
}

export function openNewChatModal({
  currentUser,
  api,
  openModal,
  closeModal,
  onCreated,
}) {
  (async () => {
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
        ['channel', 'Канал (публикуют только админы)'],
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
        for (const u of dirUsers.slice(0, 12)) {
          const lbl = document.createElement('label');
          lbl.className = 'row';
          lbl.style.margin = '0.15rem 0';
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
      errP.style.color = 'var(--danger)';
      errP.style.fontSize = '0.85rem';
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
          await onCreated(created.id);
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
  })();
}

export async function openMembersModal({
  currentChatId,
  currentChatInfo,
  api,
  fetchAvatarUrl,
  openModal,
  closeModal,
  showToast,
  onChanged,
  onOpenUserProfile,
}) {
  try {
    const [members, dir] = await Promise.all([
      api(`/chats/${currentChatId}/members`),
      api('/users'),
    ]);
    openModal('Участники чата', (body) => {
      const stack = document.createElement('div');
      stack.className = 'stack';
      for (const m of members) {
        const card = document.createElement('div');
        card.className = 'card-item row';
        card.style.justifyContent = 'space-between';

        const left = document.createElement('button');
        left.type = 'button';
        left.className = 'member-profile-trigger';
        left.append(createAvatarElement(m.display_name || m.username, m.user_id, true, m.avatar_path || null, fetchAvatarUrl));
        const info = document.createElement('span');
        const statusText = m.is_online ? ' · в сети' : m.last_seen_at ? ` · ${formatLastSeen(false, m.last_seen_at)}` : '';
        info.textContent = `${m.display_name || m.username} (${m.role})${statusText}`;
        left.appendChild(info);
        if (typeof onOpenUserProfile === 'function') {
          left.addEventListener('click', () => {
            closeModal();
            onOpenUserProfile(m.user_id);
          });
        }
        card.appendChild(left);

        if (m.role !== 'owner' && currentChatInfo && ['owner', 'admin'].includes(currentChatInfo.my_role)) {
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'danger sm';
          rmBtn.textContent = 'Удалить';
          rmBtn.addEventListener('click', async () => {
            try {
              await api(`/chats/${currentChatId}/members/${m.user_id}`, { method: 'DELETE' });
              closeModal();
              onChanged();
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
            onChanged();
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
}

export function openChatSettingsModal({
  currentChatId,
  currentChatInfo,
  currentUser,
  api,
  fetchAvatarUrl,
  openModal,
  closeModal,
  showToast,
  onSaved,
  onArchived,
  onTogglePinChat,
}) {
  if (!currentChatInfo) return;
  openModal('Настройки чата', (body) => {
    const stack = document.createElement('div');
    stack.className = 'stack';

    const canEditChat =
      currentChatInfo.kind !== 'direct' &&
      ((currentUser && currentUser.role === 'admin') || ['owner', 'admin'].includes(currentChatInfo.my_role));

    if (canEditChat) {
      const avRow = document.createElement('div');
      avRow.className = 'avatar-edit-row';
      const avPreview = createAvatarElement(
        currentChatInfo.title || `#${currentChatId}`,
        currentChatId,
        false,
        currentChatInfo.avatar_path || null,
        fetchAvatarUrl
      );
      avPreview.classList.add('lg');

      const avRight = document.createElement('div');
      avRight.className = 'stack';
      const avLbl = document.createElement('div');
      avLbl.className = 'muted-text';
      avLbl.textContent = 'Аватарка чата (PNG/JPG/WebP, до 5 МБ)';
      const avBtns = document.createElement('div');
      avBtns.className = 'avatar-edit-actions';

      const avInput = document.createElement('input');
      avInput.type = 'file';
      avInput.accept = 'image/png,image/jpeg,image/gif,image/webp';
      avInput.className = 'hidden';

      const uploadAvBtn = document.createElement('button');
      uploadAvBtn.type = 'button';
      uploadAvBtn.className = 'secondary sm';
      uploadAvBtn.textContent = 'Загрузить фото';
      uploadAvBtn.addEventListener('click', () => avInput.click());

      const removeAvBtn = document.createElement('button');
      removeAvBtn.type = 'button';
      removeAvBtn.className = 'danger sm';
      removeAvBtn.textContent = 'Удалить';
      removeAvBtn.classList.toggle('hidden', !currentChatInfo.avatar_path);

      avInput.addEventListener('change', async () => {
        const file = avInput.files && avInput.files[0];
        avInput.value = '';
        if (!file) return;
        uploadAvBtn.disabled = true;
        try {
          const fd = new FormData();
          fd.append('avatar', file);
          const res = await api(`/chats/${currentChatId}/avatar`, { method: 'POST', body: fd });
          currentChatInfo.avatar_path = res.avatar_path;
          applyAvatarElement(avPreview, res.avatar_path, currentChatInfo.title || `#${currentChatId}`, currentChatId, fetchAvatarUrl);
          removeAvBtn.classList.remove('hidden');
          showToast('Аватарка чата обновлена');
          onSaved();
        } catch (err) {
          showToast(err?.message || 'Не удалось обновить аватарку чата');
        } finally {
          uploadAvBtn.disabled = false;
        }
      });

      removeAvBtn.addEventListener('click', async () => {
        removeAvBtn.disabled = true;
        try {
          await api(`/chats/${currentChatId}/avatar`, { method: 'DELETE' });
          currentChatInfo.avatar_path = null;
          applyAvatarElement(avPreview, null, currentChatInfo.title || `#${currentChatId}`, currentChatId, fetchAvatarUrl);
          removeAvBtn.classList.add('hidden');
          showToast('Аватарка чата удалена');
          onSaved();
        } catch (err) {
          showToast(err?.message || 'Не удалось удалить аватарку чата');
        } finally {
          removeAvBtn.disabled = false;
        }
      });

      avBtns.append(uploadAvBtn, removeAvBtn, avInput);
      avRight.append(avLbl, avBtns);
      avRow.append(avPreview, avRight);
      stack.appendChild(avRow);
    }

    const titleLbl = document.createElement('label');
    titleLbl.textContent = 'Название чата';
    const titleInp = document.createElement('input');
    titleInp.value = currentChatInfo.title || '';
    titleInp.placeholder = 'Название чата';
    const topicLbl = document.createElement('label');
    topicLbl.textContent = 'Тема чата';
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
        onSaved();
      } catch (err) {
        showToast(err?.message || 'Не удалось сохранить настройки чата');
      }
    });
    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'secondary';
    pinBtn.textContent = currentChatInfo.is_pinned ? 'Открепить чат из верха списка' : 'Закрепить чат наверху';
    pinBtn.addEventListener('click', async () => {
      if (typeof onTogglePinChat === 'function') {
        await onTogglePinChat(currentChatId);
        closeModal();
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
        onArchived();
      } catch (err) {
        showToast(err?.message || 'Не удалось обновить статус архива');
      }
    });
    stack.append(titleLbl, titleInp, topicLbl, topicInp, saveBtn, pinBtn);

    const canManageInvite = canEditChat;

    if (canManageInvite) {
      const inviteCard = document.createElement('div');
      inviteCard.className = 'card-item stack';

      const renderInviteSection = () => {
        inviteCard.innerHTML = '';
        const invTitle = document.createElement('b');
        invTitle.textContent = 'Пригласительная ссылка';
        inviteCard.appendChild(invTitle);

        const token = currentChatInfo.invite_token;
        if (token) {
          const inviteUrl = `${window.location.origin}/?invite=${encodeURIComponent(token)}`;
          const urlInput = document.createElement('input');
          urlInput.readOnly = true;
          urlInput.value = inviteUrl;
          urlInput.setAttribute('aria-label', 'Ссылка-приглашение в чат');
          urlInput.addEventListener('focus', () => urlInput.select());

          const btnsRow = document.createElement('div');
          btnsRow.className = 'invite-url-row';

          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.className = 'sm';
          copyBtn.textContent = 'Копировать';
          copyBtn.addEventListener('click', async () => {
            try {
              await navigator.clipboard.writeText(inviteUrl);
              showToast('Ссылка-приглашение скопирована');
            } catch {
              urlInput.select();
              showToast('Выделите и скопируйте ссылку вручную');
            }
          });

          const rotBtn = document.createElement('button');
          rotBtn.type = 'button';
          rotBtn.className = 'secondary sm';
          rotBtn.textContent = 'Обновить';
          rotBtn.addEventListener('click', async () => {
            rotBtn.disabled = true;
            try {
              const res = await api(`/chats/${currentChatId}/invite`, {
                method: 'POST',
                body: JSON.stringify({ rotate: true }),
              });
              currentChatInfo.invite_token = res.invite_token;
              renderInviteSection();
              showToast('Выпущена новая ссылка (старая отозвана)');
            } catch (err) {
              rotBtn.disabled = false;
              showToast(err?.message || 'Не удалось обновить ссылку');
            }
          });

          const revBtn = document.createElement('button');
          revBtn.type = 'button';
          revBtn.className = 'danger sm';
          revBtn.textContent = 'Отозвать';
          revBtn.addEventListener('click', async () => {
            revBtn.disabled = true;
            try {
              await api(`/chats/${currentChatId}/invite`, { method: 'DELETE' });
              currentChatInfo.invite_token = null;
              renderInviteSection();
              showToast('Пригласительная ссылка отозвана');
            } catch (err) {
              revBtn.disabled = false;
              showToast(err?.message || 'Не удалось отозвать ссылку');
            }
          });

          btnsRow.append(copyBtn, rotBtn, revBtn);
          inviteCard.append(urlInput, btnsRow);
        } else {
          const hint = document.createElement('div');
          hint.className = 'muted-text';
          hint.textContent = 'Создайте ссылку, чтобы любой участник с аккаунтом мог вступить в чат.';
          const genBtn = document.createElement('button');
          genBtn.type = 'button';
          genBtn.className = 'secondary sm';
          genBtn.textContent = 'Создать ссылку-приглашение';
          genBtn.addEventListener('click', async () => {
            genBtn.disabled = true;
            try {
              const res = await api(`/chats/${currentChatId}/invite`, {
                method: 'POST',
                body: JSON.stringify({}),
              });
              currentChatInfo.invite_token = res.invite_token;
              renderInviteSection();
              showToast('Ссылка-приглашение создана');
            } catch (err) {
              genBtn.disabled = false;
              showToast(err?.message || 'Не удалось создать ссылку');
            }
          });
          inviteCard.append(hint, genBtn);
        }
      };

      renderInviteSection();
      stack.appendChild(inviteCard);
    }

    stack.appendChild(archBtn);
    body.appendChild(stack);
  });
}

export function openInviteJoinModal({
  token,
  inviteInfo,
  api,
  fetchAvatarUrl,
  openModal,
  closeModal,
  showToast,
  onJoined,
}) {
  if (!inviteInfo || !inviteInfo.chat) return;
  const chat = inviteInfo.chat;
  const kindLabel =
    chat.kind === 'channel'
      ? 'Канал'
      : chat.kind === 'topic'
        ? 'Тематический чат'
        : 'Групповой чат';
  openModal('Приглашение в чат', (body) => {
    const stack = document.createElement('div');
    stack.className = 'stack';

    const hero = document.createElement('div');
    hero.className = 'profile-card-hero';
    const av = createAvatarElement(chat.title || `#${chat.id}`, chat.id, false, chat.avatar_path || null, fetchAvatarUrl);
    av.classList.add('lg');

    const meta = document.createElement('div');
    meta.className = 'profile-card-meta';
    const titleEl = document.createElement('div');
    titleEl.className = 'profile-card-name';
    titleEl.textContent = chat.title || `Чат #${chat.id}`;
    const subEl = document.createElement('div');
    subEl.className = 'muted-text tabular-nums';
    subEl.textContent = `${kindLabel} · участников: ${inviteInfo.member_count || 1}`;
    meta.append(titleEl, subEl);
    hero.append(av, meta);
    stack.appendChild(hero);

    if (chat.topic) {
      const topicCard = document.createElement('div');
      topicCard.className = 'card-item';
      topicCard.textContent = chat.topic;
      stack.appendChild(topicCard);
    }

    const joinBtn = document.createElement('button');
    joinBtn.type = 'button';
    joinBtn.textContent = inviteInfo.already_member ? 'Открыть чат' : 'Присоединиться к чату';
    joinBtn.addEventListener('click', async () => {
      if (inviteInfo.already_member) {
        closeModal();
        await onJoined(chat.id);
        return;
      }
      joinBtn.disabled = true;
      try {
        const res = await api(`/invites/${encodeURIComponent(token)}/join`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        closeModal();
        showToast(`Вы присоединились к «${chat.title || '#' + chat.id}»`);
        await onJoined(res?.chat?.id || chat.id);
      } catch (err) {
        joinBtn.disabled = false;
        showToast(err?.message || 'Не удалось вступить в чат');
      }
    });

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'secondary';
    cancelBtn.textContent = 'Отмена';
    cancelBtn.addEventListener('click', closeModal);

    stack.append(joinBtn, cancelBtn);
    body.appendChild(stack);
  });
}

export async function openNotificationsModal({
  loadNotifications,
  api,
  openModal,
  closeModal,
  showToast,
}) {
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
      row.textContent = `${n.is_read ? '' : 'Новое · '}${n.text}`;
      list.appendChild(row);
    }
    const markBtn = document.createElement('button');
    markBtn.type = 'button';
    markBtn.style.marginTop = '0.7rem';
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
}

export async function openProfileModal({
  currentUser,
  setCurrentUser,
  api,
  fetchAvatarUrl,
  openModal,
  closeModal,
  showToast,
  enableWebPush,
  initSession,
  hasAndroidSettings,
  onAndroidSettings,
  onCompactChange,
  onProfileUpdated,
}) {
  try {
    const [me, sessData] = await Promise.all([api('/auth/me'), api('/auth/sessions')]);
    openModal('Профиль и настройки', (body) => {
      const stack = document.createElement('div');
      stack.className = 'stack';

      const headerRow = document.createElement('div');
      headerRow.className = 'avatar-edit-row';
      const avEl = createAvatarElement(me.display_name || me.username, me.id, false, me.avatar_path || null, fetchAvatarUrl);
      avEl.classList.add('lg');

      const avRight = document.createElement('div');
      avRight.className = 'stack';
      const info = document.createElement('div');
      info.className = 'muted-text';
      info.textContent = `@${me.username} · роль: ${me.role} · 2FA: ${me.two_factor_enabled ? 'вкл' : 'выкл'}`;

      const avBtns = document.createElement('div');
      avBtns.className = 'avatar-edit-actions';
      const avFileInp = document.createElement('input');
      avFileInp.type = 'file';
      avFileInp.accept = 'image/png,image/jpeg,image/gif,image/webp';
      avFileInp.className = 'hidden';
      const uploadAvBtn = document.createElement('button');
      uploadAvBtn.type = 'button';
      uploadAvBtn.className = 'secondary sm';
      uploadAvBtn.textContent = 'Загрузить аватарку';
      uploadAvBtn.addEventListener('click', () => avFileInp.click());

      const delAvBtn = document.createElement('button');
      delAvBtn.type = 'button';
      delAvBtn.className = 'danger sm';
      delAvBtn.textContent = 'Удалить';
      delAvBtn.classList.toggle('hidden', !me.avatar_path);

      avFileInp.addEventListener('change', async () => {
        const file = avFileInp.files && avFileInp.files[0];
        avFileInp.value = '';
        if (!file) return;
        uploadAvBtn.disabled = true;
        try {
          const fd = new FormData();
          fd.append('avatar', file);
          const res = await api('/users/me/avatar', { method: 'POST', body: fd });
          me.avatar_path = res.avatar_path;
          if (currentUser) {
            setCurrentUser({ ...currentUser, avatar_path: res.avatar_path });
          }
          applyAvatarElement(avEl, res.avatar_path, me.display_name || me.username, me.id, fetchAvatarUrl);
          delAvBtn.classList.remove('hidden');
          showToast('Аватарка профиля обновлена');
          if (typeof onProfileUpdated === 'function') onProfileUpdated();
        } catch (err) {
          showToast(err?.message || 'Не удалось обновить аватарку');
        } finally {
          uploadAvBtn.disabled = false;
        }
      });

      delAvBtn.addEventListener('click', async () => {
        delAvBtn.disabled = true;
        try {
          await api('/users/me/avatar', { method: 'DELETE' });
          me.avatar_path = null;
          if (currentUser) {
            setCurrentUser({ ...currentUser, avatar_path: null });
          }
          applyAvatarElement(avEl, null, me.display_name || me.username, me.id, fetchAvatarUrl);
          delAvBtn.classList.add('hidden');
          showToast('Аватарка профиля удалена');
          if (typeof onProfileUpdated === 'function') onProfileUpdated();
        } catch (err) {
          showToast(err?.message || 'Не удалось удалить аватарку');
        } finally {
          delAvBtn.disabled = false;
        }
      });

      avBtns.append(uploadAvBtn, delAvBtn, avFileInp);
      avRight.append(info, avBtns);
      headerRow.append(avEl, avRight);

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
      notifyLbl.style.margin = '0.2rem 0';
      notifyLbl.append(notifyChk, document.createTextNode('Уведомления о сообщениях'));

      const onlineChk = document.createElement('input');
      onlineChk.type = 'checkbox';
      onlineChk.style.width = 'auto';
      onlineChk.checked = Boolean(me.privacy_online_visible);
      const onlineLbl = document.createElement('label');
      onlineLbl.className = 'row';
      onlineLbl.style.margin = '0.2rem 0';
      onlineLbl.append(onlineChk, document.createTextNode('Показывать статус в сети и время последнего визита'));

      const showEmailChk = document.createElement('input');
      showEmailChk.type = 'checkbox';
      showEmailChk.style.width = 'auto';
      showEmailChk.checked = Boolean(me.privacy_show_email);
      const showEmailLbl = document.createElement('label');
      showEmailLbl.className = 'row';
      showEmailLbl.style.margin = '0.2rem 0';
      showEmailLbl.append(showEmailChk, document.createTextNode('Показывать Email другим участникам в профиле'));

      const compactChk = document.createElement('input');
      compactChk.type = 'checkbox';
      compactChk.style.width = 'auto';
      compactChk.checked = getCompactModePreference(localStorage);
      compactChk.addEventListener('change', () => {
        const active = setCompactModePreference(localStorage, compactChk.checked);
        document.body.classList.toggle('compact-feed', active);
        if (typeof onCompactChange === 'function') onCompactChange(active);
      });
      const compactLbl = document.createElement('label');
      compactLbl.className = 'row';
      compactLbl.style.margin = '0.2rem 0';
      compactLbl.append(compactChk, document.createTextNode('Компактный режим ленты сообщений'));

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
            body: JSON.stringify({
              online_visible: onlineChk.checked ? 1 : 0,
              show_email: showEmailChk.checked ? 1 : 0,
            }),
          });
          if (currentUser && updatedProfile) {
            setCurrentUser({
              ...currentUser,
              display_name: updatedProfile.display_name ?? currentUser.display_name,
              bio: updatedProfile.bio ?? currentUser.bio,
              email: updatedProfile.email ?? currentUser.email,
              privacy_online_visible: onlineChk.checked ? 1 : 0,
              privacy_show_email: showEmailChk.checked ? 1 : 0,
            });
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
              hint.className = 'muted-text';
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

      stack.append(headerRow, nameInp, bioInp, emailInp, notifyLbl, onlineLbl, showEmailLbl, compactLbl, saveBtn, tfaBtn, pushRow);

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
      sessTitle.style.marginTop = '0.4rem';
      sessTitle.textContent = `Активные сессии (${(sessData.sessions || []).length})`;
      stack.appendChild(sessTitle);
      for (const s of (sessData.sessions || []).slice(0, 5)) {
        const card = document.createElement('div');
        card.className = 'card-item row tabular-nums';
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

      if (hasAndroidSettings) {
        const srvBtn = document.createElement('button');
        srvBtn.type = 'button';
        srvBtn.className = 'secondary';
        srvBtn.textContent = 'Адрес сервера (Android)';
        srvBtn.addEventListener('click', onAndroidSettings);
        stack.appendChild(srvBtn);
      }

      body.appendChild(stack);
    });
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить профиль');
  }
}

export async function openAdminModal({
  currentUser,
  renderMetrics,
  api,
  getAuthHeaders,
  formatTime,
  openModal,
  closeModal,
  showToast,
  reopenAdmin,
}) {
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
      statCard.className = 'card-item tabular-nums';
      statCard.textContent = `Пользователи: ${stats.users_total} (онлайн: ${stats.users_online}) · Чаты: ${stats.chats_total} · Сообщения: ${stats.messages_total} · Файлы: ${stats.files_total}`;
      const cacheCard = document.createElement('div');
      cacheCard.className = 'card-item tabular-nums';
      cacheCard.textContent = `Кэш: hits=${metricsData.cache.hits}, misses=${metricsData.cache.misses}, hit_rate=${metricsData.cache.hit_rate_percent}% · Запросы: ${metricsData.metrics.counters.requests_total || 0} · RAM: ${metricsData.metrics.memory_mb.heap_used} МБ · Рендер: ${renderMetrics.messagesMs.toFixed(1)} мс`;

      const toolsRow = document.createElement('div');
      toolsRow.className = 'row';
      toolsRow.style.flexWrap = 'wrap';

      const mkTool = (label, handler) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'secondary sm';
        b.textContent = label;
        b.addEventListener('click', handler);
        return b;
      };

      toolsRow.append(
        mkTool('Очистить кэш', async () => {
          try {
            await api('/admin/cache/clear', { method: 'POST' });
            showToast('Кэш очищен');
          } catch (err) {
            showToast(err?.message || 'Не удалось очистить кэш');
          }
        }),
        mkTool('Очистить старые файлы', async () => {
          try {
            const r = await api('/files/cleanup', { method: 'POST' });
            showToast(`Удалено файлов: ${r.removed}`);
          } catch (err) {
            showToast(err?.message || 'Не удалось очистить старые файлы');
          }
        }),
        mkTool('Экспорт аудита', async () => {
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
        }),
        mkTool('Снимок БД', async () => {
          try {
            const saved = await api('/admin/backup', { method: 'POST' });
            showToast(`Сохранено: ${saved.filename}`);
          } catch (err) {
            showToast(err?.message || 'Не удалось создать снимок БД');
          }
        })
      );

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
              reopenAdmin();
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
            reopenAdmin();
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
          reopenAdmin();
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
        card.className = 'card-item tabular-nums';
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
          card.style.fontSize = '0.76rem';
          card.textContent = line;
          stack.appendChild(card);
        }
      }
      body.appendChild(stack);
    });
  } catch (err) {
    showToast(err.message);
  }
}

export function openCreatePollModal({
  currentChatId,
  api,
  openModal,
  closeModal,
  showToast,
  onCreated,
}) {
  if (!currentChatId) return;
  openModal('Новый опрос', (body) => {
    const stack = document.createElement('div');
    stack.className = 'stack';

    const qLabel = document.createElement('label');
    qLabel.textContent = 'Вопрос';
    const qInput = document.createElement('input');
    qInput.placeholder = 'Например: Во сколько созвонимся сегодня?';
    qInput.maxLength = 240;

    const optsLabel = document.createElement('label');
    optsLabel.textContent = 'Варианты ответа (от 2 до 10)';
    const optsWrap = document.createElement('div');
    optsWrap.className = 'stack';

    const optionInputs = [];
    const syncRemoveButtons = () => {
      const rows = optsWrap.querySelectorAll('.poll-modal-opt-row');
      rows.forEach((row) => {
        const rm = row.querySelector('.poll-modal-opt-rm');
        if (rm) rm.disabled = optionInputs.length <= 2;
      });
    };

    const addOptionRow = (placeholderText) => {
      if (optionInputs.length >= 10) return;
      const row = document.createElement('div');
      row.className = 'row poll-modal-opt-row';
      const inp = document.createElement('input');
      inp.placeholder = placeholderText || `Вариант ${optionInputs.length + 1}`;
      inp.maxLength = 120;
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'secondary sm poll-modal-opt-rm';
      rmBtn.textContent = '✕';
      rmBtn.setAttribute('aria-label', 'Удалить вариант');
      rmBtn.addEventListener('click', () => {
        if (optionInputs.length <= 2) return;
        const idx = optionInputs.indexOf(inp);
        if (idx >= 0) optionInputs.splice(idx, 1);
        row.remove();
        syncRemoveButtons();
      });
      optionInputs.push(inp);
      row.append(inp, rmBtn);
      optsWrap.appendChild(row);
      syncRemoveButtons();
    };

    addOptionRow('Вариант 1');
    addOptionRow('Вариант 2');

    const addOptBtn = document.createElement('button');
    addOptBtn.type = 'button';
    addOptBtn.className = 'secondary sm';
    addOptBtn.textContent = '+ Добавить вариант';
    addOptBtn.addEventListener('click', () => {
      if (optionInputs.length >= 10) {
        showToast('Максимум 10 вариантов ответа');
        return;
      }
      addOptionRow();
      optionInputs[optionInputs.length - 1]?.focus();
    });

    const multiLbl = document.createElement('label');
    multiLbl.className = 'row';
    multiLbl.style.margin = '0.2rem 0';
    const multiChk = document.createElement('input');
    multiChk.type = 'checkbox';
    multiChk.style.width = 'auto';
    multiLbl.append(multiChk, document.createTextNode('Разрешить выбор нескольких вариантов'));

    const errBox = document.createElement('div');
    errBox.style.color = 'var(--danger)';
    errBox.style.fontSize = '0.84rem';

    const createBtn = document.createElement('button');
    createBtn.type = 'button';
    createBtn.textContent = 'Создать опрос';
    createBtn.addEventListener('click', async () => {
      const question = qInput.value.trim();
      const options = optionInputs.map((i) => i.value.trim()).filter(Boolean);
      if (question.length < 2) {
        errBox.textContent = 'Введите вопрос (минимум 2 символа)';
        qInput.focus();
        return;
      }
      if (options.length < 2) {
        errBox.textContent = 'Укажите минимум 2 варианта ответа';
        return;
      }
      createBtn.disabled = true;
      errBox.textContent = '';
      try {
        const res = await api(`/chats/${currentChatId}/polls`, {
          method: 'POST',
          body: JSON.stringify({
            question,
            options,
            allows_multiple: multiChk.checked,
          }),
        });
        closeModal();
        if (onCreated && res) {
          onCreated(res.id ? res : res.message);
        }
      } catch (err) {
        errBox.textContent = err?.message || 'Не удалось создать опрос';
      } finally {
        createBtn.disabled = false;
      }
    });

    stack.append(qLabel, qInput, optsLabel, optsWrap, addOptBtn, multiLbl, errBox, createBtn);
    body.appendChild(stack);
    qInput.focus();
  });
}

export function openAttachmentCaptionModal({
  file,
  previewUrl,
  initialCaption = '',
  openModal,
  closeModal,
  onSubmit,
}) {
  if (!file) return;
  const cleanup = () => {
    if (previewUrl) {
      try {
        URL.revokeObjectURL(previewUrl);
      } catch {}
    }
  };
  let submitted = false;
  openModal('Отправить вложение', (body, onCleanup) => {
    if (typeof onCleanup === 'function') {
      onCleanup(cleanup);
    }
    const stack = document.createElement('div');
    stack.className = 'stack';

    if (previewUrl) {
      const img = document.createElement('img');
      img.className = 'caption-preview-img';
      img.src = previewUrl;
      img.alt = file.name || 'Предпросмотр';
      stack.appendChild(img);
    }

    const fileCard = document.createElement('div');
    fileCard.className = 'card-item tabular-nums';
    fileCard.textContent = `${file.name} (${formatBytes(file.size)})`;
    stack.appendChild(fileCard);

    const capLbl = document.createElement('label');
    capLbl.textContent = 'Подпись к файлу (необязательно)';
    const capInp = document.createElement('textarea');
    capInp.rows = 2;
    capInp.maxLength = 2000;
    capInp.placeholder = 'Добавьте комментарий или оставьте пустым…';
    capInp.value = initialCaption;

    const btns = document.createElement('div');
    btns.className = 'row';
    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.style.flex = '1';
    sendBtn.textContent = 'Отправить';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'secondary';
    cancelBtn.textContent = 'Отмена';

    const submit = () => {
      if (submitted) return;
      submitted = true;
      const caption = capInp.value.trim();
      closeModal();
      cleanup();
      onSubmit(caption);
    };

    sendBtn.addEventListener('click', submit);
    cancelBtn.addEventListener('click', () => {
      closeModal();
      cleanup();
    });
    capInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submit();
      }
    });

    btns.append(sendBtn, cancelBtn);
    stack.append(capLbl, capInp, btns);
    body.appendChild(stack);
    capInp.focus();
  });
}

export async function openSharedMediaModal({
  chatId,
  api,
  fetchFileBlob,
  thumbUrlCache,
  formatTime,
  openModal,
  closeModal,
  showToast,
  onOpenLightbox,
  onJumpToMessage,
}) {
  if (!chatId) return;
  let activeTab = 'media';
  try {
    const initial = await api(`/chats/${chatId}/media?tab=all&limit=100`);
    const counts = initial?.counts || { media: 0, files: 0, voice: 0, links: 0 };
    const allItems = Array.isArray(initial?.items) ? initial.items : [];

    openModal('Материалы чата', (body) => {
      const stack = document.createElement('div');
      stack.className = 'stack';

      const tabsRow = document.createElement('div');
      tabsRow.className = 'shared-media-tabs';
      tabsRow.setAttribute('role', 'tablist');

      const contentBox = document.createElement('div');
      contentBox.className = 'stack';
      contentBox.style.maxHeight = '54dvh';
      contentBox.style.overflowY = 'auto';

      const tabDefs = [
        ['media', `Медиа (${counts.media || 0})`],
        ['files', `Файлы (${counts.files || 0})`],
        ['voice', `Голосовые (${counts.voice || 0})`],
        ['links', `Ссылки (${counts.links || 0})`],
      ];

      const tabBtns = new Map();
      const renderTab = () => {
        for (const [key, b] of tabBtns.entries()) {
          b.classList.toggle('secondary', key !== activeTab);
        }
        contentBox.innerHTML = '';
        const list = allItems.filter((item) => item.kind === activeTab);
        if (list.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'card-item muted-text';
          empty.textContent = 'В этом разделе пока ничего нет';
          contentBox.appendChild(empty);
          return;
        }

        if (activeTab === 'media') {
          const grid = document.createElement('div');
          grid.className = 'shared-media-grid';
          const slides = list
            .filter((item) => item.file)
            .map((item) => ({
              file: item.file,
              messageId: item.message_id,
              caption: item.body || item.file.filename,
            }));
          list.forEach((item, idx) => {
            if (!item.file) return;
            const tile = document.createElement('button');
            tile.type = 'button';
            tile.className = 'shared-media-tile';
            tile.setAttribute('aria-label', item.file.filename || 'Изображение');
            const img = document.createElement('img');
            img.alt = item.file.filename || '';
            img.referrerPolicy = 'no-referrer';
            const cached = thumbUrlCache.get(item.file.id);
            if (cached) {
              img.src = cached;
            } else {
              fetchFileBlob(item.file, true)
                .then((blob) => {
                  const url = URL.createObjectURL(blob);
                  thumbUrlCache.set(item.file.id, url);
                  img.src = url;
                })
                .catch(() => {});
            }
            tile.appendChild(img);
            tile.addEventListener('click', () => {
              closeModal();
              if (typeof onOpenLightbox === 'function') {
                onOpenLightbox(slides, idx);
              }
            });
            grid.appendChild(tile);
          });
          contentBox.appendChild(grid);
          return;
        }

        for (const item of list) {
          const card = document.createElement('div');
          card.className = 'card-item stack';

          const top = document.createElement('div');
          top.className = 'row tabular-nums';
          top.style.justifyContent = 'space-between';
          const meta = document.createElement('span');
          meta.className = 'muted-text';
          meta.textContent = `${item.sender_username || 'Участник'} · ${formatTime(item.created_at)}`;
          const jumpBtn = document.createElement('button');
          jumpBtn.type = 'button';
          jumpBtn.className = 'secondary sm';
          jumpBtn.textContent = 'Перейти';
          jumpBtn.addEventListener('click', () => {
            closeModal();
            if (typeof onJumpToMessage === 'function') onJumpToMessage(item.message_id);
          });
          top.append(meta, jumpBtn);
          card.appendChild(top);

          if (item.kind === 'links' && item.url && isSafeHttpUrl(item.url)) {
            const a = document.createElement('a');
            a.className = 'md-link';
            a.href = item.url;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.textContent = item.link_preview?.title ? `${item.link_preview.title} (${item.url})` : item.url;
            card.appendChild(a);
          } else if (item.kind === 'voice' && item.file) {
            const info = document.createElement('div');
            info.className = 'row';
            info.style.justifyContent = 'space-between';
            const lbl = document.createElement('span');
            lbl.textContent = `Голосовое (${formatVoiceDuration(item.voice_duration_sec || 0)})`;
            const dl = document.createElement('button');
            dl.type = 'button';
            dl.className = 'secondary sm';
            dl.textContent = 'Слушать / Скачать';
            dl.addEventListener('click', () => {
              closeModal();
              if (typeof onJumpToMessage === 'function') onJumpToMessage(item.message_id);
            });
            info.append(lbl, dl);
            card.appendChild(info);
          } else if (item.file) {
            const info = document.createElement('div');
            info.textContent = `${item.file.filename} (${formatBytes(item.file.size)})`;
            card.appendChild(info);
          }

          contentBox.appendChild(card);
        }
      };

      for (const [key, label] of tabDefs) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `sm${key !== activeTab ? ' secondary' : ''}`;
        b.textContent = label;
        b.addEventListener('click', () => {
          activeTab = key;
          renderTab();
        });
        tabBtns.set(key, b);
        tabsRow.appendChild(b);
      }

      stack.append(tabsRow, contentBox);
      body.appendChild(stack);
      renderTab();
    });
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить материалы чата');
  }
}

export function openPinnedMessagesModal({
  chatId,
  pinnedMessages,
  canUnpin,
  api,
  formatTime,
  openModal,
  closeModal,
  showToast,
  onJump,
  onPinnedUpdated,
}) {
  const items = Array.isArray(pinnedMessages) ? [...pinnedMessages] : [];
  openModal(`Закрепленные сообщения (${items.length})`, (body) => {
    if (items.length === 0) {
      body.textContent = 'Нет закрепленных сообщений';
      return;
    }
    const stack = document.createElement('div');
    stack.className = 'stack';
    for (const p of items) {
      const card = document.createElement('div');
      card.className = 'card-item stack';

      const head = document.createElement('div');
      head.className = 'row tabular-nums';
      head.style.justifyContent = 'space-between';
      const who = document.createElement('span');
      who.className = 'muted-text';
      who.textContent = `${p.sender_username || 'Участник'} · ${formatTime(p.created_at)}`;
      head.appendChild(who);

      const txt = document.createElement('div');
      txt.textContent = p.body;

      const rowBtns = document.createElement('div');
      rowBtns.className = 'row';
      const jumpBtn = document.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'secondary sm';
      jumpBtn.textContent = 'Перейти';
      jumpBtn.addEventListener('click', () => {
        closeModal();
        onJump(p.id);
      });
      rowBtns.appendChild(jumpBtn);

      if (canUnpin) {
        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'danger sm';
        rmBtn.textContent = 'Открепить';
        rmBtn.addEventListener('click', async () => {
          rmBtn.disabled = true;
          try {
            const res = await api(`/chats/${chatId}/pin`, {
              method: 'POST',
              body: JSON.stringify({ message_id: p.id, action: 'unpin' }),
            });
            card.remove();
            if (typeof onPinnedUpdated === 'function') onPinnedUpdated(res);
            showToast('Сообщение откреплено');
            if ((res.pinned_messages || []).length === 0) closeModal();
          } catch (err) {
            rmBtn.disabled = false;
            showToast(err?.message || 'Не удалось открепить сообщение');
          }
        });
        rowBtns.appendChild(rmBtn);
      }

      card.append(head, txt, rowBtns);
      stack.appendChild(card);
    }
    body.appendChild(stack);
  });
}

export async function openReadersModal({
  chatId,
  messageId,
  api,
  fetchAvatarUrl,
  formatTime,
  openModal,
  closeModal,
  showToast,
  onOpenUserProfile,
}) {
  if (!chatId || !messageId) return;
  try {
    const res = await api(`/chats/${chatId}/messages/${messageId}/readers`);
    const readers = Array.isArray(res?.readers) ? res.readers : [];
    openModal(`Прочитали (${readers.length})`, (body) => {
      if (readers.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'card-item muted-text';
        empty.textContent = 'Пока никто из собеседников не отметил это сообщение прочитанным';
        body.appendChild(empty);
        return;
      }
      const stack = document.createElement('div');
      stack.className = 'stack';
      for (const r of readers) {
        const card = document.createElement('div');
        card.className = 'card-item row';
        card.style.justifyContent = 'space-between';

        const left = document.createElement('button');
        left.type = 'button';
        left.className = 'member-profile-trigger';
        left.append(
          createAvatarElement(r.display_name || r.username, r.user_id, true, r.avatar_path || null, fetchAvatarUrl)
        );
        const nameSpan = document.createElement('span');
        nameSpan.textContent = r.display_name || r.username || `#${r.user_id}`;
        left.appendChild(nameSpan);
        if (typeof onOpenUserProfile === 'function') {
          left.addEventListener('click', () => {
            closeModal();
            onOpenUserProfile(r.user_id);
          });
        }

        const timeSpan = document.createElement('span');
        timeSpan.className = 'muted-text tabular-nums';
        timeSpan.textContent = formatTime(r.read_at);

        card.append(left, timeSpan);
        stack.appendChild(card);
      }
      body.appendChild(stack);
    });
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить список прочтений');
  }
}


