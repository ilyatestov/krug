import {
  QUICK_REACTIONS,
  formatBytes,
  getFilePreviewKind,
  isSafeHttpUrl,
  renderSafeMarkdownHtml,
} from './format.js';
import { setButtonIcon } from './icons.js';
import { wireInlineConfirm } from './ui.js';
import {
  createAvatarElement,
  formatThreadReplyCount,
  openForwardMessageModal,
  openReadersModal,
  openThreadModal,
} from './modals.js';
import { createPollCardRenderer } from './polls.js';
import { buildVoicePlayerElement } from './voice.js';

export function createMessageItemBuilder({
  state,
  dom,
  api,
  formatTime,
  canWriteInCurrentChat,
  canPinInCurrentChat,
  media,
  actions,
  openModal,
  closeModal,
  showToast,
}) {
  async function toggleReaction(messageId, emoji) {
    try {
      await api(`/chats/${state.currentChatId}/messages/${messageId}/reactions`, {
        method: 'POST',
        body: JSON.stringify({ emoji }),
      });
      actions.loadMessages(state.currentChatId);
    } catch (err) {
      showToast(err?.message || 'Не удалось обновить реакцию');
    }
  }

  const buildPollCardElement = createPollCardRenderer({
    api,
    getCurrentChatId: () => state.currentChatId,
    getCurrentUser: () => state.currentUser,
    getCurrentChatInfo: () => state.currentChatInfo,
    showToast,
  });

  function buildLinkPreviewCard(preview) {
    if (!preview || !isSafeHttpUrl(preview.url)) return null;
    const card = document.createElement('a');
    card.className = 'link-preview-card';
    card.href = preview.url;
    card.target = '_blank';
    card.rel = 'noopener noreferrer';

    const textWrap = document.createElement('div');
    textWrap.className = 'link-preview-text';

    if (preview.site_name) {
      const siteEl = document.createElement('div');
      siteEl.className = 'link-preview-site';
      siteEl.textContent = preview.site_name;
      textWrap.appendChild(siteEl);
    }
    if (preview.title) {
      const titleEl = document.createElement('div');
      titleEl.className = 'link-preview-title';
      titleEl.textContent = preview.title;
      textWrap.appendChild(titleEl);
    }
    if (preview.description) {
      const descEl = document.createElement('div');
      descEl.className = 'link-preview-desc';
      descEl.textContent = preview.description;
      textWrap.appendChild(descEl);
    }

    card.appendChild(textWrap);
    if (preview.image && isSafeHttpUrl(preview.image)) {
      const img = document.createElement('img');
      img.className = 'link-preview-thumb';
      img.src = preview.image;
      img.alt = preview.title || preview.site_name || '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => img.remove());
      card.appendChild(img);
    }
    return card;
  }

  function buildMessageElement(m, groupRole = 'single') {
    const isMe = state.currentUser && m.sender_id === state.currentUser.id;
    const role = ['single', 'start', 'mid', 'end'].includes(groupRole) ? groupRole : 'single';
    const showAvatar = role === 'single' || role === 'end';
    const showSenderName = role === 'single' || role === 'start';

    const row = document.createElement('div');
    const isSelected = state.selectionMode && state.selectedMsgIds.has(m.id);
    row.className = `msg-row${isMe ? ' me' : ''} group-${role}${state.selectionMode ? ' selecting' : ''}${isSelected ? ' selected' : ''}`;
    row.dataset.groupRole = role;

    if (state.selectionMode) {
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.className = 'msg-select-chk';
      chk.checked = isSelected;
      chk.setAttribute('aria-label', 'Выбрать сообщение');
      chk.addEventListener('change', () => {
        if (chk.checked) state.selectedMsgIds.add(m.id);
        else state.selectedMsgIds.delete(m.id);
        row.classList.toggle('selected', chk.checked);
        actions.syncSelectionUi();
      });
      row.appendChild(chk);
    }

    if (!isMe) {
      if (showAvatar) {
        const senderLabel = m.sender_username || `#${m.sender_id}`;
        const avBtn = document.createElement('button');
        avBtn.type = 'button';
        avBtn.className = 'msg-avatar-btn';
        avBtn.setAttribute('aria-label', `Профиль: ${senderLabel}`);
        avBtn.title = `Открыть профиль (${senderLabel})`;
        avBtn.appendChild(
          createAvatarElement(senderLabel, m.sender_id, true, m.sender_avatar_path || null, media.fetchAvatarUrl)
        );
        avBtn.addEventListener('click', () => actions.showUserProfile(m.sender_id));
        row.appendChild(avBtn);
      } else {
        const spacer = document.createElement('span');
        spacer.className = 'msg-avatar-spacer';
        spacer.setAttribute('aria-hidden', 'true');
        row.appendChild(spacer);
      }
    }

    const div = document.createElement('div');
    div.className = `msg${isMe ? ' me' : ''} group-${role}`;
    div.setAttribute('data-msg-id', String(m.id));

    if (!isMe && showSenderName) {
      const senderLabel = m.sender_username || `Пользователь #${m.sender_id}`;
      const senderBtn = document.createElement('button');
      senderBtn.type = 'button';
      senderBtn.className = 'msg-sender-btn';
      senderBtn.textContent = senderLabel;
      senderBtn.title = `Открыть профиль (${senderLabel})`;
      senderBtn.addEventListener('click', () => actions.showUserProfile(m.sender_id));
      div.appendChild(senderBtn);
    }

    if (m.reply_preview) {
      const rq = document.createElement('div');
      rq.className = 'reply-quote';
      rq.textContent = `↪ ${m.reply_preview.body}`;
      div.appendChild(rq);
    }

    const hidePollFallbackBody = Boolean(m.poll && typeof m.body === 'string' && m.body.startsWith('📊 Опрос:'));
    const isVoiceMsg = Boolean(m.msg_type === 'voice' && m.file);
    const hideVoiceFallbackBody =
      isVoiceMsg && (!m.body || m.body === '🎤 Голосовое сообщение' || m.body.startsWith('Файл: voice_'));

    if (!hidePollFallbackBody && !hideVoiceFallbackBody) {
      const bodyEl = document.createElement('div');
      bodyEl.className = 'msg-body';
      bodyEl.innerHTML = renderSafeMarkdownHtml(m.body);
      div.appendChild(bodyEl);
    }

    if (m.link_preview) {
      const previewCard = buildLinkPreviewCard(m.link_preview);
      if (previewCard) div.appendChild(previewCard);
    }

    if (m.poll) {
      div.appendChild(buildPollCardElement(m));
    }

    if (isVoiceMsg) {
      div.appendChild(
        buildVoicePlayerElement({
          file: m.file,
          durationSec: m.voice_duration_sec,
          fetchFileBlob: media.fetchFileBlob,
          thumbUrlCache: state.thumbUrlCache,
          showToast,
        })
      );
    } else if (m.file) {
      const kind = getFilePreviewKind(m.file.mime_type, m.file.filename);
      const previewSupported = kind !== 'binary';
      if (kind === 'image') {
        const thumbWrap = document.createElement('div');
        thumbWrap.className = 'msg-thumb-wrap';
        const img = document.createElement('img');
        img.className = 'msg-thumb';
        img.alt = m.file.filename;
        img.referrerPolicy = 'no-referrer';
        img.addEventListener('click', () => actions.openLightboxForMessage(m.id));
        media.loadInlineImageThumbnail(m.file, img);
        thumbWrap.appendChild(img);
        div.appendChild(thumbWrap);
      }

      const fileBtn = document.createElement('button');
      fileBtn.type = 'button';
      fileBtn.className = 'secondary sm msg-file-btn';
      fileBtn.textContent = `${m.file.filename} (${formatBytes(m.file.size)})`;
      fileBtn.addEventListener('click', () => media.downloadOrPreviewFile(m.file, previewSupported));
      div.appendChild(fileBtn);
    }

    if (m.reactions && Object.keys(m.reactions).length > 0) {
      const reactRow = document.createElement('div');
      reactRow.className = 'msg-reactions';
      for (const [emoji, count] of Object.entries(m.reactions)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'reaction-chip tabular-nums';
        chip.textContent = `${emoji} ${count}`;
        chip.addEventListener('click', () => toggleReaction(m.id, emoji));
        reactRow.appendChild(chip);
      }
      div.appendChild(reactRow);
    }

    const openMsgThread = (targetMsg) =>
      openThreadModal({
        chatId: state.currentChatId,
        messageId: targetMsg.thread_root_id || targetMsg.id,
        state,
        api,
        formatTime,
        canWrite: canWriteInCurrentChat(),
        fetchAvatarUrl: media.fetchAvatarUrl,
        openModal,
        showToast,
        onOpenUserProfile: actions.showUserProfile,
        onThreadUpdated: (rootId, count, lastAt) => {
          const lm = state.loadedMessages.find((item) => item.id === rootId);
          if (lm) {
            lm.thread_reply_count = count;
            if (lastAt !== null) lm.thread_last_reply_at = lastAt;
          }
          const existingRow = document.querySelector(`[data-msg-id="${rootId}"]`)?.closest('.msg-row');
          if (existingRow && existingRow.parentNode && lm) {
            const preservedRole = existingRow.dataset.groupRole || 'single';
            existingRow.replaceWith(buildMessageElement(lm, preservedRole));
          }
        },
      });

    if (Number(m.thread_reply_count || 0) > 0) {
      const threadBtn = document.createElement('button');
      threadBtn.type = 'button';
      threadBtn.className = 'msg-thread-btn tabular-nums';
      threadBtn.dataset.threadRootId = String(m.id);
      const lastLabel = m.thread_last_reply_at ? ` · ${formatTime(m.thread_last_reply_at)}` : '';
      setButtonIcon(threadBtn, 'messageSquare', `${formatThreadReplyCount(m.thread_reply_count)}${lastLabel}`, 13);
      threadBtn.setAttribute('aria-label', `Открыть тред: ${formatThreadReplyCount(m.thread_reply_count)}`);
      threadBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void openMsgThread(m);
      });
      div.appendChild(threadBtn);
    }

    const meta = document.createElement('div');
    meta.className = 'meta tabular-nums';
    const edited = m.edited_at ? ' (изм.)' : '';
    const leftMeta = document.createElement('span');
    if (isMe && m.read_at && state.currentChatInfo && !state.currentChatInfo.is_saved) {
      leftMeta.textContent = `${formatTime(m.created_at)}${edited}`;
      const rBtn = document.createElement('button');
      rBtn.type = 'button';
      rBtn.className = 'msg-readers-btn';
      rBtn.textContent = '✓✓';
      rBtn.title = 'Кто прочитал';
      rBtn.setAttribute('aria-label', 'Посмотреть список прочитавших');
      rBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void openReadersModal({
          chatId: state.currentChatId,
          messageId: m.id,
          api,
          fetchAvatarUrl: media.fetchAvatarUrl,
          formatTime,
          openModal,
          closeModal,
          showToast,
          onOpenUserProfile: actions.showUserProfile,
        });
      });
      leftMeta.appendChild(rBtn);
    } else {
      const status = isMe ? (m.read_at ? ' ✓✓' : ' ✓') : '';
      leftMeta.textContent = `${formatTime(m.created_at)}${edited}${status}`;
    }
    meta.appendChild(leftMeta);
    div.appendChild(meta);

    const msgActions = document.createElement('div');
    msgActions.className = 'msg-actions';

    const mkIconAction = (iconName, ariaLabel, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'secondary sm';
      setButtonIcon(b, iconName, '', 13);
      b.setAttribute('aria-label', ariaLabel);
      b.title = ariaLabel;
      b.addEventListener('click', fn);
      return b;
    };

    if (canWriteInCurrentChat()) {
      msgActions.appendChild(
        mkIconAction('reply', 'Ответить', () => {
          state.replyToMsg = m;
          dom.replyText.textContent = `Ответ на: ${m.body.slice(0, 60)}`;
          dom.replyBanner.style.display = 'flex';
          dom.msgInput.focus();
        })
      );
    }

    msgActions.appendChild(
      mkIconAction('messageSquare', 'Обсудить в треде', () => {
        void openMsgThread(m);
      })
    );

    const thumbBtn = document.createElement('button');
    thumbBtn.type = 'button';
    thumbBtn.className = 'secondary sm';
    thumbBtn.textContent = '👍';
    thumbBtn.setAttribute('aria-label', 'Поставить 👍');
    thumbBtn.title = 'Поставить 👍';
    thumbBtn.addEventListener('click', () => toggleReaction(m.id, '👍'));
    msgActions.appendChild(thumbBtn);

    const pickerBtn = mkIconAction('smile', 'Выбрать реакцию', () => {
      const existing = msgActions.querySelector('.reaction-popover');
      if (existing) {
        existing.remove();
        return;
      }
      const pop = document.createElement('div');
      pop.className = 'reaction-popover';
      for (const emoji of QUICK_REACTIONS) {
        const eb = document.createElement('button');
        eb.type = 'button';
        eb.textContent = emoji;
        eb.setAttribute('aria-label', `Реакция ${emoji}`);
        eb.title = emoji;
        eb.addEventListener('click', () => {
          pop.remove();
          toggleReaction(m.id, emoji);
        });
        pop.appendChild(eb);
      }
      msgActions.appendChild(pop);
    });
    msgActions.appendChild(pickerBtn);

    msgActions.appendChild(
      mkIconAction('forward', 'Переслать сообщение', () =>
        openForwardMessageModal({
          message: m,
          chats: state.chats,
          currentChatId: state.currentChatId,
          api,
          fetchAvatarUrl: media.fetchAvatarUrl,
          openModal,
          closeModal,
          showToast,
          onForwarded: (targetId) => {
            if (targetId === state.currentChatId) actions.loadMessages(state.currentChatId);
            else actions.loadChats();
          },
        })
      )
    );

    msgActions.appendChild(
      mkIconAction('checkSquare', 'Выбрать сообщение', () => {
        state.selectedMsgIds.add(m.id);
        actions.setSelectionMode(true);
      })
    );

    if (canPinInCurrentChat()) {
      const currentPinnedIds = Array.isArray(state.currentChatInfo?.pinned_message_ids)
        ? state.currentChatInfo.pinned_message_ids
        : state.currentChatInfo?.pinned_message_id
          ? [state.currentChatInfo.pinned_message_id]
          : [];
      const isPinned = currentPinnedIds.includes(m.id);
      const pinBtn = mkIconAction('pin', isPinned ? 'Открепить сообщение' : 'Закрепить сообщение', async () => {
        pinBtn.disabled = true;
        try {
          const res = await api(`/chats/${state.currentChatId}/pin`, {
            method: 'POST',
            body: JSON.stringify({ message_id: m.id, action: isPinned ? 'unpin' : 'pin' }),
          });
          actions.applyPinnedState(res);
          showToast(isPinned ? 'Сообщение откреплено' : 'Сообщение закреплено');
        } catch (err) {
          showToast(err?.message || 'Не удалось изменить закрепление');
        } finally {
          pinBtn.disabled = false;
        }
      });
      msgActions.appendChild(pinBtn);
    }

    msgActions.appendChild(
      mkIconAction('copy', 'Копировать текст', async () => {
        try {
          await navigator.clipboard.writeText(m.body);
          showToast('Текст скопирован');
        } catch {
          showToast('Не удалось скопировать текст');
        }
      })
    );

    if (isMe && canWriteInCurrentChat()) {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'secondary sm';
      editBtn.textContent = '✎';
      editBtn.setAttribute('aria-label', 'Редактировать');
      editBtn.title = 'Редактировать';
      editBtn.addEventListener('click', () => {
        openModal('Редактировать сообщение', (body) => {
          const inp = document.createElement('textarea');
          inp.rows = 4;
          inp.value = m.body;
          inp.setAttribute('aria-label', 'Текст сообщения');
          const save = document.createElement('button');
          save.type = 'button';
          save.className = 'msg-edit-save-btn';
          save.textContent = 'Сохранить';
          const submitEdit = async () => {
            if (!inp.value.trim()) {
              showToast('Введите текст сообщения');
              inp.focus();
              return;
            }
            save.disabled = true;
            try {
              await api(`/chats/${state.currentChatId}/messages/${m.id}`, {
                method: 'PUT',
                body: JSON.stringify({ body: inp.value }),
              });
              closeModal();
              actions.loadMessages(state.currentChatId);
            } catch (err) {
              save.disabled = false;
              showToast(err?.message || 'Не удалось сохранить изменения');
            }
          };
          save.addEventListener('click', submitEdit);
          inp.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              void submitEdit();
            }
          });
          body.append(inp, save);
          inp.focus();
        });
      });
      msgActions.appendChild(editBtn);
    }

    if (m.edited_at) {
      msgActions.appendChild(
        mkIconAction('history', 'История изменений', async () => {
          try {
            const res = await api(`/chats/${state.currentChatId}/messages/${m.id}/history`);
            openModal('История изменений', (body) => {
              if (!res.history || res.history.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'card-item muted-text';
                empty.textContent = 'Нет истории';
                body.appendChild(empty);
                return;
              }
              const stack = document.createElement('div');
              stack.className = 'stack';
              for (const h of res.history) {
                const card = document.createElement('div');
                card.className = 'card-item tabular-nums';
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
      (state.currentChatInfo && ['owner', 'admin'].includes(state.currentChatInfo.my_role)) ||
      (state.currentUser && state.currentUser.role === 'admin');
    if (canDelete) {
      const delMsgBtn = mkIconAction('trash', 'Удалить сообщение', () => {});
      wireInlineConfirm(
        delMsgBtn,
        null,
        'Удалить?',
        async () => {
          try {
            await api(`/chats/${state.currentChatId}/messages/${m.id}`, { method: 'DELETE' });
            actions.loadMessages(state.currentChatId);
          } catch (err) {
            showToast(err?.message || 'Не удалось удалить сообщение');
            return false;
          }
        },
        { onReset: (b) => setButtonIcon(b, 'trash', '', 13) }
      );
      msgActions.appendChild(delMsgBtn);
    }

    div.appendChild(msgActions);
    row.appendChild(div);
    return row;
  }

  return {
    buildPollCardElement,
    buildMessageElement,
  };
}
