import { wireInlineConfirm } from '../ui.js';

function toLocalDatetimeValue(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatScheduledTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || '');
  return d.toLocaleString('ru-RU', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getPresetDate(kind) {
  const now = new Date();
  if (kind === '10m') return new Date(now.getTime() + 10 * 60 * 1000);
  if (kind === '1h') return new Date(now.getTime() + 60 * 60 * 1000);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return tomorrow;
}

export async function openScheduledMessagesModal({
  currentChatId,
  getDraftText,
  clearDraftText,
  api,
  openModal,
  closeModal,
  showToast,
  onSentNow,
}) {
  if (!currentChatId) return;

  let items = [];
  try {
    const res = await api(`/chats/${currentChatId}/scheduled`);
    items = Array.isArray(res?.scheduled) ? res.scheduled : [];
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить отложенные сообщения');
    return;
  }

  openModal('Отложенные сообщения', (body) => {
    const stack = document.createElement('div');
    stack.className = 'stack';

    const formTitle = document.createElement('b');
    formTitle.textContent = 'Запланировать отправку';

    const textArea = document.createElement('textarea');
    textArea.id = 'scheduledBodyInput';
    textArea.rows = 3;
    textArea.placeholder = 'Текст сообщения…';
    textArea.setAttribute('aria-label', 'Текст отложенного сообщения');
    textArea.value = typeof getDraftText === 'function' ? getDraftText() : '';

    const presetsRow = document.createElement('div');
    presetsRow.className = 'schedule-presets';

    const dtInput = document.createElement('input');
    dtInput.id = 'scheduledDateTimeInput';
    dtInput.type = 'datetime-local';
    dtInput.value = toLocalDatetimeValue(getPresetDate('10m'));
    dtInput.setAttribute('aria-label', 'Дата и время отправки');

    [
      { key: '10m', label: '+10 мин' },
      { key: '1h', label: '+1 час' },
      { key: 'tmr', label: 'Завтра 09:00' },
    ].forEach((preset) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'secondary sm';
      btn.textContent = preset.label;
      btn.addEventListener('click', () => {
        dtInput.value = toLocalDatetimeValue(getPresetDate(preset.key));
      });
      presetsRow.appendChild(btn);
    });

    const submitBtn = document.createElement('button');
    submitBtn.id = 'scheduledSubmitBtn';
    submitBtn.type = 'button';
    submitBtn.textContent = 'Запланировать';
    submitBtn.addEventListener('click', async () => {
      const text = textArea.value.trim();
      if (!text) {
        showToast('Введите текст сообщения');
        return;
      }
      const parsed = new Date(dtInput.value);
      if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now() + 5000) {
        showToast('Выберите время в будущем');
        return;
      }
      submitBtn.disabled = true;
      try {
        await api(`/chats/${currentChatId}/scheduled`, {
          method: 'POST',
          body: JSON.stringify({ body: text, send_at: parsed.toISOString() }),
        });
        if (typeof clearDraftText === 'function' && text === (getDraftText?.() || '').trim()) {
          clearDraftText();
        }
        showToast(`Запланировано на ${formatScheduledTime(parsed.toISOString())}`);
        void openScheduledMessagesModal({
          currentChatId,
          getDraftText,
          clearDraftText,
          api,
          openModal,
          closeModal,
          showToast,
          onSentNow,
        });
      } catch (err) {
        showToast(err?.message || 'Не удалось запланировать сообщение');
        submitBtn.disabled = false;
      }
    });

    const listTitle = document.createElement('b');
    listTitle.style.marginTop = '0.45rem';
    listTitle.textContent = `Очередь (${items.length})`;

    const listWrap = document.createElement('div');
    listWrap.className = 'stack';

    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted-text';
      empty.textContent = 'Пока нет отложенных сообщений в этом чате.';
      listWrap.appendChild(empty);
    } else {
      for (const item of items) {
        const card = document.createElement('div');
        card.className = 'card-item scheduled-item';

        const meta = document.createElement('div');
        meta.className = 'muted-text tabular-nums';
        meta.textContent = `Отправка: ${formatScheduledTime(item.send_at)}`;

        const txt = document.createElement('div');
        txt.className = 'scheduled-item-body';
        txt.textContent = item.body;

        const actionsRow = document.createElement('div');
        actionsRow.className = 'row';
        actionsRow.style.flexWrap = 'wrap';
        actionsRow.style.gap = '6px';

        const sendNowBtn = document.createElement('button');
        sendNowBtn.type = 'button';
        sendNowBtn.className = 'secondary sm';
        sendNowBtn.textContent = 'Отправить сейчас';
        sendNowBtn.addEventListener('click', async () => {
          sendNowBtn.disabled = true;
          try {
            const msg = await api(`/chats/${currentChatId}/scheduled/${item.id}/send-now`, {
              method: 'POST',
            });
            card.remove();
            if (typeof onSentNow === 'function' && msg) onSentNow(msg);
            showToast('Сообщение отправлено');
            closeModal();
          } catch (err) {
            showToast(err?.message || 'Не удалось отправить сообщение');
            sendNowBtn.disabled = false;
          }
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'danger sm';
        wireInlineConfirm(delBtn, 'Отменить', 'Точно отменить?', async () => {
          try {
            await api(`/chats/${currentChatId}/scheduled/${item.id}`, { method: 'DELETE' });
            card.remove();
            const remaining = listWrap.querySelectorAll('.scheduled-item').length;
            listTitle.textContent = `Очередь (${remaining})`;
            if (remaining === 0) {
              const empty = document.createElement('div');
              empty.className = 'muted-text';
              empty.textContent = 'Пока нет отложенных сообщений в этом чате.';
              listWrap.appendChild(empty);
            }
            showToast('Отложенное сообщение отменено');
          } catch (err) {
            showToast(err?.message || 'Не удалось отменить сообщение');
            return false;
          }
        });

        actionsRow.append(sendNowBtn, delBtn);
        card.append(meta, txt, actionsRow);
        listWrap.appendChild(card);
      }
    }

    stack.append(formTitle, textArea, presetsRow, dtInput, submitBtn, listTitle, listWrap);
    body.appendChild(stack);
  });
}
