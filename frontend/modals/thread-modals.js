import { renderSafeMarkdownHtml } from '../format.js';
import { setButtonIcon } from '../icons.js';
import { wireInlineConfirm } from '../ui.js';
import { createAvatarElement } from './avatars.js';

export function formatThreadReplyCount(count) {
  const n = Math.max(0, Number(count) || 0);
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod100 >= 11 && mod100 <= 14) return `${n} ответов`;
  if (mod10 === 1) return `${n} ответ`;
  if (mod10 >= 2 && mod10 <= 4) return `${n} ответа`;
  return `${n} ответов`;
}

export async function openThreadModal({
  chatId,
  messageId,
  state,
  api,
  formatTime,
  canWrite,
  fetchAvatarUrl,
  openModal,
  showToast,
  onOpenUserProfile,
  onThreadUpdated,
}) {
  if (!chatId || !messageId) return;

  let data;
  try {
    data = await api(`/chats/${chatId}/messages/${messageId}/thread`);
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить тред');
    return;
  }

  const root = data?.root;
  if (!root) {
    showToast('Исходное сообщение не найдено');
    return;
  }
  const rootId = Number(data.root_message_id || root.id);
  const initialReplies = Array.isArray(data.replies) ? data.replies : [];

  openModal('Тред обсуждения', (body) => {
    const view = document.createElement('div');
    view.className = 'thread-view';
    view.dataset.threadRootId = String(rootId);

    const buildCard = (msg, isRoot) => {
      const card = document.createElement('div');
      card.className = isRoot ? 'thread-root-card' : 'thread-reply-card';
      if (!isRoot) card.dataset.threadReplyId = String(msg.id);

      const header = document.createElement('div');
      header.className = 'thread-card-header';
      header.style.flexWrap = 'wrap';

      const senderLabel = msg.sender_username || `Пользователь #${msg.sender_id}`;
      const avBtn = document.createElement('button');
      avBtn.type = 'button';
      avBtn.className = 'msg-avatar-btn';
      avBtn.setAttribute('aria-label', `Профиль: ${senderLabel}`);
      avBtn.appendChild(
        createAvatarElement(senderLabel, msg.sender_id, true, msg.sender_avatar_path || null, fetchAvatarUrl)
      );
      if (typeof onOpenUserProfile === 'function') {
        avBtn.addEventListener('click', () => onOpenUserProfile(msg.sender_id));
      }

      const meta = document.createElement('div');
      meta.className = 'thread-card-meta';
      const author = document.createElement('span');
      author.className = 'thread-card-author';
      author.textContent = senderLabel;
      const time = document.createElement('span');
      time.className = 'muted-text tabular-nums thread-card-time';
      time.textContent = formatTime(msg.created_at);
      meta.append(author, time);
      header.append(avBtn, meta);

      const canDeleteReply =
        !isRoot &&
        (Boolean(state.currentUser && msg.sender_id === state.currentUser.id) ||
          Boolean(state.currentChatInfo && ['owner', 'admin'].includes(state.currentChatInfo.my_role)) ||
          Boolean(state.currentUser && state.currentUser.role === 'admin'));
      if (canDeleteReply) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'secondary sm thread-reply-del';
        delBtn.setAttribute('aria-label', 'Удалить ответ');
        delBtn.title = 'Удалить ответ';
        setButtonIcon(delBtn, 'trash', '', 13);
        wireInlineConfirm(
          delBtn,
          null,
          'Удалить?',
          async () => {
            try {
              await api(`/chats/${chatId}/messages/${msg.id}`, { method: 'DELETE' });
              card.remove();
              const remaining = listWrap.querySelectorAll('.thread-reply-card').length;
              updateCount(remaining);
              if (remaining === 0) showEmptyState();
              if (typeof onThreadUpdated === 'function') onThreadUpdated(rootId, remaining, null);
            } catch (err) {
              showToast(err?.message || 'Не удалось удалить ответ');
              return false;
            }
          },
          { onReset: (b) => setButtonIcon(b, 'trash', '', 13) }
        );
        header.appendChild(delBtn);
      }

      const textEl = document.createElement('div');
      textEl.className = 'msg-body thread-card-body';
      textEl.innerHTML = renderSafeMarkdownHtml(msg.body || '');

      card.append(header, textEl);
      return card;
    };

    const countEl = document.createElement('div');
    countEl.id = 'threadReplyCount';
    countEl.className = 'thread-section-title tabular-nums';

    const listWrap = document.createElement('div');
    listWrap.id = 'threadRepliesList';
    listWrap.className = 'thread-replies-list';

    const showEmptyState = () => {
      if (listWrap.querySelector('.thread-empty-hint')) return;
      const empty = document.createElement('div');
      empty.className = 'muted-text thread-empty-hint';
      empty.textContent = 'Ответов пока нет. Начните обсуждение ниже.';
      listWrap.appendChild(empty);
    };

    const updateCount = (count) => {
      const n = Math.max(0, Number(count) || 0);
      countEl.textContent = n > 0 ? formatThreadReplyCount(n) : 'Обсуждение';
    };

    const appendReply = (reply, force = false) => {
      if (!reply || !reply.id || (!force && !view.isConnected)) return;
      if (listWrap.querySelector(`[data-thread-reply-id="${reply.id}"]`)) return;
      const empty = listWrap.querySelector('.thread-empty-hint');
      if (empty) empty.remove();
      listWrap.appendChild(buildCard(reply, false));
      listWrap.scrollTop = listWrap.scrollHeight;
    };

    updateCount(initialReplies.length);
    if (initialReplies.length === 0) showEmptyState();
    else initialReplies.forEach((r) => appendReply(r, true));

    view.append(buildCard(root, true), countEl, listWrap);

    if (canWrite) {
      const form = document.createElement('form');
      form.id = 'threadComposer';
      form.className = 'thread-composer';

      const input = document.createElement('textarea');
      input.id = 'threadReplyInput';
      input.rows = 2;
      input.placeholder = 'Ответить в тред…';
      input.setAttribute('aria-label', 'Ответ в тред');

      const submitBtn = document.createElement('button');
      submitBtn.id = 'threadReplySubmitBtn';
      submitBtn.type = 'submit';
      submitBtn.setAttribute('aria-label', 'Отправить ответ в тред');
      setButtonIcon(submitBtn, 'send', 'Отправить', 14);

      const sendReply = async () => {
        const text = input.value.trim();
        if (!text) return;
        submitBtn.disabled = true;
        try {
          const res = await api(`/chats/${chatId}/messages/${rootId}/thread`, {
            method: 'POST',
            body: JSON.stringify({ body: text }),
          });
          input.value = '';
          if (res?.reply) appendReply(res.reply);
          const nextCount = Number(res?.reply_count ?? listWrap.querySelectorAll('.thread-reply-card').length);
          updateCount(nextCount);
          if (typeof onThreadUpdated === 'function') {
            onThreadUpdated(rootId, nextCount, res?.reply?.created_at || null);
          }
          input.focus();
        } catch (err) {
          showToast(err?.message || 'Не удалось отправить ответ');
        } finally {
          submitBtn.disabled = false;
        }
      };

      form.addEventListener('submit', (e) => {
        e.preventDefault();
        void sendReply();
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          void sendReply();
        }
      });

      form.append(input, submitBtn);
      view.appendChild(form);
      setTimeout(() => {
        if (view.isConnected) input.focus();
      }, 30);
    }

    body.appendChild(view);

    state.activeThread = {
      chatId,
      rootId,
      isOpen: () => view.isConnected,
      appendReply,
      updateCount,
    };
  });
}
