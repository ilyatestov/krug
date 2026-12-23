import { formatLastSeen } from '../format.js';
import { openE2eeModal } from './e2ee-modals.js';
import { openAiToolsModal } from './ai-modals.js';
import { applyAvatarElement, createAvatarElement } from './avatars.js';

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

    if (canEditChat) {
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

    const e2eeBtn = document.createElement('button');
    e2eeBtn.type = 'button';
    e2eeBtn.className = 'secondary sm';
    e2eeBtn.textContent = 'Сквозное шифрование (E2EE)';
    e2eeBtn.addEventListener('click', () => {
      closeModal();
      void openE2eeModal({ currentChatId, currentUser, api, openModal, closeModal, showToast });
    });
    const aiBtn = document.createElement('button');
    aiBtn.type = 'button';
    aiBtn.className = 'secondary sm';
    aiBtn.textContent = 'AI-функции (opt-in)';
    aiBtn.addEventListener('click', () => {
      closeModal();
      void openAiToolsModal({
        api,
        currentChatId,
        currentChatTitle: currentChatInfo.title || '',
        openModal,
        showToast,
      });
    });
    stack.append(e2eeBtn, aiBtn, archBtn);
    body.appendChild(stack);
  });
}
