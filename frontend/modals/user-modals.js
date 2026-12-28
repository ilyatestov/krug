import {
  formatLastSeen,
  getCompactModePreference,
  getSidebarCollapsedPreference,
  getTextScalePreference,
  setCompactModePreference,
  setSidebarCollapsedPreference,
  setTextScalePreference,
} from '../format.js';
import { wireInlineConfirm } from '../ui.js';
import { applyAvatarElement, createAvatarElement } from './avatars.js';

export async function openUserProfileModal({
  userId, currentUser, api, fetchAvatarUrl, openModal, closeModal, showToast, onOpenDirectChat,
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
        bioVal.className = 'profile-bio-value';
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

function mkEmptyCard(text) {
  const el = document.createElement('div');
  el.className = 'card-item muted-text';
  el.textContent = text;
  return el;
}

export async function openNotificationsModal({ loadNotifications, api, openModal, closeModal, showToast }) {
  const items = await loadNotifications();
  openModal('Уведомления', (body) => {
    if (items.length === 0) {
      body.appendChild(mkEmptyCard('Нет уведомлений'));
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
      markBtn.disabled = true;
      try {
        await api('/users/me/notifications/read', { method: 'POST' });
        await loadNotifications();
        closeModal();
      } catch (err) {
        markBtn.disabled = false;
        showToast(err?.message || 'Не удалось обновить уведомления');
      }
    });
    body.append(list, markBtn);
  });
}

function mkTextInput(placeholder, value = '') {
  const el = document.createElement('input');
  el.placeholder = placeholder;
  el.setAttribute('aria-label', placeholder);
  if (value) el.value = value;
  return el;
}

export async function openProfileModal({
  currentUser, setCurrentUser, api, fetchAvatarUrl, openModal, closeModal, showToast, enableWebPush,
  initSession, hasAndroidSettings, onAndroidSettings, onCompactChange, onTextScaleChange, onSidebarCollapsedChange, onProfileUpdated,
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
      delAvBtn.classList.toggle('hidden', !me.avatar_path);

      const delAvConfirm = wireInlineConfirm(delAvBtn, 'Удалить', 'Точно удалить?', async () => {
        try {
          await api('/users/me/avatar', { method: 'DELETE' });
          me.avatar_path = null;
          if (currentUser) setCurrentUser({ ...currentUser, avatar_path: null });
          applyAvatarElement(avEl, null, me.display_name || me.username, me.id, fetchAvatarUrl);
          delAvBtn.classList.add('hidden');
          delAvBtn.disabled = false;
          delAvConfirm.reset();
          showToast('Аватарка профиля удалена');
          if (typeof onProfileUpdated === 'function') onProfileUpdated();
        } catch (err) {
          showToast(err?.message || 'Не удалось удалить аватарку');
          return false;
        }
      });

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
          if (currentUser) setCurrentUser({ ...currentUser, avatar_path: res.avatar_path });
          applyAvatarElement(avEl, res.avatar_path, me.display_name || me.username, me.id, fetchAvatarUrl);
          delAvConfirm.reset();
          delAvBtn.disabled = false;
          delAvBtn.classList.remove('hidden');
          showToast('Аватарка профиля обновлена');
          if (typeof onProfileUpdated === 'function') onProfileUpdated();
        } catch (err) {
          showToast(err?.message || 'Не удалось обновить аватарку');
        } finally {
          uploadAvBtn.disabled = false;
        }
      });

      avBtns.append(uploadAvBtn, delAvBtn, avFileInp);
      avRight.append(info, avBtns);
      headerRow.append(avEl, avRight);

      const nameInp = mkTextInput('Отображаемое имя', me.display_name || '');
      const bioInp = mkTextInput('О себе', me.bio || '');
      const emailInp = mkTextInput('Email', me.email || '');

      const makeCheckboxRow = (checked, text) => {
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.style.width = 'auto';
        chk.checked = checked;
        const lbl = document.createElement('label');
        lbl.className = 'row';
        lbl.style.margin = '0.2rem 0';
        lbl.append(chk, document.createTextNode(text));
        return { chk, lbl };
      };

      const { chk: notifyChk, lbl: notifyLbl } = makeCheckboxRow(
        Boolean(me.notify_enabled),
        'Уведомления о сообщениях'
      );
      const { chk: onlineChk, lbl: onlineLbl } = makeCheckboxRow(
        Boolean(me.privacy_online_visible),
        'Показывать статус в сети и время последнего визита'
      );
      const { chk: showEmailChk, lbl: showEmailLbl } = makeCheckboxRow(
        Boolean(me.privacy_show_email),
        'Показывать Email другим участникам в профиле'
      );
      const { chk: compactChk, lbl: compactLbl } = makeCheckboxRow(
        getCompactModePreference(localStorage),
        'Компактный режим ленты сообщений'
      );
      compactChk.addEventListener('change', () => {
        const active = setCompactModePreference(localStorage, compactChk.checked);
        document.body.classList.toggle('compact-feed', active);
        if (typeof onCompactChange === 'function') onCompactChange(active);
      });

      const scaleLbl = document.createElement('label');
      scaleLbl.className = 'stack';
      scaleLbl.style.margin = '0.2rem 0';
      const scaleTitle = document.createElement('span');
      scaleTitle.className = 'muted-text';
      scaleTitle.textContent = 'Размер текста и интерфейса';
      const scaleSelect = document.createElement('select');
      scaleSelect.id = 'profileTextScaleSelect';
      [
        { value: 'sm', label: 'Компактный (90%)' },
        { value: 'md', label: 'Обычный (100%)' },
        { value: 'lg', label: 'Крупный (112%)' },
      ].forEach((optData) => {
        const opt = document.createElement('option');
        opt.value = optData.value;
        opt.textContent = optData.label;
        scaleSelect.appendChild(opt);
      });
      scaleSelect.value = getTextScalePreference(localStorage);
      scaleSelect.addEventListener('change', () => {
        const nextScale = setTextScalePreference(localStorage, scaleSelect.value);
        document.documentElement.setAttribute('data-text-scale', nextScale);
        if (typeof onTextScaleChange === 'function') onTextScaleChange(nextScale);
      });
      scaleLbl.append(scaleTitle, scaleSelect);

      const { chk: sidebarCollapsedChk, lbl: sidebarCollapsedLbl } = makeCheckboxRow(
        getSidebarCollapsedPreference(localStorage),
        'Сворачивать панель чатов на компьютере'
      );
      sidebarCollapsedChk.addEventListener('change', () => {
        const collapsed = setSidebarCollapsedPreference(localStorage, sidebarCollapsedChk.checked);
        document.body.classList.toggle('sidebar-collapsed', collapsed);
        if (typeof onSidebarCollapsedChange === 'function') onSidebarCollapsedChange(collapsed);
      });

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.textContent = 'Сохранить профиль и настройки';
      saveBtn.addEventListener('click', async () => {
        saveBtn.disabled = true;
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
          saveBtn.disabled = false;
          showToast(err?.message || 'Не удалось сохранить профиль');
        }
      });

      const tfaBtn = document.createElement('button');
      tfaBtn.type = 'button';
      tfaBtn.className = 'secondary';
      tfaBtn.textContent = me.two_factor_enabled ? 'Отключить 2FA' : 'Настроить 2FA';
      tfaBtn.addEventListener('click', async () => {
        tfaBtn.disabled = true;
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
              inp.setAttribute('aria-label', 'Код 2FA или пароль');
              const disBtn = document.createElement('button');
              disBtn.type = 'button';
              disBtn.className = 'danger';
              disBtn.textContent = 'Подтвердить отключение';
              const submitDisable = async () => {
                const val = inp.value.trim();
                if (!val) { inp.focus(); return; }
                disBtn.disabled = true;
                try {
                  const payload = /^\d{6}$/.test(val) ? { code: val } : { password: val };
                  await api('/auth/2fa/disable', { method: 'POST', body: JSON.stringify(payload) });
                  showToast('2FA отключена');
                  closeModal();
                } catch (err) {
                  disBtn.disabled = false;
                  showToast(err?.message || 'Не удалось отключить 2FA');
                }
              };
              disBtn.addEventListener('click', submitDisable);
              inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void submitDisable(); } });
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
              codeInp.setAttribute('aria-label', 'Код подтверждения 2FA');
              const enBtn = document.createElement('button');
              enBtn.type = 'button';
              enBtn.textContent = 'Подтвердить 2FA';
              const submitEnable = async () => {
                const code = codeInp.value.trim();
                if (!code) { codeInp.focus(); return; }
                enBtn.disabled = true;
                try {
                  await api('/auth/2fa/enable', { method: 'POST', body: JSON.stringify({ code }) });
                  showToast('2FA включена');
                  closeModal();
                } catch (err) {
                  enBtn.disabled = false;
                  showToast(err?.message || 'Неверный код 2FA');
                }
              };
              enBtn.addEventListener('click', submitEnable);
              codeInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void submitEnable(); } });
              s2.append(sec, codeInp, enBtn);
              b2.appendChild(s2);
            });
          }
        } catch (err) {
          showToast(err?.message || 'Не удалось настроить 2FA');
        } finally {
          tfaBtn.disabled = false;
        }
      });

      const pushRow = document.createElement('div');
      pushRow.className = 'row';
      Object.assign(pushRow.style, { flexWrap: 'wrap', gap: '6px' });
      const pushEnBtn = document.createElement('button');
      pushEnBtn.type = 'button';
      pushEnBtn.className = 'secondary sm';
      pushEnBtn.textContent = 'Включить Web Push';
      pushEnBtn.addEventListener('click', () => {
        pushEnBtn.disabled = true;
        enableWebPush()
          .catch((err) => showToast(err?.message || 'Ошибка Web Push'))
          .finally(() => { pushEnBtn.disabled = false; });
      });
      const pushTestBtn = document.createElement('button');
      pushTestBtn.type = 'button';
      pushTestBtn.className = 'secondary sm';
      pushTestBtn.textContent = 'Тест Push';
      pushTestBtn.addEventListener('click', async () => {
        pushTestBtn.disabled = true;
        try {
          const res = await api('/users/me/push-test', { method: 'POST' });
          showToast(`Подписок: ${res.subscriptions}, отправлено: ${res.delivered}`);
        } catch (err) {
          showToast(err?.message || 'Не удалось отправить тест Push');
        } finally { pushTestBtn.disabled = false; }
      });
      pushRow.append(pushEnBtn, pushTestBtn);

      stack.append(headerRow, nameInp, bioInp, emailInp, notifyLbl, onlineLbl, showEmailLbl, compactLbl, scaleLbl, sidebarCollapsedLbl, saveBtn, tfaBtn, pushRow);

      if (me.can_claim_admin && me.role !== 'admin') {
        const claimBtn = document.createElement('button');
        claimBtn.type = 'button';
        claimBtn.className = 'secondary';
        claimBtn.textContent = 'Стать администратором (первый запуск)';
        claimBtn.addEventListener('click', async () => {
          claimBtn.disabled = true;
          try {
            await api('/auth/claim-admin', { method: 'POST', body: JSON.stringify({}) });
            showToast('Вы получили права администратора');
            closeModal();
            initSession();
          } catch (err) {
            claimBtn.disabled = false;
            showToast(err?.message || 'Не удалось получить права администратора');
          }
        });
        stack.appendChild(claimBtn);
      }

      const sessions = sessData.sessions || [];
      let sessCount = sessions.length;
      const sessTitle = document.createElement('b');
      sessTitle.style.marginTop = '0.4rem';
      sessTitle.textContent = `Активные сессии (${sessCount})`;
      const sessWrap = document.createElement('div');
      sessWrap.className = 'stack';
      const renderSessEmpty = () => {
        if (sessWrap.children.length === 0) sessWrap.appendChild(mkEmptyCard('Нет активных сессий'));
      };
      if (sessions.length === 0) renderSessEmpty();
      for (const s of sessions.slice(0, 5)) {
        const card = document.createElement('div');
        card.className = 'card-item row tabular-nums';
        Object.assign(card.style, { justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' });
        const span = document.createElement('span');
        span.textContent = `#${s.id} · ${s.ip_address || 'local'}`;
        const rev = document.createElement('button');
        rev.type = 'button';
        rev.className = 'danger sm';
        wireInlineConfirm(rev, 'Завершить', 'Точно завершить?', async () => {
          try {
            await api(`/auth/sessions/${s.id}`, { method: 'DELETE' });
            card.remove();
            sessCount = Math.max(0, sessCount - 1);
            sessTitle.textContent = `Активные сессии (${sessCount})`;
            if (sessWrap.children.length === 0) renderSessEmpty();
            showToast('Сессия завершена');
          } catch (err) {
            showToast(err?.message || 'Не удалось завершить сессию');
            return false;
          }
        });
        card.append(span, rev);
        sessWrap.appendChild(card);
      }
      stack.append(sessTitle, sessWrap);

      if (hasAndroidSettings) {
        const srvBtn = document.createElement('button');
        srvBtn.type = 'button';
        srvBtn.className = 'secondary';
        srvBtn.textContent = 'Адрес сервера (Android)';
        srvBtn.addEventListener('click', onAndroidSettings);
        stack.appendChild(srvBtn);

        const androidBridge = typeof window !== 'undefined' ? window.KrugAndroid : null;
        if (
          androidBridge &&
          typeof androidBridge.isBiometricAvailable === 'function' &&
          typeof androidBridge.isBiometricLockEnabled === 'function' &&
          typeof androidBridge.setBiometricLockEnabled === 'function' &&
          androidBridge.isBiometricAvailable()
        ) {
          const bioBtn = document.createElement('button');
          bioBtn.type = 'button';
          bioBtn.className = 'secondary';
          const syncBioLabel = () => {
            const on = Boolean(androidBridge.isBiometricLockEnabled());
            bioBtn.textContent = on
              ? 'Биометрическая блокировка: вкл'
              : 'Биометрическая блокировка: выкл';
          };
          syncBioLabel();
          bioBtn.addEventListener('click', () => {
            const next = !androidBridge.isBiometricLockEnabled();
            androidBridge.setBiometricLockEnabled(next);
            syncBioLabel();
            showToast(next ? 'Биометрическая блокировка включена' : 'Биометрическая блокировка выключена');
          });
          stack.appendChild(bioBtn);
        }
      }

      body.appendChild(stack);
    });
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить профиль');
  }
}
