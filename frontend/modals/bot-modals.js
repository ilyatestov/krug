export async function openWebhookDeliveriesModal({ api, formatTime, openModal, showToast }) {
  let statusFilter = 'all';
  openModal('Журнал доставок вебхуков', (body) => {
    const stack = document.createElement('div');
    stack.className = 'stack';
    const filterRow = document.createElement('div');
    filterRow.className = 'row';
    const listWrap = document.createElement('div');
    listWrap.className = 'stack';

    const renderList = async () => {
      listWrap.innerHTML = '';
      try {
        const data = await api(`/webhooks/deliveries?status=${encodeURIComponent(statusFilter)}&limit=50`);
        const items = data.deliveries || [];
        if (items.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'card-item';
          empty.textContent = 'Записей доставки пока нет.';
          listWrap.appendChild(empty);
          return;
        }
        for (const d of items) {
          const row = document.createElement('div');
          row.className = 'card-item row';
          row.style.justifyContent = 'space-between';
          row.style.gap = '8px';
          const info = document.createElement('div');
          info.style.flex = '1';
          const title = document.createElement('div');
          const badge = d.ok ? 'OK' : `Ошибка${d.status_code ? ` ${d.status_code}` : ''}`;
          title.textContent = `[${badge}] ${d.event} · #${d.webhook_id}${d.retried_from ? ` (повтор #${d.retried_from})` : ''}`;
          const meta = document.createElement('div');
          meta.style.fontSize = '0.78rem';
          meta.style.opacity = '0.75';
          meta.textContent = `${formatTime(d.created_at)}${d.webhook_url ? ` · ${d.webhook_url}` : ''}${d.error ? ` · ${d.error}` : ''}`;
          info.append(title, meta);
          row.appendChild(info);

          if (!d.ok && d.can_retry) {
            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'secondary sm';
            retryBtn.textContent = 'Повторить';
            retryBtn.addEventListener('click', async () => {
              retryBtn.disabled = true;
              try {
                const res = await api(`/webhooks/${d.webhook_id}/deliveries/${d.id}/retry`, { method: 'POST' });
                showToast(res.delivery?.ok ? 'Доставка повторена успешно' : `Повтор не удался: ${res.delivery?.error || 'ошибка'}`);
                await renderList();
              } catch (err) {
                showToast(err?.message || 'Не удалось повторить доставку');
                retryBtn.disabled = false;
              }
            });
            row.appendChild(retryBtn);
          }
          listWrap.appendChild(row);
        }
      } catch (err) {
        showToast(err?.message || 'Не удалось загрузить журнал доставок');
      }
    };

    for (const [val, label] of [['all', 'Все'], ['failed', 'Ошибки'], ['ok', 'Успешные']]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = val === statusFilter ? 'sm' : 'secondary sm';
      btn.textContent = label;
      btn.addEventListener('click', () => {
        statusFilter = val;
        for (const el of filterRow.querySelectorAll('button')) {
          el.className = el === btn ? 'sm' : 'secondary sm';
        }
        renderList();
      });
      filterRow.appendChild(btn);
    }

    stack.append(filterRow, listWrap);
    body.appendChild(stack);
    renderList();
  });
}

export async function openBotsCatalogModal({
  api,
  currentChatId,
  isAdmin,
  openModal,
  closeModal,
  showToast,
  onReopen,
}) {
  try {
    const query = currentChatId ? `?chat_id=${encodeURIComponent(currentChatId)}` : '';
    const data = await api(`/bots${query}`);
    const bots = data.bots || [];
    openModal('Каталог ботов и slash-команды', (body) => {
      const stack = document.createElement('div');
      stack.className = 'stack';

      for (const b of bots) {
        const card = document.createElement('div');
        card.className = 'card-item stack';
        const head = document.createElement('div');
        head.className = 'row';
        head.style.justifyContent = 'space-between';
        const name = document.createElement('b');
        name.textContent = `${b.name} (@${b.slug})${b.is_active ? '' : ' [выкл]'}`;
        head.appendChild(name);

        const actions = document.createElement('div');
        actions.className = 'row';
        if (currentChatId && b.kind !== 'builtin' && b.is_active) {
          const instBtn = document.createElement('button');
          instBtn.type = 'button';
          instBtn.className = b.installed ? 'secondary sm' : 'sm';
          instBtn.textContent = b.installed ? 'Удалить из чата' : 'В чат';
          instBtn.addEventListener('click', async () => {
            try {
              if (b.installed) {
                await api(`/bots/${b.id}/install/${currentChatId}`, { method: 'DELETE' });
                showToast(`Бот ${b.name} удалён из чата`);
              } else {
                await api(`/bots/${b.id}/install`, { method: 'POST', body: JSON.stringify({ chat_id: currentChatId }) });
                showToast(`Бот ${b.name} добавлен в чат`);
              }
              closeModal();
              if (onReopen) onReopen();
            } catch (err) {
              showToast(err?.message || 'Не удалось обновить установку бота');
            }
          });
          actions.appendChild(instBtn);
        }
        if (isAdmin) {
          const togBtn = document.createElement('button');
          togBtn.type = 'button';
          togBtn.className = 'secondary sm';
          togBtn.textContent = b.is_active ? 'Выкл' : 'Вкл';
          togBtn.addEventListener('click', async () => {
            try {
              await api(`/bots/${b.id}/toggle`, { method: 'PUT', body: JSON.stringify({ is_active: !b.is_active }) });
              closeModal();
              if (onReopen) onReopen();
            } catch (err) {
              showToast(err?.message || 'Не удалось переключить бота');
            }
          });
          actions.appendChild(togBtn);
        }
        head.appendChild(actions);

        const desc = document.createElement('div');
        desc.style.fontSize = '0.84rem';
        desc.textContent = b.description || 'Интеграционный бот';

        const meta = document.createElement('div');
        meta.style.fontSize = '0.78rem';
        meta.style.opacity = '0.78';
        const cmdText = (b.commands || []).map((c) => c.usage).join(', ') || 'нет команд';
        meta.textContent = `Права: ${(b.permissions || []).join(', ')} · Лимит: ${b.rate_limit_per_min}/мин · Команды: ${cmdText}`;

        card.append(head, desc, meta);
        stack.appendChild(card);
      }

      if (isAdmin) {
        const title = document.createElement('b');
        title.textContent = 'Добавить нового бота';
        const slugInput = document.createElement('input');
        slugInput.placeholder = 'slug (например, deploy_bot)';
        const nameInput = document.createElement('input');
        nameInput.placeholder = 'Название бота';
        const urlInput = document.createElement('input');
        urlInput.placeholder = 'https://example.com/bot (необязательно)';
        const cmdInput = document.createElement('input');
        cmdInput.placeholder = 'Команды через запятую (например: status,deploy)';
        const createBtn = document.createElement('button');
        createBtn.type = 'button';
        createBtn.className = 'sm';
        createBtn.textContent = '+ Создать бота';
        createBtn.addEventListener('click', async () => {
          const slug = slugInput.value.trim().toLowerCase();
          const name = nameInput.value.trim();
          if (!slug || !name) return;
          const commands = cmdInput.value
            .split(',')
            .map((s) => s.trim().replace(/^\/+/, ''))
            .filter(Boolean)
            .map((c) => ({ name: c, description: `Команда /${c}`, usage: `/${c}` }));
          try {
            const res = await api('/bots', {
              method: 'POST',
              body: JSON.stringify({
                slug,
                name,
                webhook_url: urlInput.value.trim() || undefined,
                permissions: ['send_message', 'read_chat_meta'],
                commands,
              }),
            });
            closeModal();
            openModal('Токен бота создан', (tokBody) => {
              const tokStack = document.createElement('div');
              tokStack.className = 'stack';
              const warn = document.createElement('div');
              warn.textContent = 'Сохраните токен сейчас — он показывается только один раз.';
              const tokInput = document.createElement('input');
              tokInput.type = 'text';
              tokInput.readOnly = true;
              tokInput.value = res.api_token;
              tokInput.setAttribute('aria-label', 'API-токен бота');
              const doneBtn = document.createElement('button');
              doneBtn.type = 'button';
              doneBtn.className = 'sm';
              doneBtn.textContent = 'Готово';
              doneBtn.addEventListener('click', () => {
                closeModal();
                if (onReopen) onReopen();
              });
              tokStack.append(warn, tokInput, doneBtn);
              tokBody.appendChild(tokStack);
            });
          } catch (err) {
            showToast(err?.message || 'Не удалось создать бота');
          }
        });
        stack.append(title, slugInput, nameInput, urlInput, cmdInput, createBtn);
      }

      body.appendChild(stack);
    });
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить каталог ботов');
  }
}
