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

    const ROLE_LABELS = {
      owner: 'Владелец',
      admin: 'Администратор',
      member: 'Участник',
    };

    const refreshSelectedOrg = async (orgId) => {
      const det = await api(`/orgs/${orgId}`);
      selectedOrg = det?.organization || null;
    };

    const renderDetail = async () => {
      if (!selectedOrg) {
        renderList();
        return;
      }
      const org = selectedOrg;
      const canManage = org.my_role === 'owner' || org.my_role === 'admin';
      const isOwner = org.my_role === 'owner';
      const members = Array.isArray(org.members) ? org.members : [];
      const workspaces = Array.isArray(org.workspaces) ? org.workspaces : [];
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

      if (canManage) {
        const retBtn = document.createElement('button');
        retBtn.type = 'button';
        retBtn.className = 'secondary sm';
        retBtn.textContent = 'Применить политику хранения сейчас';
        retBtn.addEventListener('click', async () => {
          retBtn.disabled = true;
          try {
            const res = await api(`/orgs/${org.id}/retention/apply`, { method: 'POST' });
            showToast(`Удалено устаревших сообщений: ${res.removed_messages || 0}`);
            await refreshSelectedOrg(org.id);
            await renderDetail();
          } catch (err) {
            showToast(err?.message || 'Не удалось применить политику хранения');
            retBtn.disabled = false;
          }
        });
        root.appendChild(retBtn);
      }

      const membersTitle = document.createElement('b');
      membersTitle.textContent = `Участники (${members.length})`;
      root.appendChild(membersTitle);

      for (const m of members) {
        const mRow = document.createElement('div');
        mRow.className = 'card-item row';
        mRow.style.justifyContent = 'space-between';
        mRow.style.flexWrap = 'wrap';
        mRow.style.gap = '6px';

        const mInfo = document.createElement('div');
        const mName = document.createElement('b');
        mName.textContent = m.display_name ? `${m.display_name} (@${m.username})` : `@${m.username}`;
        const mRole = document.createElement('div');
        mRole.className = 'muted-text';
        mRole.style.fontSize = '0.78rem';
        mRole.textContent = ROLE_LABELS[m.role] || m.role;
        mInfo.append(mName, mRole);
        mRow.appendChild(mInfo);

        if (canManage && m.role !== 'owner') {
          let confirmRemove = false;
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'secondary sm';
          rmBtn.textContent = 'Удалить';
          rmBtn.addEventListener('click', async () => {
            if (!confirmRemove) {
              confirmRemove = true;
              rmBtn.className = 'danger sm';
              rmBtn.textContent = 'Точно удалить?';
              return;
            }
            rmBtn.disabled = true;
            try {
              await api(`/orgs/${org.id}/members/${m.user_id}`, { method: 'DELETE' });
              showToast(`Участник @${m.username} удалён`);
              await refreshSelectedOrg(org.id);
              await renderDetail();
            } catch (err) {
              showToast(err?.message || 'Не удалось удалить участника');
              rmBtn.disabled = false;
            }
          });
          mRow.appendChild(rmBtn);
        }
        root.appendChild(mRow);
      }

      if (canManage) {
        const addMemberBox = document.createElement('div');
        addMemberBox.className = 'row';
        addMemberBox.style.flexWrap = 'wrap';
        const userInp = document.createElement('input');
        userInp.placeholder = 'Логин участника (@username)';
        userInp.style.flex = '1 1 160px';
        userInp.setAttribute('aria-label', 'Логин участника организации');

        const roleSel = document.createElement('select');
        roleSel.setAttribute('aria-label', 'Роль участника');
        const optMember = document.createElement('option');
        optMember.value = 'member';
        optMember.textContent = 'Участник';
        const optAdmin = document.createElement('option');
        optAdmin.value = 'admin';
        optAdmin.textContent = 'Администратор';
        roleSel.append(optMember, optAdmin);

        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'sm';
        addBtn.textContent = '+ Добавить';
        addBtn.addEventListener('click', async () => {
          const username = userInp.value.trim().replace(/^@/, '').toLowerCase();
          if (!username) return;
          addBtn.disabled = true;
          try {
            const res = await api(`/orgs/${org.id}/members`, {
              method: 'POST',
              body: JSON.stringify({ username, role: roleSel.value }),
            });
            selectedOrg = res?.organization || selectedOrg;
            showToast(`Участник @${username} добавлен`);
            await renderDetail();
          } catch (err) {
            showToast(err?.message || 'Не удалось добавить участника');
            addBtn.disabled = false;
          }
        });
        addMemberBox.append(userInp, roleSel, addBtn);
        root.appendChild(addMemberBox);
      }

      const wsTitle = document.createElement('b');
      wsTitle.textContent = `Рабочие пространства (${workspaces.length})`;
      root.appendChild(wsTitle);

      if (workspaces.length === 0) {
        const wsEmpty = document.createElement('div');
        wsEmpty.className = 'card-item muted-text';
        wsEmpty.style.fontSize = '0.82rem';
        wsEmpty.textContent = 'К организации ещё не привязано ни одного рабочего пространства.';
        root.appendChild(wsEmpty);
      } else {
        for (const ws of workspaces) {
          const wsRow = document.createElement('div');
          wsRow.className = 'card-item row';
          wsRow.style.justifyContent = 'space-between';
          wsRow.style.flexWrap = 'wrap';
          const wsName = document.createElement('b');
          wsName.textContent = ws.name;
          wsRow.appendChild(wsName);

          if (canManage) {
            const unlinkBtn = document.createElement('button');
            unlinkBtn.type = 'button';
            unlinkBtn.className = 'secondary sm';
            unlinkBtn.textContent = 'Отвязать';
            unlinkBtn.addEventListener('click', async () => {
              unlinkBtn.disabled = true;
              try {
                const res = await api(`/orgs/${org.id}/workspaces/${ws.id}`, { method: 'DELETE' });
                selectedOrg = res?.organization || selectedOrg;
                showToast('Пространство отвязано');
                await renderDetail();
              } catch (err) {
                showToast(err?.message || 'Не удалось отвязать пространство');
                unlinkBtn.disabled = false;
              }
            });
            wsRow.appendChild(unlinkBtn);
          }
          root.appendChild(wsRow);
        }
      }

      if (canManage) {
        try {
          const wsListRes = await api('/workspaces');
          const allWs = Array.isArray(wsListRes?.workspaces) ? wsListRes.workspaces : [];
          const linkedIds = new Set(workspaces.map((w) => Number(w.id)));
          const availableWs = allWs.filter((w) => !linkedIds.has(Number(w.id)));
          if (availableWs.length > 0) {
            const linkRow = document.createElement('div');
            linkRow.className = 'row';
            linkRow.style.flexWrap = 'wrap';
            const wsSel = document.createElement('select');
            wsSel.style.flex = '1 1 160px';
            wsSel.setAttribute('aria-label', 'Выбор рабочего пространства для привязки');
            for (const w of availableWs) {
              const opt = document.createElement('option');
              opt.value = String(w.id);
              opt.textContent = w.name;
              wsSel.appendChild(opt);
            }
            const linkBtn = document.createElement('button');
            linkBtn.type = 'button';
            linkBtn.className = 'secondary sm';
            linkBtn.textContent = 'Привязать';
            linkBtn.addEventListener('click', async () => {
              const workspaceId = Number(wsSel.value);
              if (!workspaceId) return;
              linkBtn.disabled = true;
              try {
                const res = await api(`/orgs/${org.id}/workspaces`, {
                  method: 'POST',
                  body: JSON.stringify({ workspace_id: workspaceId }),
                });
                selectedOrg = res?.organization || selectedOrg;
                showToast('Пространство привязано');
                await renderDetail();
              } catch (err) {
                showToast(err?.message || 'Не удалось привязать пространство');
                linkBtn.disabled = false;
              }
            });
            linkRow.append(wsSel, linkBtn);
            root.appendChild(linkRow);
          }
        } catch {
          // Optional workspace list lookup
        }
      }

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

      if (isOwner) {
        const candidates = members.filter((m) => Number(m.user_id) !== Number(org.owner_id));
        if (candidates.length > 0) {
          const transferCard = document.createElement('div');
          transferCard.className = 'card-item stack';
          const trTitle = document.createElement('b');
          trTitle.textContent = 'Передать владение организацией';
          const trHint = document.createElement('div');
          trHint.className = 'muted-text';
          trHint.style.fontSize = '0.78rem';
          trHint.textContent = 'Вы станете администратором, а выбранный участник — новым владельцем.';

          const trRow = document.createElement('div');
          trRow.className = 'row';
          trRow.style.flexWrap = 'wrap';
          const trSel = document.createElement('select');
          trSel.style.flex = '1 1 160px';
          trSel.setAttribute('aria-label', 'Новый владелец организации');
          for (const c of candidates) {
            const opt = document.createElement('option');
            opt.value = String(c.user_id);
            opt.textContent = c.display_name ? `${c.display_name} (@${c.username})` : `@${c.username}`;
            trSel.appendChild(opt);
          }
          let confirmTransfer = false;
          const trBtn = document.createElement('button');
          trBtn.type = 'button';
          trBtn.className = 'secondary sm';
          trBtn.textContent = 'Передать владение';
          trSel.addEventListener('change', () => {
            confirmTransfer = false;
            trBtn.className = 'secondary sm';
            trBtn.textContent = 'Передать владение';
          });
          trBtn.addEventListener('click', async () => {
            if (!confirmTransfer) {
              confirmTransfer = true;
              trBtn.className = 'danger sm';
              trBtn.textContent = 'Подтвердить передачу';
              return;
            }
            const targetUserId = Number(trSel.value);
            if (!targetUserId) return;
            trBtn.disabled = true;
            try {
              const res = await api(`/orgs/${org.id}/transfer-ownership`, {
                method: 'POST',
                body: JSON.stringify({ target_user_id: targetUserId }),
              });
              selectedOrg = res?.organization || selectedOrg;
              showToast('Владение организацией передано');
              await renderDetail();
            } catch (err) {
              showToast(err?.message || 'Не удалось передать владение');
              confirmTransfer = false;
              trBtn.className = 'secondary sm';
              trBtn.textContent = 'Передать владение';
              trBtn.disabled = false;
            }
          });
          trRow.append(trSel, trBtn);
          transferCard.append(trTitle, trHint, trRow);
          root.appendChild(transferCard);
        }

        let confirmDelete = false;
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'danger sm';
        delBtn.textContent = 'Удалить организацию';
        delBtn.addEventListener('click', async () => {
          if (!confirmDelete) {
            confirmDelete = true;
            delBtn.textContent = 'Подтвердить удаление организации';
            return;
          }
          delBtn.disabled = true;
          try {
            await api(`/orgs/${org.id}`, { method: 'DELETE' });
            showToast('Организация удалена');
            closeModal();
            openOrganizationsModal({ api, formatTime, openModal, closeModal, showToast });
          } catch (err) {
            showToast(err?.message || 'Не удалось удалить организацию');
            confirmDelete = false;
            delBtn.textContent = 'Удалить организацию';
            delBtn.disabled = false;
          }
        });
        root.appendChild(delBtn);
      }
    };

    renderList();
    body.appendChild(root);
  });
}
