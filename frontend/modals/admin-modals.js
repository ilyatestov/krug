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
