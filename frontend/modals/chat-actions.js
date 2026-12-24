import { formatBytes } from '../format.js';
import { createAvatarElement } from './avatars.js';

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
        btn.style.gap = '0.5rem';
        const left = document.createElement('span');
        left.className = 'row';
        left.style.minWidth = '0';
        left.style.flex = '1';
        left.append(createAvatarElement(c.title || `#${c.id}`, c.id, true, avPath, fetchAvatarUrl));
        const label = document.createElement('span');
        label.textContent = c.title || `Чат #${c.id}`;
        label.style.minWidth = '0';
        label.style.overflow = 'hidden';
        label.style.textOverflow = 'ellipsis';
        label.style.whiteSpace = 'nowrap';
        left.appendChild(label);
        btn.appendChild(left);
        if (isSavedTarget(item)) {
          const hint = document.createElement('span');
          hint.className = 'muted-text';
          hint.style.flexShrink = '0';
          hint.textContent = 'Заметки';
          btn.appendChild(hint);
        } else if (c.kind === 'channel') {
          const hint = document.createElement('span');
          hint.className = 'muted-text';
          hint.style.flexShrink = '0';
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
    qLabel.htmlFor = 'pollQuestionInput';
    qLabel.textContent = 'Вопрос';
    const qInput = document.createElement('input');
    qInput.id = 'pollQuestionInput';
    qInput.placeholder = 'Например: Во сколько созвонимся сегодня?';
    qInput.maxLength = 240;

    const optsLabel = document.createElement('label');
    optsLabel.textContent = 'Варианты ответа (от 2 до 10)';
    const optsWrap = document.createElement('div');
    optsWrap.className = 'stack';

    const optionInputs = [];
    const syncRemoveButtons = () => {
      const rows = optsWrap.querySelectorAll('.poll-modal-opt-row');
      rows.forEach((row, idx) => {
        const rm = row.querySelector('.poll-modal-opt-rm');
        if (rm) rm.disabled = optionInputs.length <= 2;
        const inp = row.querySelector('input');
        if (inp) inp.setAttribute('aria-label', `Вариант ответа ${idx + 1}`);
      });
    };

    const addOptionRow = (placeholderText) => {
      if (optionInputs.length >= 10) return;
      const row = document.createElement('div');
      row.className = 'row poll-modal-opt-row';
      const inp = document.createElement('input');
      const num = optionInputs.length + 1;
      inp.placeholder = placeholderText || `Вариант ${num}`;
      inp.setAttribute('aria-label', `Вариант ответа ${num}`);
      inp.maxLength = 120;
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const idx = optionInputs.indexOf(inp);
          if (idx >= 0 && idx < optionInputs.length - 1) {
            optionInputs[idx + 1]?.focus();
          } else {
            createBtn.click();
          }
        }
      });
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

    qInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        optionInputs[0]?.focus();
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
    capLbl.htmlFor = 'attachmentCaptionInput';
    capLbl.textContent = 'Подпись к файлу (необязательно)';
    const capInp = document.createElement('textarea');
    capInp.id = 'attachmentCaptionInput';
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
