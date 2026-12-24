import { setButtonIcon } from '../icons.js';
import { wireInlineConfirm } from '../ui.js';

export function formatTaskProgress(done, total) {
  const t = Math.max(0, Number(total) || 0);
  const d = Math.min(t, Math.max(0, Number(done) || 0));
  if (t === 0) return 'Нет задач';
  const pct = Math.round((d / t) * 100);
  return `Выполнено ${d} из ${t} (${pct}%)`;
}

export async function openChatTasksModal({
  chatId,
  state,
  api,
  openModal,
  showToast,
}) {
  if (!chatId) return;

  let payload;
  try {
    payload = await api(`/chats/${chatId}/tasks`);
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить задачи');
    return;
  }

  let tasks = Array.isArray(payload?.tasks) ? payload.tasks : [];
  let activeFilter = 'all';

  openModal('Задачи и чек-лист чата', (body) => {
    const view = document.createElement('div');
    view.className = 'tasks-view';

    const progressWrap = document.createElement('div');
    progressWrap.className = 'tasks-progress-wrap';
    const progressLabel = document.createElement('div');
    progressLabel.id = 'tasksProgressLabel';
    progressLabel.className = 'muted-text tabular-nums tasks-progress-label';
    const progressTrack = document.createElement('div');
    progressTrack.className = 'tasks-progress-track';
    const progressBar = document.createElement('div');
    progressBar.className = 'tasks-progress-bar';
    progressTrack.appendChild(progressBar);
    progressWrap.append(progressLabel, progressTrack);

    const form = document.createElement('form');
    form.id = 'tasksCreateForm';
    form.className = 'tasks-create-form';

    const titleInput = document.createElement('input');
    titleInput.id = 'taskTitleInput';
    titleInput.type = 'text';
    titleInput.maxLength = 240;
    titleInput.placeholder = 'Новая задача или пункт чек-листа…';
    titleInput.setAttribute('aria-label', 'Название задачи');

    const metaRow = document.createElement('div');
    metaRow.className = 'tasks-create-meta';

    const assigneeSelect = document.createElement('select');
    assigneeSelect.id = 'taskAssigneeSelect';
    assigneeSelect.setAttribute('aria-label', 'Исполнитель');
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = 'Без исполнителя';
    assigneeSelect.appendChild(noneOpt);
    for (const m of state.currentChatInfo?.members || []) {
      if (!m?.user_id) continue;
      const opt = document.createElement('option');
      opt.value = String(m.user_id);
      opt.textContent = m.display_name || (m.username ? `@${m.username}` : `#${m.user_id}`);
      assigneeSelect.appendChild(opt);
    }

    const dueInput = document.createElement('input');
    dueInput.id = 'taskDueDateInput';
    dueInput.type = 'date';
    dueInput.setAttribute('aria-label', 'Срок выполнения');

    const addBtn = document.createElement('button');
    addBtn.id = 'taskSubmitBtn';
    addBtn.type = 'submit';
    addBtn.textContent = 'Добавить';

    metaRow.append(assigneeSelect, dueInput, addBtn);
    form.append(titleInput, metaRow);

    const filtersRow = document.createElement('div');
    filtersRow.className = 'tasks-filters';
    const filterButtons = [
      { key: 'all', label: 'Все' },
      { key: 'open', label: 'Открытые' },
      { key: 'done', label: 'Готово' },
    ].map((f) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `secondary sm tasks-filter-btn${f.key === activeFilter ? ' active' : ''}`;
      btn.dataset.filter = f.key;
      btn.textContent = f.label;
      btn.addEventListener('click', () => {
        activeFilter = f.key;
        filterButtons.forEach((b) => b.classList.toggle('active', b.dataset.filter === activeFilter));
        renderList();
      });
      filtersRow.appendChild(btn);
      return btn;
    });

    const listWrap = document.createElement('div');
    listWrap.id = 'tasksList';
    listWrap.className = 'tasks-list';

    const updateProgress = () => {
      const total = tasks.length;
      const done = tasks.filter((t) => Boolean(t.is_done)).length;
      progressLabel.textContent = formatTaskProgress(done, total);
      progressBar.style.width = total > 0 ? `${Math.round((done / total) * 100)}%` : '0%';
    };

    const renderList = () => {
      updateProgress();
      listWrap.innerHTML = '';
      const filtered = tasks.filter((t) => {
        if (activeFilter === 'open') return !t.is_done;
        if (activeFilter === 'done') return Boolean(t.is_done);
        return true;
      });
      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'muted-text tasks-empty-hint';
        empty.textContent =
          activeFilter === 'all' ? 'В этом чате пока нет задач.' : 'Нет задач в выбранном фильтре.';
        listWrap.appendChild(empty);
        return;
      }

      for (const task of filtered) {
        const row = document.createElement('div');
        row.className = `card-item task-item${task.is_done ? ' is-done' : ''}`;
        row.dataset.taskId = String(task.id);

        const label = document.createElement('label');
        label.className = 'task-check-label';

        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.className = 'task-checkbox';
        chk.checked = Boolean(task.is_done);
        chk.setAttribute('aria-label', `Отметить задачу: ${task.title}`);
        chk.addEventListener('change', async () => {
          chk.disabled = true;
          try {
            const res = await api(`/chats/${chatId}/tasks/${task.id}`, {
              method: 'PUT',
              body: JSON.stringify({ is_done: chk.checked ? 1 : 0 }),
            });
            if (res?.task) {
              tasks = tasks.map((item) => (item.id === task.id ? res.task : item));
            }
            tasks.sort((a, b) => (a.is_done !== b.is_done ? a.is_done - b.is_done : b.id - a.id));
            renderList();
          } catch (err) {
            chk.checked = Boolean(task.is_done);
            chk.disabled = false;
            showToast(err?.message || 'Не удалось обновить задачу');
          }
        });

        const textWrap = document.createElement('div');
        textWrap.className = 'task-text-wrap';
        const titleEl = document.createElement('div');
        titleEl.className = 'task-title';
        titleEl.textContent = task.title;
        textWrap.appendChild(titleEl);

        const subParts = [];
        if (task.assignee_name) subParts.push(`Исп.: ${task.assignee_name}`);
        if (task.due_date) subParts.push(`Срок: ${task.due_date}`);
        if (task.is_done && task.completed_by_name) subParts.push(`Закрыл(а): ${task.completed_by_name}`);
        if (subParts.length > 0) {
          const metaEl = document.createElement('div');
          metaEl.className = 'muted-text tabular-nums task-meta';
          metaEl.textContent = subParts.join(' · ');
          textWrap.appendChild(metaEl);
        }

        label.append(chk, textWrap);
        row.appendChild(label);

        const canDelete =
          Boolean(state.currentUser && task.created_by === state.currentUser.id) ||
          Boolean(state.currentChatInfo && ['owner', 'admin'].includes(state.currentChatInfo.my_role)) ||
          Boolean(state.currentUser && ['admin', 'moderator'].includes(state.currentUser.role));
        if (canDelete) {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'secondary sm task-del-btn';
          delBtn.setAttribute('aria-label', 'Удалить задачу');
          delBtn.title = 'Удалить задачу';
          setButtonIcon(delBtn, 'trash', '', 13);
          wireInlineConfirm(
            delBtn,
            null,
            'Удалить?',
            async () => {
              try {
                await api(`/chats/${chatId}/tasks/${task.id}`, { method: 'DELETE' });
                tasks = tasks.filter((item) => item.id !== task.id);
                renderList();
              } catch (err) {
                showToast(err?.message || 'Не удалось удалить задачу');
                return false;
              }
            },
            { onReset: (b) => setButtonIcon(b, 'trash', '', 13) }
          );
          row.appendChild(delBtn);
        }

        listWrap.appendChild(row);
      }
    };

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = titleInput.value.trim();
      if (!title) {
        showToast('Введите название задачи');
        titleInput.focus();
        return;
      }
      addBtn.disabled = true;
      try {
        const res = await api(`/chats/${chatId}/tasks`, {
          method: 'POST',
          body: JSON.stringify({
            title,
            assignee_id: assigneeSelect.value || null,
            due_date: dueInput.value || null,
          }),
        });
        if (res?.task) tasks.unshift(res.task);
        titleInput.value = '';
        dueInput.value = '';
        assigneeSelect.value = '';
        renderList();
        titleInput.focus();
      } catch (err) {
        showToast(err?.message || 'Не удалось создать задачу');
      } finally {
        addBtn.disabled = false;
      }
    });

    const refresh = async () => {
      if (!view.isConnected) return;
      try {
        const latest = await api(`/chats/${chatId}/tasks`);
        tasks = Array.isArray(latest?.tasks) ? latest.tasks : [];
        if (view.isConnected) renderList();
      } catch {}
    };

    renderList();
    view.append(progressWrap, form, filtersRow, listWrap);
    body.appendChild(view);

    state.activeTasks = {
      chatId,
      isOpen: () => view.isConnected,
      refresh,
    };

    setTimeout(() => {
      if (view.isConnected) titleInput.focus();
    }, 30);
  });
}
