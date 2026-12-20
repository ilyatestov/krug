const CACHE_NAME = 'krug-shell-v22';
const SHELL_ASSETS = [
  '/',
  '/ui',
  '/index.html',
  '/styles.css',
  '/api.js',
  '/app.js',
  '/auth-ui.js',
  '/calls.js',
  '/calls-ui.js',
  '/chat-header.js',
  '/chat-list.js',
  '/composer.js',
  '/feed.js',
  '/format.js',
  '/format-chats.js',
  '/format-markdown.js',
  '/format-storage.js',
  '/icons.js',
  '/lightbox.js',
  '/message-item.js',
  '/message-window.js',
  '/modals.js',
  '/modals/admin-modals.js',
  '/modals/avatars.js',
  '/modals/chat-actions.js',
  '/modals/chat-manage.js',
  '/modals/media-modals.js',
  '/modals/scheduled-modals.js',
  '/modals/search-help.js',
  '/modals/task-modals.js',
  '/modals/thread-modals.js',
  '/modals/user-modals.js',
  '/modals/workspace-modals.js',
  '/offline.js',
  '/polls.js',
  '/pwa.js',
  '/realtime.js',
  '/realtime-events.js',
  '/state.js',
  '/ui.js',
  '/voice.js',
  '/manifest.json',
  '/favicon.ico',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-192.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
];

function isIconAsset(pathname) {
  return /\.(png|ico)$/i.test(pathname);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => {})
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!SHELL_ASSETS.includes(url.pathname)) return;

  if (isIconAsset(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        });
      })
    );
    return;
  }

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        const matched = await caches.match(req);
        if (matched) return matched;
        if (req.mode === 'navigate') {
          return (await caches.match('/')) || (await caches.match('/index.html'));
        }
        return Response.error();
      })
  );
});

self.addEventListener('push', (event) => {
  let data = { title: 'Круг', body: 'Новое сообщение', url: '/', tag: 'krug-msg' };
  try {
    if (event.data) {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        data = Object.assign(data, parsed);
      }
    }
  } catch {
    try {
      const txt = event.data ? event.data.text() : '';
      if (txt) data.body = txt;
    } catch {}
  }

  event.waitUntil(
    self.registration.showNotification(data.title || 'Круг', {
      body: data.body || '',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: data.tag || 'krug-msg',
      data: { url: data.url || '/' },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
