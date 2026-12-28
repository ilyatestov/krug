export async function openAiToolsModal({
  api,
  currentChatId = null,
  currentChatTitle = '',
  openModal,
  showToast,
}) {
  let status;
  try {
    status = await api('/ai/status');
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить статус AI-функций');
    return;
  }

  openModal('AI-функции (strictly opt-in)', (body) => {
    const root = document.createElement('div');
    root.className = 'stack';

    const render = () => {
      root.innerHTML = '';
      const policy = status.policy || {};
      const langs = Array.isArray(status.supported_langs) ? status.supported_langs : [];

      const intro = document.createElement('div');
      intro.className = 'card-item muted-text';
      intro.textContent = status.api_configured
        ? 'Все AI-функции отключены по умолчанию, работают только по явному согласию и строго соблюдают права доступа к чатам и E2EE.'
        : 'AI-сервис на сервере не настроен. Обратитесь к администратору сервера.';
      root.appendChild(intro);

      if (status.is_admin) {
        const adminCard = document.createElement('div');
        adminCard.className = 'card-item stack';
        const adminTitle = document.createElement('b');
        adminTitle.textContent = 'Политика администратора';
        adminCard.appendChild(adminTitle);

        const mkToggle = (key, label) => {
          const row = document.createElement('label');
          row.className = 'row';
          row.style.justifyContent = 'space-between';
          const span = document.createElement('span');
          span.textContent = label;
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = Boolean(policy[key]);
          cb.addEventListener('change', async () => {
            try {
              const res = await api('/ai/admin/policy', {
                method: 'PUT',
                body: JSON.stringify({ [key]: cb.checked }),
              });
              status.policy = res.policy;
              showToast('Политика AI обновлена');
              render();
            } catch (err) {
              cb.checked = !cb.checked;
              showToast(err?.message || 'Не удалось обновить политику AI');
            }
          });
          row.append(span, cb);
          return row;
        };

        adminCard.append(
          mkToggle('enabled', 'Разрешить AI-функции на сервере'),
          mkToggle('summaries_enabled', 'Сводки обсуждений и тредов'),
          mkToggle('semantic_search_enabled', 'Семантический поиск (чаты и Wiki)'),
          mkToggle('transcription_enabled', 'Расшифровка голосовых сообщений'),
          mkToggle('translation_enabled', 'Перевод текстовых сообщений')
        );
        root.appendChild(adminCard);
      }

      const consentCard = document.createElement('div');
      consentCard.className = 'card-item row';
      consentCard.style.justifyContent = 'space-between';
      const consentLabel = document.createElement('label');
      consentLabel.htmlFor = 'aiUserConsentToggle';
      consentLabel.textContent = 'Личное согласие на обработку моих запросов AI';
      const consentCb = document.createElement('input');
      consentCb.id = 'aiUserConsentToggle';
      consentCb.type = 'checkbox';
      consentCb.checked = Boolean(status.user_opt_in);
      consentCb.addEventListener('change', async () => {
        try {
          const res = await api('/ai/consent', {
            method: 'PUT',
            body: JSON.stringify({ opt_in: consentCb.checked }),
          });
          status.user_opt_in = Boolean(res.user_opt_in);
          showToast(status.user_opt_in ? 'Согласие на AI включено' : 'Согласие на AI отозвано');
          render();
        } catch (err) {
          consentCb.checked = !consentCb.checked;
          showToast(err?.message || 'Не удалось сохранить согласие');
        }
      });
      consentCard.append(consentLabel, consentCb);
      root.appendChild(consentCard);

      const canUseBase = Boolean(policy.enabled && status.user_opt_in && status.api_configured);

      if (currentChatId) {
        const sumCard = document.createElement('div');
        sumCard.className = 'card-item stack';
        const sumTitle = document.createElement('b');
        sumTitle.textContent = `Сводка обсуждений${currentChatTitle ? ` · ${currentChatTitle}` : ''}`;
        const sumRow = document.createElement('div');
        sumRow.className = 'row';
        sumRow.style.flexWrap = 'wrap';
        const parentInp = document.createElement('input');
        parentInp.type = 'number';
        parentInp.min = '1';
        parentInp.placeholder = 'ID сообщения (для треда)';
        parentInp.style.flex = '1 1 160px';
        parentInp.setAttribute('aria-label', 'ID сообщения для сводки треда');
        const dailyBtn = document.createElement('button');
        dailyBtn.type = 'button';
        dailyBtn.className = 'secondary sm';
        dailyBtn.textContent = 'Сводка за день';
        const canSummarize = Boolean(canUseBase && policy.summaries_enabled);
        dailyBtn.disabled = !canSummarize;
        const threadBtn = document.createElement('button');
        threadBtn.type = 'button';
        threadBtn.className = 'secondary sm';
        threadBtn.textContent = 'Сводка треда';
        threadBtn.disabled = !canSummarize;
        const sumOut = document.createElement('div');
        sumOut.className = 'muted-text';
        sumOut.style.whiteSpace = 'pre-wrap';

        const runSummary = async (mode) => {
          if (dailyBtn.disabled || threadBtn.disabled) return;
          dailyBtn.disabled = true;
          threadBtn.disabled = true;
          sumOut.textContent = 'Готовлю сводку…';
          try {
            const payload =
              mode === 'thread' ? { mode: 'thread', parent_id: Number(parentInp.value || 0) } : { mode: 'daily' };
            const res = await api(`/ai/chats/${currentChatId}/summary`, {
              method: 'POST',
              body: JSON.stringify(payload),
            });
            sumOut.textContent = `${res.summary}\n\n(Проанализировано сообщений: ${res.message_count})`;
          } catch (err) {
            sumOut.textContent = err?.message || 'Не удалось создать сводку';
          } finally {
            dailyBtn.disabled = !canSummarize;
            threadBtn.disabled = !canSummarize;
          }
        };

        dailyBtn.addEventListener('click', () => void runSummary('daily'));
        threadBtn.addEventListener('click', () => void runSummary('thread'));
        sumRow.append(parentInp, dailyBtn, threadBtn);
        sumCard.append(sumTitle, sumRow, sumOut);
        root.appendChild(sumCard);
      }

      const searchCard = document.createElement('div');
      searchCard.className = 'card-item stack';
      const searchTitle = document.createElement('b');
      searchTitle.textContent = 'Семантический поиск (доступные чаты и Wiki)';
      const searchRow = document.createElement('div');
      searchRow.className = 'row';
      searchRow.style.flexWrap = 'wrap';
      const searchInp = document.createElement('input');
      searchInp.placeholder = 'Опишите, что нужно найти по смыслу…';
      searchInp.style.flex = '1 1 180px';
      searchInp.setAttribute('aria-label', 'Запрос для семантического поиска');
      const searchBtn = document.createElement('button');
      searchBtn.type = 'button';
      searchBtn.className = 'secondary sm';
      searchBtn.textContent = 'Найти';
      const canSearch = Boolean(canUseBase && policy.semantic_search_enabled);
      searchBtn.disabled = !canSearch;
      const searchOut = document.createElement('div');
      searchOut.className = 'stack';

      const runSemanticSearch = async () => {
        if (searchBtn.disabled) return;
        const q = searchInp.value.trim();
        if (q.length < 2) {
          showToast('Введите запрос от 2 символов');
          searchInp.focus();
          return;
        }
        searchBtn.disabled = true;
        searchOut.innerHTML = '';
        const loading = document.createElement('div');
        loading.className = 'muted-text';
        loading.textContent = 'Поиск по смыслу…';
        searchOut.appendChild(loading);
        try {
          const res = await api('/ai/search', {
            method: 'POST',
            body: JSON.stringify({ query: q, limit: 8 }),
          });
          searchOut.innerHTML = '';
          const items = Array.isArray(res?.results) ? res.results : [];
          if (items.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'muted-text';
            empty.textContent = 'Подходящих результатов не найдено.';
            searchOut.appendChild(empty);
            return;
          }
          for (const item of items) {
            const row = document.createElement('div');
            row.className = 'card-item';
            const head = document.createElement('div');
            head.className = 'card-item-title';
            const badge = item.kind === 'wiki' ? 'Wiki' : 'Чат';
            head.textContent = `[${badge}] ${item.title || `#${item.id}`} · ${(Number(item.score || 0) * 100).toFixed(0)}%`;
            const snip = document.createElement('div');
            snip.className = 'muted-text';
            snip.textContent = item.snippet || '';
            row.append(head, snip);
            searchOut.appendChild(row);
          }
        } catch (err) {
          searchOut.innerHTML = '';
          const errEl = document.createElement('div');
          errEl.className = 'muted-text';
          errEl.textContent = err?.message || 'Ошибка семантического поиска';
          searchOut.appendChild(errEl);
        } finally {
          searchBtn.disabled = !canSearch;
        }
      };
      searchBtn.addEventListener('click', runSemanticSearch);
      searchInp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          void runSemanticSearch();
        }
      });

      searchRow.append(searchInp, searchBtn);
      searchCard.append(searchTitle, searchRow, searchOut);
      root.appendChild(searchCard);

      const msgCard = document.createElement('div');
      msgCard.className = 'card-item stack';
      const msgTitle = document.createElement('b');
      msgTitle.textContent = 'Голос и перевод сообщения';
      const msgRow = document.createElement('div');
      msgRow.className = 'row';
      msgRow.style.flexWrap = 'wrap';
      const msgIdInp = document.createElement('input');
      msgIdInp.type = 'number';
      msgIdInp.min = '1';
      msgIdInp.placeholder = 'ID сообщения';
      msgIdInp.style.flex = '1 1 130px';
      msgIdInp.setAttribute('aria-label', 'ID сообщения для расшифровки или перевода');
      const langSel = document.createElement('select');
      langSel.setAttribute('aria-label', 'Язык перевода');
      for (const l of langs.length ? langs : [{ code: 'ru', label: 'русский' }, { code: 'en', label: 'английский' }]) {
        const opt = document.createElement('option');
        opt.value = l.code;
        opt.textContent = l.label;
        langSel.appendChild(opt);
      }
      const canTranscribe = Boolean(canUseBase && policy.transcription_enabled);
      const canTranslate = Boolean(canUseBase && policy.translation_enabled);
      const trnBtn = document.createElement('button');
      trnBtn.type = 'button';
      trnBtn.className = 'secondary sm';
      trnBtn.textContent = 'Расшифровать голос';
      trnBtn.disabled = !canTranscribe;
      const trBtn = document.createElement('button');
      trBtn.type = 'button';
      trBtn.className = 'secondary sm';
      trBtn.textContent = 'Перевести';
      trBtn.disabled = !canTranslate;
      const msgOut = document.createElement('div');
      msgOut.className = 'muted-text';
      msgOut.style.whiteSpace = 'pre-wrap';

      trnBtn.addEventListener('click', async () => {
        if (trnBtn.disabled) return;
        const id = Number(msgIdInp.value || 0);
        if (!id) {
          showToast('Укажите ID голосового сообщения');
          msgIdInp.focus();
          return;
        }
        trnBtn.disabled = true;
        msgOut.textContent = 'Расшифровываю аудио…';
        try {
          const res = await api(`/ai/messages/${id}/transcribe`, { method: 'POST' });
          msgOut.textContent = res.transcript || '';
        } catch (err) {
          msgOut.textContent = err?.message || 'Не удалось расшифровать сообщение';
        } finally {
          trnBtn.disabled = !canTranscribe;
        }
      });

      trBtn.addEventListener('click', async () => {
        if (trBtn.disabled) return;
        const id = Number(msgIdInp.value || 0);
        if (!id) {
          showToast('Укажите ID сообщения для перевода');
          msgIdInp.focus();
          return;
        }
        trBtn.disabled = true;
        msgOut.textContent = 'Перевожу сообщение…';
        try {
          const res = await api(`/ai/messages/${id}/translate`, {
            method: 'POST',
            body: JSON.stringify({ target_lang: langSel.value }),
          });
          msgOut.textContent = res.translation || '';
        } catch (err) {
          msgOut.textContent = err?.message || 'Не удалось перевести сообщение';
        } finally {
          trBtn.disabled = !canTranslate;
        }
      });

      msgRow.append(msgIdInp, langSel, trnBtn, trBtn);
      msgCard.append(msgTitle, msgRow, msgOut);
      root.appendChild(msgCard);
    };

    render();
    body.appendChild(root);
  });
}
