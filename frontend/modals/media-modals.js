import { formatBytes, formatVoiceDuration, isSafeHttpUrl } from '../format.js';
import { createAvatarElement } from './avatars.js';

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
          top.style.flexWrap = 'wrap';
          top.style.gap = '6px';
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
            info.style.flexWrap = 'wrap';
            info.style.gap = '6px';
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

export async function openWorkspaceMediaModal({
  workspaceId,
  workspaceName,
  api,
  fetchFileBlob,
  thumbUrlCache,
  formatTime,
  openModal,
  closeModal,
  showToast,
  onOpenLightbox,
  onJumpToChatMessage,
}) {
  if (!workspaceId) return;
  let activeTab = 'media';
  let searchQuery = '';
  let allItems = [];
  let counts = { media: 0, files: 0, voice: 0, links: 0 };

  const fetchData = async () => {
    const qParam = searchQuery.trim() ? `&q=${encodeURIComponent(searchQuery.trim())}` : '';
    const res = await api(`/workspaces/${workspaceId}/media?tab=all&limit=120${qParam}`);
    counts = res?.counts || { media: 0, files: 0, voice: 0, links: 0 };
    allItems = Array.isArray(res?.items) ? res.items : [];
  };

  try {
    await fetchData();
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить материалы пространства');
    return;
  }

  openModal(`Материалы: ${workspaceName || `Пространство #${workspaceId}`}`, (body) => {
    const stack = document.createElement('div');
    stack.className = 'stack';

    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.placeholder = 'Поиск файлов, ссылок и сообщений в пространстве…';
    searchInput.setAttribute('aria-label', 'Поиск по материалам пространства');

    const tabsRow = document.createElement('div');
    tabsRow.className = 'shared-media-tabs';
    tabsRow.setAttribute('role', 'tablist');

    const contentBox = document.createElement('div');
    contentBox.className = 'stack';
    contentBox.style.maxHeight = '52dvh';
    contentBox.style.overflowY = 'auto';

    const tabBtns = new Map();
    const syncTabLabels = () => {
      const defs = {
        media: `Медиа (${counts.media || 0})`,
        files: `Файлы (${counts.files || 0})`,
        voice: `Голосовые (${counts.voice || 0})`,
        links: `Ссылки (${counts.links || 0})`,
      };
      for (const [key, b] of tabBtns.entries()) {
        b.textContent = defs[key];
        b.classList.toggle('secondary', key !== activeTab);
        b.setAttribute('aria-selected', key === activeTab ? 'true' : 'false');
      }
    };

    const renderTab = () => {
      syncTabLabels();
      contentBox.innerHTML = '';
      const list = allItems.filter((item) => item.kind === activeTab);
      if (list.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'card-item muted-text';
        empty.textContent = searchQuery.trim()
          ? 'По вашему запросу ничего не найдено'
          : 'В этом разделе пространства пока ничего нет';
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
            caption: `${item.chat_title} — ${item.body || item.file.filename}`,
          }));
        list.forEach((item, idx) => {
          if (!item.file) return;
          const tile = document.createElement('button');
          tile.type = 'button';
          tile.className = 'shared-media-tile';
          tile.title = `${item.chat_title} · ${item.file.filename || ''}`;
          tile.setAttribute('aria-label', `${item.file.filename || 'Изображение'} из ${item.chat_title}`);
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
            if (typeof onOpenLightbox === 'function') onOpenLightbox(slides, idx);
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
        top.style.flexWrap = 'wrap';
        top.style.gap = '6px';
        const meta = document.createElement('span');
        meta.className = 'muted-text';
        meta.textContent = `${item.chat_title} · ${item.sender_username || 'Участник'} · ${formatTime(item.created_at)}`;
        const jumpBtn = document.createElement('button');
        jumpBtn.type = 'button';
        jumpBtn.className = 'secondary sm';
        jumpBtn.textContent = 'К сообщению';
        jumpBtn.addEventListener('click', () => {
          closeModal();
          if (typeof onJumpToChatMessage === 'function') {
            onJumpToChatMessage(item.chat_id, item.message_id);
          }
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
          const lbl = document.createElement('div');
          lbl.textContent = `Голосовое (${formatVoiceDuration(item.voice_duration_sec || 0)})`;
          card.appendChild(lbl);
        } else if (item.file) {
          const info = document.createElement('div');
          info.textContent = `${item.file.filename} (${formatBytes(item.file.size)})`;
          card.appendChild(info);
        }
        contentBox.appendChild(card);
      }
    };

    for (const key of ['media', 'files', 'voice', 'links']) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sm';
      b.setAttribute('role', 'tab');
      b.addEventListener('click', () => {
        activeTab = key;
        renderTab();
      });
      tabBtns.set(key, b);
      tabsRow.appendChild(b);
    }

    let debounceTimer = null;
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(async () => {
        try {
          await fetchData();
          if (contentBox.isConnected) renderTab();
        } catch {}
      }, 220);
    });

    stack.append(searchInput, tabsRow, contentBox);
    body.appendChild(stack);
    renderTab();
  });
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
      const empty = document.createElement('div');
      empty.className = 'card-item muted-text';
      empty.textContent = 'Нет закрепленных сообщений';
      body.appendChild(empty);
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
      head.style.flexWrap = 'wrap';
      head.style.gap = '6px';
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
        card.style.flexWrap = 'wrap';
        card.style.gap = '6px';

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
