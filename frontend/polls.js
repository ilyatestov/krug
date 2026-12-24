import { wireInlineConfirm } from './ui.js';

export function createPollCardRenderer({
  api,
  getCurrentChatId,
  getCurrentUser,
  getCurrentChatInfo,
  showToast,
}) {
  function buildPollCardElement(m) {
    const poll = m.poll;
    const card = document.createElement('div');
    card.className = 'poll-card';

    const qEl = document.createElement('div');
    qEl.className = 'poll-question';
    qEl.textContent = poll.question;
    card.appendChild(qEl);

    const metaEl = document.createElement('div');
    metaEl.className = 'poll-meta';
    const modeLabel = poll.allows_multiple ? 'Опрос · Несколько вариантов' : 'Опрос · Один вариант';
    metaEl.textContent = poll.is_closed ? `${modeLabel} · Завершен` : modeLabel;
    card.appendChild(metaEl);

    const optsWrap = document.createElement('div');
    optsWrap.className = 'poll-options';
    const mySet = new Set(Array.isArray(poll.my_option_ids) ? poll.my_option_ids : []);
    const totalVotes = Number(poll.total_votes || 0);

    for (const opt of poll.options || []) {
      const selected = mySet.has(opt.id);
      const votes = Number(opt.votes || 0);
      const pct = totalVotes > 0 ? Math.round((votes / totalVotes) * 100) : 0;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `poll-option-btn${selected ? ' selected' : ''}`;
      btn.disabled = Boolean(poll.is_closed);
      btn.setAttribute('aria-pressed', selected ? 'true' : 'false');

      const progress = document.createElement('span');
      progress.className = 'poll-progress';
      progress.style.width = `${pct}%`;

      const row = document.createElement('span');
      row.className = 'poll-option-row';
      const label = document.createElement('span');
      label.className = 'poll-option-label';
      label.textContent = `${selected ? '✓ ' : ''}${opt.text}`;
      const stats = document.createElement('span');
      stats.className = 'poll-option-stats tabular-nums';
      stats.textContent = `${pct}% (${votes})`;
      row.append(label, stats);

      btn.append(progress, row);
      btn.addEventListener('click', async () => {
        const currentChatId = getCurrentChatId();
        if (poll.is_closed || !currentChatId || btn.disabled) return;
        btn.disabled = true;
        const nextIds = poll.allows_multiple
          ? mySet.has(opt.id)
            ? Array.from(mySet).filter((id) => id !== opt.id)
            : [...Array.from(mySet), opt.id]
          : mySet.has(opt.id)
            ? []
            : [opt.id];
        try {
          const res = await api(`/chats/${currentChatId}/polls/${poll.id}/vote`, {
            method: 'POST',
            body: JSON.stringify({ option_ids: nextIds }),
          });
          if (res && res.poll) {
            m.poll = res.poll;
            card.replaceWith(buildPollCardElement(m));
          } else {
            btn.disabled = false;
          }
        } catch (err) {
          btn.disabled = false;
          showToast(err?.message || 'Не удалось проголосовать');
        }
      });
      optsWrap.appendChild(btn);
    }
    card.appendChild(optsWrap);

    const footer = document.createElement('div');
    footer.className = 'poll-footer';
    const countEl = document.createElement('span');
    countEl.className = 'poll-meta tabular-nums';
    countEl.textContent = `Проголосовало: ${poll.total_voters || 0}`;
    footer.appendChild(countEl);

    const currentUser = getCurrentUser();
    const currentChatInfo = getCurrentChatInfo();
    const creatorId = poll.creator_id ?? poll.created_by;
    const canClose =
      !poll.is_closed &&
      currentUser &&
      (Number(creatorId) === Number(currentUser.id) ||
        currentUser.role === 'admin' ||
        (currentChatInfo && ['owner', 'admin'].includes(currentChatInfo.my_role)));
    if (canClose) {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'secondary sm poll-close-btn';
      wireInlineConfirm(closeBtn, 'Завершить опрос', 'Точно завершить?', async () => {
        const currentChatId = getCurrentChatId();
        if (!currentChatId) return false;
        try {
          const res = await api(`/chats/${currentChatId}/polls/${poll.id}/close`, {
            method: 'POST',
          });
          if (res && res.poll) {
            m.poll = res.poll;
            card.replaceWith(buildPollCardElement(m));
          } else {
            return false;
          }
        } catch (err) {
          showToast(err?.message || 'Не удалось завершить опрос');
          return false;
        }
      });
      footer.appendChild(closeBtn);
    }
    card.appendChild(footer);
    return card;
  }

  return buildPollCardElement;
}
