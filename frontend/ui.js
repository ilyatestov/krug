export function showToast(text) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2500);
}

export function syncSearchSenderOptions(selectEl, members) {
  if (!selectEl) return;
  const prev = selectEl.value;
  selectEl.innerHTML = '';
  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = 'Все авторы';
  selectEl.appendChild(allOpt);
  for (const m of Array.isArray(members) ? members : []) {
    if (!m || !m.user_id) continue;
    const opt = document.createElement('option');
    opt.value = String(m.user_id);
    opt.textContent = m.display_name || (m.username ? `@${m.username}` : `#${m.user_id}`);
    selectEl.appendChild(opt);
  }
  if (prev && Array.from(selectEl.options).some((o) => o.value === prev)) selectEl.value = prev;
}

export function buildChatSearchParams(dom) {
  const params = new URLSearchParams();
  const q = dom.msgSearchInput?.value.trim() || '';
  const type = dom.msgSearchType?.value || 'all';
  const senderId = dom.msgSearchSender?.value || '';
  const dateFrom = dom.msgSearchDateFrom?.value || '';
  const dateTo = dom.msgSearchDateTo?.value || '';
  if (q) params.set('q', q);
  if (type && type !== 'all') params.set('type', type);
  if (senderId) params.set('sender_id', senderId);
  if (dateFrom) params.set('date_from', dateFrom);
  if (dateTo) params.set('date_to', dateTo);
  return { params, hasQueryOrFilters: Boolean(q || (type && type !== 'all') || senderId || dateFrom || dateTo) };
}

export function resetSearchFilterInputs(dom) {
  if (dom.msgSearchInput) dom.msgSearchInput.value = '';
  if (dom.msgSearchType) dom.msgSearchType.value = 'all';
  if (dom.msgSearchSender) dom.msgSearchSender.value = '';
  if (dom.msgSearchDateFrom) dom.msgSearchDateFrom.value = '';
  if (dom.msgSearchDateTo) dom.msgSearchDateTo.value = '';
}

export function bindChatSearchEvents({ state, dom, api, actions, showToast }) {
  const runSearch = async () => {
    if (!state.currentChatId) return;
    const { params, hasQueryOrFilters } = buildChatSearchParams(dom);
    if (!hasQueryOrFilters) return actions.loadMessages(state.currentChatId);
    try {
      state.isSearchView = true;
      const res = await api(`/chats/${state.currentChatId}/messages/search?${params.toString()}`);
      dom.messagesEl.innerHTML = '';
      const found = res.messages || [];
      if (found.length === 0) actions.renderEmptyState('search');
      else for (const m of found) actions.appendMessage(m);
    } catch (err) {
      showToast(err?.message || 'Не удалось выполнить поиск');
    }
  };
  dom.searchToggleBtn.addEventListener('click', () => {
    const visible = dom.searchBar.style.display === 'flex';
    dom.searchBar.style.display = visible ? 'none' : 'flex';
    if (!visible) {
      syncSearchSenderOptions(dom.msgSearchSender, state.currentChatInfo?.members);
      dom.msgSearchInput.focus();
    }
  });
  dom.msgSearchBtn.addEventListener('click', runSearch);
  dom.msgSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); void runSearch(); }
  });
  [dom.msgSearchType, dom.msgSearchSender, dom.msgSearchDateFrom, dom.msgSearchDateTo].forEach((el) => {
    if (el) el.addEventListener('change', () => { if (dom.searchBar.style.display === 'flex') void runSearch(); });
  });
  dom.msgSearchClearBtn.addEventListener('click', () => {
    resetSearchFilterInputs(dom);
    dom.searchBar.style.display = 'none';
    if (state.currentChatId) actions.loadMessages(state.currentChatId);
  });
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function getFocusableElements(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter((el) => {
    if (!el || el.disabled || el.hidden) return false;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
    if (el.style && el.style.display === 'none') return false;
    if (typeof el.closest === 'function' && el.closest('.hidden')) return false;
    return true;
  });
}

export function trapFocusInContainer(container, event, doc = typeof document !== 'undefined' ? document : null) {
  if (!event || event.key !== 'Tab' || !container) return false;
  const focusable = getFocusableElements(container);
  if (focusable.length === 0) {
    event.preventDefault();
    return true;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = doc ? doc.activeElement : null;
  const inside = Boolean(active && typeof container.contains === 'function' && container.contains(active));

  if (event.shiftKey) {
    if (!inside || active === first) {
      event.preventDefault();
      if (typeof last.focus === 'function') last.focus();
      return true;
    }
  } else if (!inside || active === last) {
    event.preventDefault();
    if (typeof first.focus === 'function') first.focus();
    return true;
  }
  return false;
}

export function handleEmojiGridKeydown(container, event, onEscape) {
  if (!container || !event) return false;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    if (typeof onEscape === 'function') onEscape();
    return true;
  }
  const items = Array.from(container.querySelectorAll('.emoji-picker-btn'));
  if (!items.length) return false;
  const currentIdx = items.indexOf(document.activeElement);
  const cols =
    typeof window !== 'undefined' && window.innerWidth <= 720 ? 6 : 8;
  let nextIdx = -1;
  if (event.key === 'ArrowRight') nextIdx = (currentIdx + 1) % items.length;
  else if (event.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + items.length) % items.length;
  else if (event.key === 'ArrowDown') nextIdx = Math.min(items.length - 1, Math.max(0, currentIdx) + cols);
  else if (event.key === 'ArrowUp') nextIdx = Math.max(0, (currentIdx < 0 ? 0 : currentIdx) - cols);
  else if (event.key === 'Home') nextIdx = 0;
  else if (event.key === 'End') nextIdx = items.length - 1;
  if (nextIdx >= 0) {
    event.preventDefault();
    items[nextIdx].focus();
    return true;
  }
  return false;
}

export function createModalController(modalBackdrop, modalTitle, modalBody) {
  const cleanupFns = [];
  let lastFocusedEl = null;

  function onModalKeydown(event) {
    if (modalBackdrop.style.display === 'flex') {
      trapFocusInContainer(modalBackdrop, event);
    }
  }

  function runCleanups() {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      try {
        fn();
      } catch {}
    }
  }

  function openModal(title, renderFn) {
    const wasOpen = modalBackdrop.style.display === 'flex';
    if (!wasOpen && typeof document !== 'undefined') {
      lastFocusedEl = document.activeElement;
    }
    runCleanups();
    modalTitle.textContent = title;
    modalBody.innerHTML = '';
    const onCleanup = (fn) => {
      if (typeof fn === 'function') cleanupFns.push(fn);
    };
    renderFn(modalBody, onCleanup);
    modalBackdrop.style.display = 'flex';
    if (!wasOpen) {
      document.addEventListener('keydown', onModalKeydown);
    }
    const bodyFocusable = getFocusableElements(modalBody);
    const fallbackFocusable = getFocusableElements(modalBackdrop);
    const focusTarget = bodyFocusable[0] || fallbackFocusable[0];
    if (focusTarget && typeof focusTarget.focus === 'function') {
      focusTarget.focus();
    }
  }

  function closeModal() {
    runCleanups();
    modalBackdrop.style.display = 'none';
    modalBody.innerHTML = '';
    document.removeEventListener('keydown', onModalKeydown);
    const toRestore = lastFocusedEl;
    lastFocusedEl = null;
    if (toRestore && toRestore.isConnected && typeof toRestore.focus === 'function') {
      toRestore.focus();
    }
  }

  return { openModal, closeModal };
}

export function uploadFileWithProgress(url, formData, token, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
    if (token) {
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    }

    if (xhr.upload && typeof onProgress === 'function') {
      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          onProgress(Math.min(100, Math.round((evt.loaded / evt.total) * 100)));
        }
      };
    }

    xhr.onload = () => {
      let data;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        if (typeof onProgress === 'function') onProgress(100);
        resolve(data);
        return;
      }
      const msg = (data && (data.detail || data.error || data.message)) || `Ошибка загрузки (${xhr.status})`;
      const err = new Error(msg);
      err.status = xhr.status;
      err.data = data;
      reject(err);
    };

    xhr.onerror = () => reject(new Error('Сетевая ошибка при загрузке файла'));
    xhr.onabort = () => reject(new Error('Загрузка файла отменена'));
    xhr.send(formData);
  });
}

export function openMediaPreviewModal({ file, blob, blobUrl, previewKind, openModal, onDownload }) {
  openModal(file.filename, (body, onCleanup) => {
    onCleanup(() => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {}
    });

    const wrap = document.createElement('div');
    wrap.className = 'stack';

    if (previewKind === 'image') {
      const img = document.createElement('img');
      img.src = blobUrl;
      img.alt = file.filename;
      img.referrerPolicy = 'no-referrer';
      img.className = 'preview-media-img';
      wrap.appendChild(img);
    } else if (previewKind === 'audio') {
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.src = blobUrl;
      audio.className = 'preview-media-audio';
      wrap.appendChild(audio);
    } else if (previewKind === 'video') {
      const video = document.createElement('video');
      video.controls = true;
      video.src = blobUrl;
      video.className = 'preview-media-video';
      wrap.appendChild(video);
    } else if (previewKind === 'pdf') {
      const frame = document.createElement('iframe');
      frame.src = blobUrl;
      frame.title = file.filename;
      frame.className = 'preview-pdf-frame';
      wrap.appendChild(frame);
    } else if (previewKind === 'text') {
      const pre = document.createElement('pre');
      pre.className = 'md-pre preview-text-box';
      pre.textContent = 'Загрузка текста…';
      blob
        .text()
        .then((txt) => {
          pre.textContent = txt.slice(0, 64 * 1024);
        })
        .catch(() => {
          pre.textContent = 'Не удалось прочитать текстовый файл';
        });
      wrap.appendChild(pre);
    }

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'secondary';
    dlBtn.textContent = 'Скачать файл';
    dlBtn.addEventListener('click', onDownload);
    wrap.appendChild(dlBtn);

    body.appendChild(wrap);
  });
}

export function wireInlineConfirm(btn, idleText, confirmText, onConfirm, options = {}) {
  let confirming = false;
  let timer = null;
  const onReset = typeof options.onReset === 'function' ? options.onReset : null;
  const reset = () => {
    confirming = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (onReset) onReset(btn);
    else if (idleText !== null && idleText !== undefined) btn.textContent = idleText;
    delete btn.dataset.confirming;
  };
  if (idleText !== null && idleText !== undefined) btn.textContent = idleText;
  btn.addEventListener('click', async (e) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    if (btn.disabled) return;
    if (!confirming) {
      confirming = true;
      btn.dataset.confirming = '1';
      btn.textContent = confirmText;
      timer = setTimeout(reset, 4000);
      return;
    }
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    btn.disabled = true;
    try {
      const ok = await onConfirm();
      if (ok === false) {
        btn.disabled = false;
        reset();
      }
    } catch {
      btn.disabled = false;
      reset();
    }
  });
  return { reset };
}

