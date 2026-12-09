(() => {
  const API = "";
  let token = localStorage.getItem("krug_token") || "";
  let currentUser = null;
  let currentChatId = null;
  let chats = [];
  let ws = null;
  let activePanel = null;

  const $ = (id) => document.getElementById(id);
  const authSection = $("auth");
  const appEl = $("app");
  const chatlistEl = $("chatlist");
  const messagesEl = $("messages");
  const composerForm = $("composer");
  const msgInput = $("msgInput");
  const uInput = $("u");
  const pInput = $("p");
  const authErr = $("authErr");
  const loginBtn = $("loginBtn");
  const regBtn = $("regBtn");
  const logoutBtn = $("logoutBtn");
  const themeBtn = $("themeBtn");
  const newChatBtn = $("newChatBtn");
  const notifBtn = $("notifBtn");
  const notifCountEl = $("notifCount");
  const profileBtn = $("profileBtn");

  // Theme initialization
  const savedTheme = localStorage.getItem("krug_theme") || "light";
  document.documentElement.setAttribute("data-theme", savedTheme);

  async function api(path, options = {}) {
    const headers = Object.assign({ "Content-Type": "application/json" }, options.headers || {});
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const res = await fetch(`${API}${path}`, Object.assign({}, options, { headers }));
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      if (res.status === 401 && token && !path.startsWith("/auth/login")) {
        clearSession();
      }
      const msg = (data && (data.detail || data.error || data.message)) || `Ошибка ${res.status}`;
      throw new Error(msg);
    }
    return data;
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str == null ? "" : String(str);
    return div.innerHTML;
  }

  function formatTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  }

  function clearSession() {
    token = "";
    currentUser = null;
    currentChatId = null;
    chats = [];
    localStorage.removeItem("krug_token");
    if (ws) {
      try { ws.close(); } catch {}
      ws = null;
    }
    closePanel();
    appEl.style.display = "none";
    authSection.style.display = "block";
    logoutBtn.classList.add("hidden");
    chatlistEl.innerHTML = "";
    messagesEl.innerHTML = "";
  }

  function showApp() {
    authSection.style.display = "none";
    appEl.style.display = "flex";
    logoutBtn.classList.remove("hidden");
  }

  function connectWs() {
    if (!token) return;
    if (ws) {
      try { ws.close(); } catch {}
    }
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(token)}`);
    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.event === "new_message") {
          if (msg.chat_id === currentChatId && msg.message) {
            appendMessage(msg.message);
          }
          loadChats();
          loadNotifications();
        }
      } catch {}
    };
    ws.onclose = () => {
      ws = null;
    };
  }

  async function initSession() {
    try {
      currentUser = await api("/auth/me");
      if (currentUser.theme && (currentUser.theme === "light" || currentUser.theme === "dark")) {
        document.documentElement.setAttribute("data-theme", currentUser.theme);
        localStorage.setItem("krug_theme", currentUser.theme);
      }
      showApp();
      connectWs();
      await Promise.all([loadChats(), loadNotifications()]);
    } catch {
      clearSession();
    }
  }

  async function handleAuth(isRegister) {
    authErr.textContent = "";
    const username = uInput.value.trim();
    const password = pInput.value;
    if (!username || !password) {
      authErr.textContent = "Введите имя пользователя и пароль";
      return;
    }
    try {
      if (isRegister) {
        await api("/auth/register", {
          method: "POST",
          body: JSON.stringify({ username, password }),
        });
      }
      const data = await api("/auth/login", {
        method: "POST",
        body: JSON.stringify({ username, password }),
      });
      token = data.token;
      currentUser = data.user;
      localStorage.setItem("krug_token", token);
      pInput.value = "";
      await initSession();
    } catch (err) {
      authErr.textContent = err.message;
    }
  }

  async function loadChats() {
    try {
      const data = await api("/chats/");
      chats = data.items || [];
      renderChatList();
      if (!currentChatId && chats.length > 0) {
        selectChat(chats[0].chat.id);
      }
    } catch {}
  }

  function renderChatList() {
    chatlistEl.innerHTML = "";
    if (chats.length === 0) {
      const empty = document.createElement("div");
      empty.className = "chat-item";
      empty.textContent = "Нет чатов. Нажмите «+ Чат».";
      chatlistEl.appendChild(empty);
      return;
    }
    for (const item of chats) {
      const c = item.chat;
      const div = document.createElement("div");
      div.className = "chat-item" + (c.id === currentChatId ? " active" : "");
      div.innerHTML = `<div><b>${escapeHtml(c.title || `Чат #${c.id}`)}</b></div>` +
        `<div style="font-size:.75rem;color:var(--muted)">${escapeHtml(c.kind)} · участников: ${item.member_count || 1}</div>`;
      div.addEventListener("click", () => selectChat(c.id));
      chatlistEl.appendChild(div);
    }
  }

  async function selectChat(chatId) {
    currentChatId = chatId;
    renderChatList();
    await loadMessages(chatId);
  }

  async function loadMessages(chatId) {
    try {
      const rows = await api(`/chats/${chatId}/messages?order=asc&per_page=100`);
      messagesEl.innerHTML = "";
      for (const m of rows) {
        appendMessage(m);
      }
      messagesEl.scrollTop = messagesEl.scrollHeight;
    } catch (err) {
      messagesEl.innerHTML = `<div style="color:var(--muted)">${escapeHtml(err.message)}</div>`;
    }
  }

  function appendMessage(m) {
    if (document.querySelector(`[data-msg-id="${m.id}"]`)) return;
    const isMe = currentUser && m.sender_id === currentUser.id;
    const div = document.createElement("div");
    div.className = "msg" + (isMe ? " me" : "");
    div.setAttribute("data-msg-id", String(m.id));
    const author = isMe ? "Вы" : (m.sender_username || `Пользователь #${m.sender_id}`);
    div.innerHTML = `<div>${escapeHtml(m.body)}</div>` +
      `<div class="meta">${escapeHtml(author)} · ${escapeHtml(formatTime(m.created_at))}</div>`;
    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  async function loadNotifications() {
    try {
      const data = await api("/users/me/notifications?unread_only=0&limit=20");
      const unread = data.unread || 0;
      notifCountEl.textContent = String(unread);
      if (unread > 0) {
        notifCountEl.classList.remove("hidden");
      } else {
        notifCountEl.classList.add("hidden");
      }
      return data.notifications || [];
    } catch {
      return [];
    }
  }

  function closePanel() {
    if (activePanel) {
      activePanel.remove();
      activePanel = null;
    }
  }

  function openPanel(title, buildContent) {
    closePanel();
    const panel = document.createElement("div");
    panel.style.cssText = "position:fixed;right:1rem;bottom:3.6rem;width:min(340px,92vw);background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:1rem;box-shadow:0 8px 24px rgba(0,0,0,.18);z-index:50";
    const header = document.createElement("div");
    header.style.cssText = "display:flex;justify-content:space-between;align-items:center;margin-bottom:.6rem";
    header.innerHTML = `<b>${escapeHtml(title)}</b>`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "✕";
    closeBtn.style.cssText = "background:transparent;color:var(--muted);padding:.2rem .4rem";
    closeBtn.addEventListener("click", closePanel);
    header.appendChild(closeBtn);
    panel.appendChild(header);
    buildContent(panel);
    document.body.appendChild(panel);
    activePanel = panel;
  }

  // Event listeners
  loginBtn.addEventListener("click", () => handleAuth(false));
  regBtn.addEventListener("click", () => handleAuth(true));
  pInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleAuth(false);
    }
  });

  logoutBtn.addEventListener("click", async () => {
    try { await api("/auth/logout", { method: "POST" }); } catch {}
    clearSession();
  });

  themeBtn.addEventListener("click", async () => {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("krug_theme", next);
    if (token) {
      try {
        await api("/users/me/theme", { method: "PUT", body: JSON.stringify({ theme: next }) });
      } catch {}
    }
  });

  composerForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = msgInput.value.trim();
    if (!body || !currentChatId) return;
    msgInput.value = "";
    try {
      const msg = await api(`/chats/${currentChatId}/messages`, {
        method: "POST",
        body: JSON.stringify({ body }),
      });
      appendMessage(msg);
      loadChats();
    } catch (err) {
      msgInput.value = body;
      openPanel("Ошибка", (p) => {
        const txt = document.createElement("p");
        txt.style.color = "#e74c3c";
        txt.textContent = err.message;
        p.appendChild(txt);
      });
    }
  });

  newChatBtn.addEventListener("click", () => {
    openPanel("Новый чат", (panel) => {
      const titleInput = document.createElement("input");
      titleInput.placeholder = "Название чата";
      titleInput.style.marginBottom = ".5rem";
      const errP = document.createElement("p");
      errP.style.cssText = "color:#e74c3c;font-size:.85rem;margin:.3rem 0";
      const createBtn = document.createElement("button");
      createBtn.type = "button";
      createBtn.textContent = "Создать";
      createBtn.addEventListener("click", async () => {
        const title = titleInput.value.trim();
        if (!title) {
          errP.textContent = "Укажите название чата";
          return;
        }
        try {
          const created = await api("/chats/", {
            method: "POST",
            body: JSON.stringify({ kind: "group", title }),
          });
          closePanel();
          await loadChats();
          selectChat(created.id);
        } catch (err) {
          errP.textContent = err.message;
        }
      });
      panel.appendChild(titleInput);
      panel.appendChild(errP);
      panel.appendChild(createBtn);
      titleInput.focus();
    });
  });

  notifBtn.addEventListener("click", async () => {
    const items = await loadNotifications();
    openPanel("Уведомления", (panel) => {
      if (items.length === 0) {
        const empty = document.createElement("div");
        empty.style.color = "var(--muted)";
        empty.textContent = "Нет уведомлений";
        panel.appendChild(empty);
      } else {
        const list = document.createElement("div");
        list.style.cssText = "max-height:220px;overflow-y:auto;display:flex;flex-direction:column;gap:.4rem;margin-bottom:.6rem";
        for (const n of items) {
          const row = document.createElement("div");
          row.style.cssText = "font-size:.85rem;padding:.35rem;border:1px solid var(--border);border-radius:6px";
          row.textContent = n.text;
          list.appendChild(row);
        }
        panel.appendChild(list);
        const markBtn = document.createElement("button");
        markBtn.type = "button";
        markBtn.textContent = "Прочитать все";
        markBtn.addEventListener("click", async () => {
          await api("/users/me/notifications/read", { method: "POST" });
          await loadNotifications();
          closePanel();
        });
        panel.appendChild(markBtn);
      }
    });
  });

  profileBtn.addEventListener("click", async () => {
    try {
      const me = await api("/auth/me");
      openPanel("Профиль", (panel) => {
        const info = document.createElement("div");
        info.style.cssText = "font-size:.85rem;color:var(--muted);margin-bottom:.6rem";
        info.textContent = `@${me.username} · роль: ${me.role}`;
        const nameInput = document.createElement("input");
        nameInput.placeholder = "Отображаемое имя";
        nameInput.value = me.display_name || "";
        nameInput.style.marginBottom = ".4rem";
        const bioInput = document.createElement("input");
        bioInput.placeholder = "О себе";
        bioInput.value = me.bio || "";
        bioInput.style.marginBottom = ".5rem";
        const statusP = document.createElement("div");
        statusP.style.cssText = "font-size:.8rem;margin-bottom:.4rem";
        const saveBtn = document.createElement("button");
        saveBtn.type = "button";
        saveBtn.textContent = "Сохранить";
        saveBtn.addEventListener("click", async () => {
          try {
            await api("/users/me/profile", {
              method: "PUT",
              body: JSON.stringify({
                display_name: nameInput.value.trim(),
                bio: bioInput.value.trim(),
              }),
            });
            statusP.style.color = "#2ecc71";
            statusP.textContent = "Сохранено";
          } catch (err) {
            statusP.style.color = "#e74c3c";
            statusP.textContent = err.message;
          }
        });
        panel.appendChild(info);
        panel.appendChild(nameInput);
        panel.appendChild(bioInput);
        panel.appendChild(statusP);
        panel.appendChild(saveBtn);
      });
    } catch {}
  });

  if (token) {
    initSession();
  }
})();
