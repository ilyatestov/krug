# Структура проекта

KRUG — модульный монолит на Express 5 и TypeScript с отдельным статическим PWA-клиентом и Android WebView-оболочкой. Сервер и клиент не требуют frontend bundler.

## Верхний уровень

| Путь | Назначение |
|---|---|
| `server.ts` | Сборка Express-приложения, middleware, маршруты, HTTP/WS и graceful shutdown |
| `src/` | Серверные маршруты, бизнес-логика, безопасность, интеграции и persistence |
| `src/db/` | Drizzle-схема (30 таблиц), подключение PostgreSQL, 16 версионированных миграций (`0001`–`0016`), репозитории и транзакционное восстановление |
| `frontend/` | PWA: HTML, CSS, ES2022-модули, иконки, Service Worker и manifest |
| `android/` | Android WebView-клиент, ресурсы и Gradle-конфигурация |
| `tests/` | Node.js unit/integration/PostgreSQL/security/performance и Playwright E2E |
| `docs/` | Пользовательская, административная и техническая документация, бенчмарки, OpenAPI 3.1 |
| `tasks/` | Краткий сводный статус проекта |
| `scripts/` | Дополнительные проверки frontend, используемые в `npm run lint` |
| `.github/workflows/` | CI (verify, PostgreSQL integration, E2E, Docker) и сборка Android APK |
| `Dockerfile`, `docker-compose.yml` | Контейнеризация |
| `KRUG_ROADMAP.md` | Перспективная дорожная карта развития |

## Серверные модули

| Область | Основные файлы |
|---|---|
| Запуск и HTTP | `server.ts`, `src/proxy.ts` |
| Аутентификация и доступ | `src/auth.ts`, `src/validation.ts`, `src/rbac.ts`, `src/users.ts` |
| Чаты, сообщения и поиск | `src/chat.ts`, `src/chatService.ts`, `src/messageRoutes.ts`, `src/discoveryRoutes.ts`, `src/polls.ts` |
| Задачи, пространства, отложенные | `src/tasks.ts`, `src/workspaces.ts`, `src/scheduledMessages.ts` |
| Realtime и звонки | `src/ws.ts`, `src/calls.ts`, `src/redis.ts` |
| Файлы и резервное копирование | `src/files.ts`, `src/storage.ts`, `src/cryptoKeys.ts`, `src/backup.ts`, `src/store.ts` |
| База данных (PostgreSQL) | `src/db/index.ts`, `src/db/schema.ts`, `src/db/migrate.ts`, `src/db/repository.ts`, `src/db/taskRepository.ts`, `src/db/workspaceRepository.ts`, `src/db/scheduledRepository.ts`, `src/db/backupRestore.ts`, `src/db/drizzle.config.ts` |
| Организации | `src/organizationPostgresRoutes.ts`, `src/organizations.ts`, `src/db/organizationRepository.ts` — PostgreSQL API при включённой БД; автономный in-memory fallback без PostgreSQL |
| Интеграции и уведомления | `src/oauth.ts`, `src/push.ts`, `src/mailer.ts`, `src/webhooks.ts`, `src/lib/` |
| Служебные функции | `src/cache.ts`, `src/logging.ts`, `src/linkPreview.ts`, `src/graphql.ts` |

## Клиентские модули

Клиент загружается как нативные ES modules из `frontend/index.html`.

- **Ядро и UI:** `app.js`, `state.js`, `auth-ui.js`, `ui.js`, `icons.js`.
- **Чаты и сообщения:** `chat-header.js`, `chat-list.js`, `feed.js`, `message-window.js`, `message-item.js`, `composer.js`.
- **Форматирование:** `format.js`, `format-chats.js`, `format-markdown.js`, `format-storage.js`.
- **Диалоги:** `modals.js` и каталог `modals/` (`admin-modals.js`, `avatars.js`, `chat-actions.js`, `chat-manage.js`, `media-modals.js`, `scheduled-modals.js`, `search-help.js`, `task-modals.js`, `thread-modals.js`, `user-modals.js`, `workspace-modals.js`).
- **Транспорт и offline:** `api.js`, `realtime.js`, `realtime-events.js`, `offline.js`.
- **PWA, медиа и звонки:** `pwa.js`, `sw.js`, `manifest.json`, `voice.js`, `lightbox.js`, `polls.js`, `calls.js`, `calls-ui.js`.

## Что не является исходниками

- `node_modules/`, `coverage/`, `test-results/`, `playwright-report/`, `dist/`, `data/` и `logs/` — генерируемые или runtime-каталоги (исключены в `.gitignore`).
- `android/**/build/`, `android/.gradle/` и `android/local.properties` — локальные артефакты Android build.
- `package-lock.json` — обязательный lockfile npm (проект не использует `bun.lock`).

## Правило удаления и перемещения

До удаления проверяйте статические и динамические импорты, маршруты, HTML-ссылки, Service Worker precache, manifest, Android-ресурсы, Docker build context, GitHub Actions, тесты и ссылки в документации.
