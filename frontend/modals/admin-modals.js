import { wireInlineConfirm } from '../ui.js';
import { openBotsCatalogModal, openWebhookDeliveriesModal } from './bot-modals.js';
import { openOrganizationsModal } from './org-modals.js';
import { openAiToolsModal } from './ai-modals.js';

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
    const [stats, usersData, metricsData, auditData, hooksData, logsData, sessionsData, rbacData] = await Promise.all([
      api('/admin/stats'),
      api('/admin/users'),
      api('/metrics'),
      api('/admin/audit?limit=15'),
      api('/webhooks'),
      api('/admin/logs?limit=15'),
      api('/admin/sessions?limit=30').catch(() => ({ sessions: [] })),
      api('/admin/rbac').catch(() => ({ roles: [] })),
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
        b.addEventListener('click', async () => {
          if (b.disabled) return;
          b.disabled = true;
          try {
            await handler();
          } finally {
            b.disabled = false;
          }
        });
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
        }),
        mkTool('Каталог ботов', () => {
          const reopenBots = () =>
            openBotsCatalogModal({
              api,
              currentChatId: null,
              isAdmin: true,
              openModal,
              closeModal,
              showToast,
              onReopen: reopenBots,
            });
          reopenBots();
        }),
        mkTool('Журнал вебхуков', () => {
          openWebhookDeliveriesModal({ api, formatTime, openModal, showToast });
        }),
        mkTool('Организации', () => {
          openOrganizationsModal({ api, formatTime, openModal, closeModal, showToast });
        }),
        mkTool('AI-функции', () => {
          void openAiToolsModal({ api, openModal, showToast });
        })
      );

      const usersTitle = document.createElement('b');
      usersTitle.textContent = 'Пользователи';
      stack.append(statCard, cacheCard, toolsRow, usersTitle);

      const usersList = usersData.items || [];
      if (usersList.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'muted-text';
        empty.textContent = 'Пользователи не найдены';
        stack.appendChild(empty);
      }
      for (const u of usersList) {
        const row = document.createElement('div');
        row.className = 'card-item admin-user-row';
        const lbl = document.createElement('span');
        lbl.className = 'admin-user-label';
        lbl.textContent = `${u.username}${u.is_active ? '' : ' [заблок.]'}`;
        row.appendChild(lbl);

        const controls = document.createElement('div');
        controls.className = 'admin-user-controls';
        const isSelf = Boolean(currentUser && u.id === currentUser.id);

        const roleSelect = document.createElement('select');
        roleSelect.className = 'admin-role-select';
        roleSelect.setAttribute('aria-label', `Роль пользователя ${u.username}`);
        roleSelect.disabled = isSelf;
        for (const [val, label] of [
          ['member', 'Участник'],
          ['moderator', 'Модератор'],
          ['admin', 'Админ'],
        ]) {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = label;
          if (u.role === val) opt.selected = true;
          roleSelect.appendChild(opt);
        }
        roleSelect.addEventListener('change', async () => {
          const nextRole = roleSelect.value;
          try {
            await api(`/admin/users/${u.id}/role`, {
              method: 'PUT',
              body: JSON.stringify({ role: nextRole }),
            });
            showToast(`Роль ${u.username}: ${nextRole}`);
            closeModal();
            reopenAdmin();
          } catch (err) {
            showToast(err?.message || 'Не удалось изменить роль');
            roleSelect.value = u.role;
          }
        });
        controls.appendChild(roleSelect);

        if (!isSelf) {
          const dropSess = document.createElement('button');
          dropSess.type = 'button';
          dropSess.className = 'secondary sm';
          wireInlineConfirm(dropSess, 'Сбросить сессии', 'Точно сбросить?', async () => {
            try {
              const res = await api(`/admin/users/${u.id}/sessions`, { method: 'DELETE' });
              showToast(`Завершено сессий: ${res.revoked || 0}`);
              closeModal();
              reopenAdmin();
              return true;
            } catch (err) {
              showToast(err?.message || 'Не удалось завершить сессии');
              return false;
            }
          });
          const blk = document.createElement('button');
          blk.type = 'button';
          blk.className = 'danger sm';
          const blkIdle = u.is_active ? 'Блок' : 'Разблок';
          const blkConfirm = u.is_active ? 'Точно блок?' : 'Точно разблок?';
          wireInlineConfirm(blk, blkIdle, blkConfirm, async () => {
            try {
              await api(`/admin/users/${u.id}/block?block=${u.is_active ? 1 : 0}`, { method: 'POST' });
              closeModal();
              reopenAdmin();
              return true;
            } catch (err) {
              showToast(err?.message || 'Не удалось изменить статус пользователя');
              return false;
            }
          });
          controls.append(dropSess, blk);
        }
        row.appendChild(controls);
        stack.appendChild(row);
      }

      const activeSessions = Array.isArray(sessionsData?.sessions) ? sessionsData.sessions : [];
      const sessTitle = document.createElement('b');
      sessTitle.id = 'adminSessionsTitle';
      sessTitle.textContent = `Активные сессии (${activeSessions.length})`;
      stack.appendChild(sessTitle);
      if (activeSessions.length === 0) {
        const emptySess = document.createElement('div');
        emptySess.className = 'muted-text';
        emptySess.textContent = 'Активных сессий нет';
        stack.appendChild(emptySess);
      }
      for (const s of activeSessions.slice(0, 12)) {
        const row = document.createElement('div');
        row.className = 'card-item admin-session-row tabular-nums';
        const info = document.createElement('span');
        info.className = 'admin-session-info';
        const shortUa = String(s.user_agent || 'browser').slice(0, 36);
        const curTag = s.is_current ? ' · текущая' : '';
        info.textContent = `${s.username} (${s.role}) · ${s.ip_address || '—'} · ${shortUa}${curTag}`;
        row.appendChild(info);
        if (!s.is_current) {
          const revokeBtn = document.createElement('button');
          revokeBtn.type = 'button';
          revokeBtn.className = 'danger sm';
          wireInlineConfirm(revokeBtn, 'Завершить', 'Точно завершить?', async () => {
            try {
              await api(`/admin/sessions/${s.id}`, { method: 'DELETE' });
              showToast(`Сессия #${s.id} завершена`);
              closeModal();
              reopenAdmin();
              return true;
            } catch (err) {
              showToast(err?.message || 'Не удалось завершить сессию');
              return false;
            }
          });
          row.appendChild(revokeBtn);
        }
        stack.appendChild(row);
      }

      const rbacRoles = Array.isArray(rbacData?.roles) ? rbacData.roles : [];
      if (rbacRoles.length > 0) {
        const rbacTitle = document.createElement('b');
        rbacTitle.textContent = 'Матрица ролей (RBAC)';
        stack.appendChild(rbacTitle);
        const rbacCard = document.createElement('div');
        rbacCard.className = 'card-item admin-rbac-matrix';
        for (const r of rbacRoles) {
          const line = document.createElement('div');
          line.className = 'admin-rbac-line';
          line.textContent = `${r.label} (${r.role}): ${r.permissions.length} прав`;
          rbacCard.appendChild(line);
        }
        stack.appendChild(rbacCard);
      }

      const hooksList = hooksData.webhooks || [];
      const hookTitle = document.createElement('b');
      hookTitle.textContent = `Вебхуки (${hooksList.length})`;
      stack.appendChild(hookTitle);
      if (hooksList.length === 0) {
        const emptyHooks = document.createElement('div');
        emptyHooks.className = 'muted-text';
        emptyHooks.textContent = 'Вебхуки не настроены';
        stack.appendChild(emptyHooks);
      }
      for (const h of hooksList) {
        const row = document.createElement('div');
        row.className = 'card-item row';
        row.style.justifyContent = 'space-between';
        row.style.flexWrap = 'wrap';
        row.style.gap = '6px';
        const txt = document.createElement('span');
        txt.style.wordBreak = 'break-word';
        txt.textContent = `[${h.channel || 'generic'}] ${h.event} → ${h.url}`;
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'danger sm';
        del.setAttribute('aria-label', `Удалить вебхук ${h.event}`);
        wireInlineConfirm(del, '✕', 'Точно удалить?', async () => {
          try {
            await api(`/webhooks/${h.id}`, { method: 'DELETE' });
            closeModal();
            reopenAdmin();
            return true;
          } catch (err) {
            showToast(err?.message || 'Не удалось удалить вебхук');
            return false;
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
      hookCh.setAttribute('aria-label', 'Канал вебхука');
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
      hookEv.setAttribute('aria-label', 'Событие вебхука');
      for (const ev of ['new_message', 'security_alert', 'chat_created', 'member_added', 'file_uploaded', 'system_error']) {
        const o = document.createElement('option');
        o.value = ev;
        o.textContent = ev;
        hookEv.appendChild(o);
      }
      const hookUrl = document.createElement('input');
      hookUrl.placeholder = 'https://example.com/webhook';
      hookUrl.setAttribute('aria-label', 'URL вебхука');
      const hookAddBtn = document.createElement('button');
      hookAddBtn.type = 'button';
      hookAddBtn.className = 'sm';
      hookAddBtn.textContent = '+ Вебхук';
      const submitHook = async () => {
        if (hookAddBtn.disabled) return;
        const url = hookUrl.value.trim();
        if (!url) {
          showToast('Введите URL вебхука');
          hookUrl.focus();
          return;
        }
        hookAddBtn.disabled = true;
        try {
          await api('/webhooks', {
            method: 'POST',
            body: JSON.stringify({ url, event: hookEv.value, channel: hookCh.value }),
          });
          closeModal();
          reopenAdmin();
        } catch (err) {
          showToast(err?.message || 'Не удалось создать вебхук');
          hookAddBtn.disabled = false;
        }
      };
      hookAddBtn.addEventListener('click', submitHook);
      hookUrl.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          void submitHook();
        }
      });
      hookForm.append(hookCh, hookEv, hookUrl, hookAddBtn);
      stack.appendChild(hookForm);

      const audTitle = document.createElement('b');
      audTitle.textContent = 'Последние события аудита';
      stack.appendChild(audTitle);
      const audEntries = (auditData.entries || []).slice(0, 6);
      if (audEntries.length === 0) {
        const emptyAud = document.createElement('div');
        emptyAud.className = 'muted-text';
        emptyAud.textContent = 'Событий аудита пока нет';
        stack.appendChild(emptyAud);
      }
      for (const a of audEntries) {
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
