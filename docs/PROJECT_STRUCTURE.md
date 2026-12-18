# Карта проекта

| Путь | Назначение |
|---|---|
| `server.ts` | Точка входа HTTP-сервера, Express, WebSocket и shutdown |
| `src/` | Серверные API, бизнес-логика, безопасность, хранение и интеграции |
| `frontend/` | PWA-клиент на ES modules, CSS и Service Worker |
| `android/` | Android WebView-клиент и Gradle |
| `tests/` | Unit-, integration-, security-, performance- и E2E-тесты |
| `docs/` | Пользовательская и техническая документация |
| `tasks/` | Рабочие материалы и задачи |
| `.github/workflows/` | CI и сборка Android APK |
| `Dockerfile`, `docker-compose.yml` | Контейнеризация |
| `KRUG_ROADMAP.md` | Технический аудит и план работ |
| `walkthrough.md` | Исторический отчёт security review, не текущая спецификация |

## Серверные модули

- `auth.ts`, `validation.ts` — аутентификация, сессии, CSRF и проверка данных.
- `users.ts` — профили и административные операции.
- `chat.ts`, `chatService.ts`, `messageRoutes.ts`, `discoveryRoutes.ts`, `polls.ts` — чаты, сообщения, поиск, приглашения и опросы.
- `ws.ts` — WebSocket/SSE.
- `files.ts`, `storage.ts`, `cryptoKeys.ts` — вложения, хранение и ключи.
- `store.ts`, `backup.ts`, `db/` — состояние, резервные копии и PostgreSQL.
- `redis.ts`, `cache.ts` — кэширование и Redis.
- `oauth.ts`, `lib/` — внешняя аутентификация и Firebase Admin.
- `graphql.ts` — GraphQL endpoint.
- `proxy.ts`, `linkPreview.ts`, `webhooks.ts` — сетевые границы и исходящие запросы.
- `push.ts`, `mailer.ts`, `logging.ts` — уведомления, почта, аудит и метрики.

## Клиентские модули

- `index.html`, `styles.css` — разметка и оформление.
- `app.js` — основной контроллер приложения.
- `api.js`, `realtime.js` — HTTP API и события реального времени.
- `ui.js`, `icons.js`, `format.js` — общие UI- и вспомогательные функции.
- `modals.js`, `polls.js`, `voice.js` — модальные сценарии, опросы и голосовые сообщения.
- `pwa.js` — установка PWA, Safari-инструкция для iOS и регистрация Service Worker.
- `offline.js` — очередь сообщений при потере сети и повторная отправка после восстановления соединения.
- `chat-list.js` — отрисовка списка чатов, папок, статусов, черновиков и закрепления.
- `message-window.js` — окно сообщений, виртуализация истории, разделители дат/непрочитанного и кнопки навигации по истории.
- `sw.js`, `manifest.json`, иконки — PWA и офлайн-оболочка.

## Важное правило очистки

Отсутствие прямого импорта не доказывает, что файл не используется. Проверяйте динамические импорты, регистрации маршрутов, Service Worker assets, Android manifest/resources, Docker context, GitHub Actions, документационные ссылки и внешние URL. Удаляйте файл только после проверки всех типов ссылок и прохождения CI.
