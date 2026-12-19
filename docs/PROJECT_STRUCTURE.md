# Структура проекта

KRUG — модульный монолит на Express 5 и TypeScript с отдельным статическим PWA-клиентом и Android WebView-оболочкой. Сервер и клиент не требуют frontend bundler.

## Верхний уровень

| Путь | Назначение |
|---|---|
| `server.ts` | Сборка Express-приложения, middleware, маршруты, HTTP/WS и graceful shutdown |
| `src/` | Серверные маршруты, бизнес-логика, безопасность, интеграции и persistence |
| `src/db/` | Drizzle-схема, подключение PostgreSQL, миграции и репозиторий |
| `frontend/` | PWA: HTML, CSS, ES modules, Service Worker и manifest |
| `android/` | Android WebView-клиент, ресурсы и Gradle-конфигурация |
| `tests/` | Node.js unit/integration/security/performance и Playwright E2E |
| `docs/` | Пользовательская, административная и техническая документация, OpenAPI |
| `tasks/` | План отдельных задач и сводный журнал работ |
| `scripts/` | Дополнительные проверки, используемые командами npm |
| `.github/workflows/` | CI и сборка/публикация Android APK |
| `Dockerfile`, `docker-compose.yml` | Контейнеризация |
| `KRUG_ROADMAP.md` | Приоритеты и критерии дальнейшего развития |
| `walkthrough.md` | Исторический отчёт security review; не является текущей спецификацией |

## Серверные модули

| Область | Основные файлы |
|---|---|
| Запуск и HTTP | `server.ts` |
| Аутентификация и сессии | `src/auth.ts`, `src/validation.ts`, `src/rbac.ts` |
| Чаты и сообщения | `src/chat.ts`, `src/chatService.ts`, `src/messageRoutes.ts`, `src/discoveryRoutes.ts` |
| Задачи и пространства | `src/tasks.ts`, `src/workspaces.ts` |
| Realtime | `src/ws.ts`, `src/redis.ts` |
| Файлы и криптография | `src/files.ts`, `src/storage.ts`, `src/cryptoKeys.ts`, `src/backup.ts` |
| База данных | `src/db/index.ts`, `src/db/schema.ts`, `src/db/migrate.ts`, `src/db/repository.ts` |
| Интеграции и уведомления | `src/oauth.ts`, `src/push.ts`, `src/mailer.ts`, `src/webhooks.ts`, `src/lib/` |
| Служебные функции | `src/cache.ts`, `src/logging.ts`, `src/proxy.ts`, `src/linkPreview.ts`, `src/graphql.ts`, `src/scheduledMessages.ts` |

## Клиентские модули

Клиент загружается как нативные ES modules из `frontend/index.html`.

- **Точка сборки UI:** `app.js`, `state.js`, `ui.js`, `icons.js`.
- **Чаты и сообщения:** `chat-header.js`, `chat-list.js`, `feed.js`, `message-window.js`, `message-item.js`, `composer.js`.
- **Форматирование:** `format.js`, `format-chats.js`, `format-markdown.js`, `format-storage.js`.
- **Диалоги:** `modals.js` и каталог `modals/` с предметными модулями.
- **Транспорт и offline:** `api.js`, `realtime.js`, `realtime-events.js`, `offline.js`.
- **PWA и медиа:** `pwa.js`, `sw.js`, `manifest.json`, `voice.js`, `lightbox.js`, `polls.js`.

## Что не является исходниками

- `node_modules/`, `coverage/`, `test-results/`, `playwright-report/`, `data/` и `logs/` — генерируемые или runtime-каталоги; они не должны попадать в Git.
- `android/**/build/`, `android/.gradle/` и `android/local.properties` — локальные артефакты Android build.
- `package-lock.json` — обязательный lockfile npm; его нельзя удалять или редактировать вручную без последующей проверки `npm ci`.

## Правило удаления и перемещения

Отсутствие прямого импорта не доказывает, что файл не используется. До удаления проверьте статические и динамические импорты, регистрации маршрутов, HTML-ссылки, Service Worker precache, manifest, Android manifest/resources, Docker build context, GitHub Actions, тесты и ссылки в документации. После перемещения обновите все ссылки и запустите полный CI.
