function formatMb(bytes) {
  const mb = Math.max(0, Number(bytes) || 0) / (1024 * 1024);
  return `${mb.toFixed(mb < 10 ? 2 : 1)} МБ`;
}

export async function openOrganizationsModal({
  api,
  formatTime,
  openModal,
  closeModal,
  showToast,
}) {
  let orgs = [];
  let selectedOrg = null;

  const loadOrgs = async () => {
    const res = await api('/orgs');
    orgs = Array.isArray(res?.organizations) ? res.organizations : [];
  };

  try {
    await loadOrgs();
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить организации');
    return;
  }

  openModal('Организации (тенант-изоляция)', (body) => {
    const root = document.createElement('div');
    root.className = 'stack';

    const renderList = () => {
      root.innerHTML = '';

      if (orgs.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'card-item muted-text';
        empty.textContent = 'Организаций пока нет. Создайте первую для изоляции пространств, квот и аудита.';
        root.appendChild(empty);
      } else {
        for (const o of orgs) {
          const card = document.createElement('div');
          card.className = 'card-item row';
          card.style.justifyContent = 'space-between';
          const info = document.createElement('div');
          const title = document.createElement('b');
          title.textContent = `${o.name} (${o.slug})`;
          const meta = document.createElement('div');
          meta.className = 'muted-text tabular-nums';
          meta.style.fontSize = '0.78rem';
          const retText = o.retention_days > 0 ? `${o.retention_days} дн.` : 'бессрочно';
          meta.textContent = `Квота: ${formatMb(o.quota?.used_bytes || 0)} / ${o.storage_quota_mb} МБ · Хранение: ${retText} · Пространств: ${o.workspace_count}`;
          info.append(title, meta);

          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'secondary sm';
          openBtn.textContent = 'Открыть';
          openBtn.addEventListener('click', async () => {
            try {
              const det = await api(`/orgs/${o.id}`);
              selectedOrg = det?.organization || null;
              if (selectedOrg) renderDetail();
            } catch (err) {
              showToast(err?.message || 'Не удалось открыть организацию');
            }
          });
          card.append(info, openBtn);
          root.appendChild(card);
        }
      }

      const formTitle = document.createElement('b');
      formTitle.textContent = 'Создать организацию';
      const nameInp = document.createElement('input');
      nameInp.placeholder = 'Название организации';
      const slugInp = document.createElement('input');
      slugInp.placeholder = 'slug (например, acme-corp)';
      const limitsRow = document.createElement('div');
      limitsRow.className = 'row';
      const quotaInp = document.createElement('input');
      quotaInp.type = 'number';
      quotaInp.min = '10';
      quotaInp.value = '1024';
      quotaInp.placeholder = 'Квота (МБ)';
      quotaInp.setAttribute('aria-label', 'Квота хранения в МБ');
      const retInp = document.createElement('input');
      retInp.type = 'number';
      retInp.min = '0';
      retInp.value = '365';
      retInp.placeholder = 'Срок хранения (дн.)';
      retInp.setAttribute('aria-label', 'Срок хранения в днях');
      limitsRow.append(quotaInp, retInp);

      const createBtn = document.createElement('button');
      createBtn.type = 'button';
      createBtn.className = 'sm';
      createBtn.textContent = '+ Создать организацию';
      createBtn.addEventListener('click', async () => {
        const name = nameInp.value.trim();
        const slug = slugInp.value.trim().toLowerCase();
        if (!name || !slug) return;
        createBtn.disabled = true;
        try {
          await api('/orgs', {
            method: 'POST',
            body: JSON.stringify({
              name,
              slug,
              storage_quota_mb: Number(quotaInp.value || 1024),
              retention_days: Number(retInp.value || 365),
            }),
          });
          await loadOrgs();
          showToast('Организация создана');
          renderList();
        } catch (err) {
          showToast(err?.message || 'Ошибка создания организации');
          createBtn.disabled = false;
        }
      });

      root.append(formTitle, nameInp, slugInp, limitsRow, createBtn);
    };

    const renderDetail = async () => {
      if (!selectedOrg) {
        renderList();
        return;
      }
      const org = selectedOrg;
      root.innerHTML = '';

      const topRow = document.createElement('div');
      topRow.className = 'row';
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.className = 'secondary sm';
      backBtn.textContent = '← Список';
      backBtn.addEventListener('click', async () => {
        await loadOrgs();
        renderList();
      });
      topRow.appendChild(backBtn);
      root.appendChild(topRow);

      const card = document.createElement('div');
      card.className = 'card-item stack';
      const h = document.createElement('b');
      h.textContent = `${org.name} (${org.slug})`;
      const q = document.createElement('div');
      q.className = 'muted-text tabular-nums';
      q.textContent = `Использовано: ${formatMb(org.quota?.used_bytes || 0)} из ${org.storage_quota_mb} МБ (${org.quota?.used_percent || 0}%) · Срок хранения: ${org.retention_days > 0 ? `${org.retention_days} дн.` : 'бессрочно'}`;
      card.append(h, q);
      root.appendChild(card);

      const retBtn = document.createElement('button');
      retBtn.type = 'button';
      retBtn.className = 'secondary sm';
      retBtn.textContent = 'Применить политику хранения сейчас';
      retBtn.addEventListener('click', async () => {
        retBtn.disabled = true;
        try {
          const res = await api(`/orgs/${org.id}/retention/apply`, { method: 'POST' });
          showToast(`Удалено устаревших сообщений: ${res.removed_messages || 0}`);
          await renderDetail();
        } catch (err) {
          showToast(err?.message || 'Не удалось применить политику хранения');
          retBtn.disabled = false;
        }
      });
      root.appendChild(retBtn);

      try {
        const auditRes = await api(`/orgs/${org.id}/audit?limit=15`);
        const entries = auditRes?.entries || [];
        const audTitle = document.createElement('b');
        audTitle.textContent = `Аудит организации (${entries.length})`;
        root.appendChild(audTitle);
        for (const a of entries.slice(0, 10)) {
          const row = document.createElement('div');
          row.className = 'card-item tabular-nums';
          row.style.fontSize = '0.78rem';
          row.textContent = `${formatTime(a.created_at)} · ${a.username || 'system'} · ${a.action} ${a.details || ''}`;
          root.appendChild(row);
        }
      } catch {
        // Non-admins do not see org audit
      }

      if (org.my_role === 'owner') {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'danger sm';
        delBtn.textContent = 'Удалить организацию';
        delBtn.addEventListener('click', async () => {
          try {
            await api(`/orgs/${org.id}`, { method: 'DELETE' });
            showToast('Организация удалена');
            closeModal();
            openOrganizationsModal({ api, formatTime, openModal, closeModal, showToast });
          } catch (err) {
            showToast(err?.message || 'Не удалось удалить организацию');
          }
        });
        root.appendChild(delBtn);
      }
    };

    renderList();
    body.appendChild(root);
  });
}
