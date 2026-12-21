import { tryExecuteSlashCommand } from './bots.js';
import {
  EMOJI_LIST,
  applyMarkdownFormat,
  extractActiveMention,
  formatVoiceDuration,
  getFilePreviewKind,
  insertMention,
  writeChatDraft,
} from './format.js';
import { setButtonIcon } from './icons.js';
import {
  openAttachmentCaptionModal,
  openCreatePollModal,
  openScheduledMessagesModal,
} from './modals.js';
import { handleEmojiGridKeydown, uploadFileWithProgress } from './ui.js';
import {
  createVoiceRecorder,
  isVoiceRecordingSupported,
} from './voice.js';

export function createComposerController({
  state,
  dom,
  api,
  getToken,
  offline,
  realtime,
  canWriteInCurrentChat,
  actions,
  openModal,
  closeModal,
  showToast,
}) {
  function autoResizeComposer() {
    if (!dom.msgInput) return;
    dom.msgInput.style.height = 'auto';
    const nextHeight = Math.min(140, Math.max(44, dom.msgInput.scrollHeight));
    dom.msgInput.style.height = `${nextHeight}px`;
  }
  const persistDraft = (text) => { if (state.currentUser && state.currentChatId) (actions.scheduleDraftSync ? actions.scheduleDraftSync(state.currentChatId, text) : writeChatDraft(localStorage, state.currentUser.id, state.currentChatId, text)); };
  const clearSyncedDraft = () => { if (state.currentUser && state.currentChatId) (actions.clearDraftSync ? actions.clearDraftSync(state.currentChatId) : writeChatDraft(localStorage, state.currentUser.id, state.currentChatId, '')); };
  const applyMd = (kind) => { const r = applyMarkdownFormat(dom.msgInput.value, dom.msgInput.selectionStart, dom.msgInput.selectionEnd, kind); dom.msgInput.value = r.value; dom.msgInput.focus(); dom.msgInput.setSelectionRange(r.selectionStart, r.selectionEnd); autoResizeComposer(); persistDraft(dom.msgInput.value); };

  function closeEmojiPicker(restoreFocus = false) {
    if (dom.emojiPicker) dom.emojiPicker.classList.add('hidden');
    if (dom.emojiBtn) {
      dom.emojiBtn.classList.remove('active');
      if (restoreFocus && typeof dom.emojiBtn.focus === 'function') dom.emojiBtn.focus();
    }
  }

  function initEmojiPicker() {
    if (!dom.emojiPicker) return;
    dom.emojiPicker.innerHTML = '';
    for (const emoji of EMOJI_LIST) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'emoji-picker-btn';
      btn.textContent = emoji;
      btn.setAttribute('aria-label', `Вставить ${emoji}`);
      btn.addEventListener('click', () => {
        if (!canWriteInCurrentChat()) return;
        const val = dom.msgInput.value || '';
        const start = Number.isInteger(dom.msgInput.selectionStart) ? dom.msgInput.selectionStart : val.length;
        const end = Number.isInteger(dom.msgInput.selectionEnd) ? dom.msgInput.selectionEnd : start;
        dom.msgInput.value = val.slice(0, start) + emoji + val.slice(end);
        const nextPos = start + emoji.length;
        dom.msgInput.focus();
        dom.msgInput.setSelectionRange(nextPos, nextPos);
        autoResizeComposer();
        persistDraft(dom.msgInput.value);
        closeEmojiPicker();
      });
      dom.emojiPicker.appendChild(btn);
    }
  }

  function hideMentionPopup() {
    state.mentionState = null;
    state.mentionMatches = [];
    state.mentionSelectedIdx = 0;
    if (dom.mentionPopup) {
      dom.mentionPopup.classList.add('hidden');
      dom.mentionPopup.innerHTML = '';
    }
  }

  function applySelectedMention(idx) {
    const picked = state.mentionMatches[idx];
    if (!picked || !state.mentionState) return;
    const result = insertMention(dom.msgInput.value, state.mentionState, picked.username);
    dom.msgInput.value = result.value;
    dom.msgInput.focus();
    dom.msgInput.setSelectionRange(result.caret, result.caret);
    autoResizeComposer();
    persistDraft(dom.msgInput.value);
    hideMentionPopup();
  }

  function renderMentionPopup() {
    if (!dom.mentionPopup) return;
    dom.mentionPopup.innerHTML = '';
    if (!state.mentionMatches.length) {
      dom.mentionPopup.classList.add('hidden');
      return;
    }
    if (state.mentionSelectedIdx >= state.mentionMatches.length) state.mentionSelectedIdx = 0;
    state.mentionMatches.forEach((member, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `mention-item${idx === state.mentionSelectedIdx ? ' active' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', idx === state.mentionSelectedIdx ? 'true' : 'false');

      const left = document.createElement('span');
      left.textContent = `@${member.username}`;
      const right = document.createElement('span');
      right.className = 'mention-item-sub';
      right.textContent = member.display_name || (member.is_online ? 'в сети' : '');
      btn.append(left, right);

      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        applySelectedMention(idx);
      });
      dom.mentionPopup.appendChild(btn);
    });
    dom.mentionPopup.classList.remove('hidden');
  }

  function updateMentionPopup() {
    if (!dom.mentionPopup || !state.currentChatInfo || !Array.isArray(state.currentChatInfo.members)) {
      hideMentionPopup();
      return;
    }
    const active = extractActiveMention(dom.msgInput.value, dom.msgInput.selectionStart);
    if (!active) {
      hideMentionPopup();
      return;
    }
    const q = active.query.toLowerCase();
    const matches = state.currentChatInfo.members
      .filter((m) => {
        if (!m || !m.username) return false;
        if (state.currentUser && Number(m.user_id) === Number(state.currentUser.id)) return false;
        if (!q) return true;
        const u = String(m.username).toLowerCase();
        const d = String(m.display_name || '').toLowerCase();
        return u.includes(q) || d.includes(q);
      })
      .slice(0, 6);

    if (matches.length === 0) {
      hideMentionPopup();
      return;
    }
    state.mentionState = active;
    state.mentionMatches = matches;
    state.mentionSelectedIdx = 0;
    renderMentionPopup();
  }

  function updateComposerWriteAccess() {
    const writable = canWriteInCurrentChat();
    if (dom.channelReadOnlyBar) {
      dom.channelReadOnlyBar.classList.toggle('hidden', writable || !state.currentChatId);
    }
    if (dom.composerForm) dom.composerForm.classList.toggle('hidden', !writable);
    if (dom.formatToolbar) dom.formatToolbar.classList.toggle('hidden', !writable);
    if (!writable) {
      closeEmojiPicker();
      hideMentionPopup();
    }
  }

  async function sendPayload(payload) {
    const msg = await api(`/chats/${state.currentChatId}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    actions.appendMessage(msg);
    actions.loadChats();
  }

  async function uploadAndSendFile(file, opts = {}) {
    if (!file || !state.currentChatId) return;
    if (!canWriteInCurrentChat()) {
      showToast('В канале могут публиковать только администраторы');
      return;
    }
    const fd = new FormData();
    fd.append('upload', file);
    dom.uploadProgressWrap.style.display = 'flex';
    dom.uploadProgressBar.style.width = '0%';
    dom.uploadProgressLabel.textContent = `${file.name}: 0%`;
    try {
      const uploaded = await uploadFileWithProgress(
        `/files/upload?chat_id=${state.currentChatId}`,
        fd,
        getToken(),
        (pct) => {
          dom.uploadProgressBar.style.width = `${pct}%`;
          dom.uploadProgressLabel.textContent = `${file.name}: ${pct}%`;
        }
      );
      const isVoice = opts.msgType === 'voice';
      const msgType = isVoice
        ? 'voice'
        : uploaded.mime_type && uploaded.mime_type.startsWith('image/')
          ? 'media'
          : 'file';
      const caption = opts.caption ? String(opts.caption).trim() : '';
      await sendPayload({
        body: isVoice ? '🎤 Голосовое сообщение' : caption || `Файл: ${uploaded.filename}`,
        msg_type: msgType,
        file_id: uploaded.id,
        voice_duration_sec: isVoice ? opts.voiceDurationSec : undefined,
      });
    } catch (err) {
      showToast(err.message);
    } finally {
      setTimeout(() => {
        dom.uploadProgressWrap.style.display = 'none';
        dom.uploadProgressBar.style.width = '0%';
      }, 350);
    }
  }

  function promptAndUploadFile(file) {
    if (!file || !state.currentChatId) return;
    if (!canWriteInCurrentChat()) {
      showToast('В канале могут публиковать только администраторы');
      return;
    }
    const kind = getFilePreviewKind(file.type, file.name);
    const previewUrl = kind === 'image' ? URL.createObjectURL(file) : null;
    openAttachmentCaptionModal({
      file,
      previewUrl,
      initialCaption: '',
      openModal,
      closeModal,
      onSubmit: (caption) => {
        void uploadAndSendFile(file, { caption });
      },
    });
  }

  function sendTypingSignal(activity = 'typing') {
    const now = Date.now();
    if (!state.currentChatId) return;
    if (activity === state.lastTypingActivity && now - state.lastTypingSentAt < 1200) return;
    state.lastTypingSentAt = now;
    state.lastTypingActivity = activity;
    if (
      !realtime.sendWs({ event: 'typing', chat_id: state.currentChatId, activity }) &&
      state.realtimeTransport === 'sse'
    ) {
      void api(`/chats/${state.currentChatId}/typing`, {
        method: 'POST',
        body: JSON.stringify({ activity }),
      }).catch(() => {});
    }
  }

  function bindEvents() {
    initEmojiPicker();
    if (dom.emojiBtn && dom.emojiPicker) {
      dom.emojiBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!canWriteInCurrentChat()) return;
        const isHidden = dom.emojiPicker.classList.contains('hidden');
        dom.emojiPicker.classList.toggle('hidden', !isHidden);
        dom.emojiBtn.classList.toggle('active', isHidden);
        if (isHidden) dom.emojiPicker.querySelector('.emoji-picker-btn')?.focus();
      });
      dom.emojiPicker.addEventListener('keydown', (e) => {
        handleEmojiGridKeydown(dom.emojiPicker, e, () => closeEmojiPicker(true));
      });
      document.addEventListener('click', (e) => {
        if (
          !dom.emojiPicker.classList.contains('hidden') &&
          !dom.emojiPicker.contains(e.target) &&
          !dom.emojiBtn.contains(e.target)
        ) {
          closeEmojiPicker();
        }
      });
    }

    dom.cancelReplyBtn.addEventListener('click', () => {
      state.replyToMsg = null;
      dom.replyBanner.style.display = 'none';
    });

    document.querySelectorAll('#formatToolbar button[data-md]').forEach((btn) => {
      btn.addEventListener('click', () => applyMd(btn.getAttribute('data-md')));
    });

    dom.msgInput.addEventListener('input', () => {
      autoResizeComposer();
      updateMentionPopup();
      if (state.currentUser && state.currentChatId) {
        persistDraft(dom.msgInput.value);
        actions.renderChatList();
      }
      sendTypingSignal('typing');
    });

    dom.msgInput.addEventListener('click', () => updateMentionPopup());
    dom.msgInput.addEventListener('blur', () => {
      setTimeout(() => hideMentionPopup(), 120);
    });

    dom.msgInput.addEventListener('keydown', (e) => {
      if (state.mentionMatches.length > 0 && dom.mentionPopup && !dom.mentionPopup.classList.contains('hidden')) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          state.mentionSelectedIdx = (state.mentionSelectedIdx + 1) % state.mentionMatches.length;
          renderMentionPopup();
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          state.mentionSelectedIdx =
            (state.mentionSelectedIdx - 1 + state.mentionMatches.length) % state.mentionMatches.length;
          renderMentionPopup();
          return;
        }
        if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
          e.preventDefault();
          applySelectedMention(state.mentionSelectedIdx);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          hideMentionPopup();
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        const mdMap = { b: 'bold', i: 'italic', e: 'code' };
        const mdKind = mdMap[e.key.toLowerCase()];
        if (mdKind) { e.preventDefault(); applyMd(mdKind); return; }
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (typeof dom.composerForm.requestSubmit === 'function') {
          dom.composerForm.requestSubmit();
        } else {
          dom.composerForm.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        }
      }
    });

    dom.msgInput.addEventListener('paste', (e) => {
      if (!state.currentChatId || !e.clipboardData || !canWriteInCurrentChat()) return;
      const items = Array.from(e.clipboardData.items || []);
      const imgItem = items.find((item) => item.kind === 'file' && item.type.startsWith('image/'));
      if (!imgItem) return;
      const file = imgItem.getAsFile();
      if (file) {
        e.preventDefault();
        const namedFile =
          file.name && file.name !== 'image.png'
            ? file
            : new File([file], `screenshot_${Date.now()}.png`, { type: file.type || 'image/png' });
        promptAndUploadFile(namedFile);
      }
    });

    let dragDepth = 0;
    if (dom.mainEl) {
      dom.mainEl.addEventListener('dragenter', (e) => {
        if (
          !state.currentChatId ||
          !canWriteInCurrentChat() ||
          !e.dataTransfer ||
          !Array.from(e.dataTransfer.types || []).includes('Files')
        ) {
          return;
        }
        e.preventDefault();
        dragDepth += 1;
        dom.mainEl.classList.add('drag-active');
      });
      dom.mainEl.addEventListener('dragover', (e) => {
        if (
          !state.currentChatId ||
          !canWriteInCurrentChat() ||
          !e.dataTransfer ||
          !Array.from(e.dataTransfer.types || []).includes('Files')
        ) {
          return;
        }
        e.preventDefault();
      });
      dom.mainEl.addEventListener('dragleave', () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) dom.mainEl.classList.remove('drag-active');
      });
      dom.mainEl.addEventListener('drop', (e) => {
        dragDepth = 0;
        dom.mainEl.classList.remove('drag-active');
        if (
          !state.currentChatId ||
          !canWriteInCurrentChat() ||
          !e.dataTransfer ||
          !e.dataTransfer.files ||
          e.dataTransfer.files.length === 0
        ) {
          return;
        }
        e.preventDefault();
        promptAndUploadFile(e.dataTransfer.files[0]);
      });
    }

    dom.composerForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      hideMentionPopup();
      const body = dom.msgInput.value.trim();
      if (!body || !state.currentChatId) return;
      const payload = { body, reply_to: state.replyToMsg ? state.replyToMsg.id : undefined };
      dom.msgInput.value = '';
      autoResizeComposer();
      if (state.currentUser) {
        clearSyncedDraft();
        actions.renderChatList();
      }
      state.replyToMsg = null;
      dom.replyBanner.style.display = 'none';

      if (!navigator.onLine) {
        offline.enqueue(state.currentChatId, payload);
        showToast('Сохранено в очередь до появления сети');
        return;
      }

      if (body.startsWith('/') && navigator.onLine) {
        const handled = await tryExecuteSlashCommand({ text: body, chatId: state.currentChatId, api, onMessage: (m) => actions.appendMessage(m), showToast });
        if (handled) return;
      }

      try {
        await sendPayload(payload);
      } catch (err) {
        if (err && typeof err.status === 'number') {
          dom.msgInput.value = body;
          autoResizeComposer();
          if (state.currentUser) {
            persistDraft(body);
            actions.renderChatList();
          }
          showToast(err.message);
        } else if (state.currentUser) {
          offline.enqueue(state.currentChatId, payload);
          showToast('Сеть недоступна — сообщение сохранено в очередь');
        } else {
          showToast(err.message);
        }
      }
    });

    dom.attachBtn.addEventListener('click', () => {
      if (!state.currentChatId) return;
      dom.fileInput.click();
    });

    if (dom.pollBtn) {
      dom.pollBtn.addEventListener('click', () => {
        if (!state.currentChatId) return;
        openCreatePollModal({
          currentChatId: state.currentChatId,
          api,
          openModal,
          closeModal,
          showToast,
          onCreated: (createdMsg) => {
            if (createdMsg) actions.appendMessage(createdMsg);
            actions.loadChats();
          },
        });
      });
    }
    if (dom.scheduleBtn) {
      dom.scheduleBtn.addEventListener('click', () => {
        if (!state.currentChatId || !canWriteInCurrentChat()) return;
        void openScheduledMessagesModal({
          currentChatId: state.currentChatId,
          getDraftText: () => dom.msgInput.value,
          clearDraftText: () => { dom.msgInput.value = ''; autoResizeComposer(); clearSyncedDraft(); },
          api, openModal, closeModal, showToast,
          onSentNow: (msg) => { actions.appendMessage(msg); actions.loadChats(); },
        });
      });
    }

    const voiceRecorder = createVoiceRecorder({
      onTick: (sec) => {
        if (dom.voiceRecordTimer) dom.voiceRecordTimer.textContent = formatVoiceDuration(sec);
        sendTypingSignal('recording_voice');
      },
      onFinish: (file, durationSec) => {
        if (dom.voiceRecordBar) dom.voiceRecordBar.classList.add('hidden');
        if (dom.voiceBtn) {
          dom.voiceBtn.classList.remove('recording');
          setButtonIcon(dom.voiceBtn, 'mic', '', 18);
        }
        void uploadAndSendFile(file, { msgType: 'voice', voiceDurationSec: durationSec });
      },
      onCancel: () => {
        if (dom.voiceRecordBar) dom.voiceRecordBar.classList.add('hidden');
        if (dom.voiceBtn) {
          dom.voiceBtn.classList.remove('recording');
          setButtonIcon(dom.voiceBtn, 'mic', '', 18);
        }
      },
      onError: (err) => {
        if (dom.voiceRecordBar) dom.voiceRecordBar.classList.add('hidden');
        if (dom.voiceBtn) {
          dom.voiceBtn.classList.remove('recording');
          setButtonIcon(dom.voiceBtn, 'mic', '', 18);
        }
        showToast(err?.message || 'Ошибка записи голосового сообщения');
      },
    });

    if (dom.voiceBtn) {
      dom.voiceBtn.addEventListener('click', async () => {
        if (!state.currentChatId || !canWriteInCurrentChat()) return;
        if (voiceRecorder.isRecording()) {
          voiceRecorder.stop();
          return;
        }
        if (!isVoiceRecordingSupported()) {
          showToast('Браузер не поддерживает запись голосовых сообщений');
          return;
        }
        try {
          await voiceRecorder.start();
          if (dom.voiceRecordBar) dom.voiceRecordBar.classList.remove('hidden');
          dom.voiceBtn.classList.add('recording');
          setButtonIcon(dom.voiceBtn, 'stop', '', 18);
          sendTypingSignal('recording_voice');
        } catch (err) {
          showToast(err?.message || 'Не удалось начать запись голосового сообщения');
        }
      });
    }

    if (dom.voiceCancelBtn) dom.voiceCancelBtn.addEventListener('click', () => voiceRecorder.cancel());
    if (dom.voiceSendBtn) dom.voiceSendBtn.addEventListener('click', () => voiceRecorder.stop());

    dom.fileInput.addEventListener('change', () => {
      const file = dom.fileInput.files && dom.fileInput.files[0];
      dom.fileInput.value = '';
      if (file) promptAndUploadFile(file);
    });
  }

  return {
    autoResizeComposer,
    closeEmojiPicker,
    hideMentionPopup,
    updateComposerWriteAccess,
    bindEvents,
  };
}
