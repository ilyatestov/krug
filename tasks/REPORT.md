# Сводный отчет о состоянии задач проекта «Круг»

## 1. Базовая функциональность и тесты (Задачи 01–20)

Основной сервер (`server.ts`, `src/*`), PWA-клиент (`frontend/*`), API-контракты, базовая безопасность, кэширование и снимки бэкапов реализованы и проверяются наборами `tests/unit.test.ts`, `tests/krug.test.ts`, `tests/perf.test.ts`, `tests/block2.test.ts` и `tsc --noEmit`.

## 2. Статус инфраструктурного этапа (Задачи 21–24) и бесплатной персистентности

1. **Бесплатная персистентность без внешней БД (Блок 2 — реализовано)**:
   - Встроенная локальная персистентность работает при `$0` стоимости без PostgreSQL/Cloud SQL/Redis: снимки состояния сохраняются через `node:sqlite` (`./data/krug.sqlite`) и атомарные JSON-снимки (`./data/backups/krug-auto-latest.json`), а при старте сервера автоматически восстанавливаются функцией `restoreLatestBackupIfEmpty()` (управляется `KRUG_AUTO_RESTORE`, по умолчанию включено вне тестового прогона).
   - Ключ шифрования файлов (`data/encryption.key`, права `0600`) и VAPID-ключи Web Push (`data/vapid.json`, права `0600`) генерируются один раз и сохраняются между перезапусками; в `NODE_ENV=production` без `KRUG_FILE_ENCRYPTION_KEY` сервер завершается с ошибкой (fail-fast).
2. **Опциональный PostgreSQL (Задача 21)**: схема Drizzle ORM (`src/db/schema.ts`), ленивый пул `pg` (`src/db/index.ts`), репозиторий и миграции (`src/db/repository.ts`, `src/db/migrate.ts`) включаются только при наличии `SQL_*` переменных окружения и не обязательны для работы «Круга». Внешняя платная БД/Cloud SQL в бесплатной конфигурации не используется.
3. **Задача 22 (Redis и хранилище файлов)**: опциональный TCP RESP2-клиент Redis (`src/redis.ts`), распределенный rate limiter и Pub/Sub шина (`src/ws.ts`), а также файловый storage-драйвер (`src/storage.ts`, каталог по умолчанию `./data/objects`) работают при заданных env с fallback в память.
4. **Задача 23 (OAuth 2.0 / OIDC, Web Push и оповещения)**: маршруты Firebase/GitHub/OIDC (`src/oauth.ts`), VAPID Web Push (`src/push.ts`, `frontend/sw.js`), SMTP (`src/mailer.ts`) и форматирование вебхуков для Slack/Telegram (`src/webhooks.ts`) реализованы. Основной путь авторизации — логин/пароль + TOTP 2FA.
5. **Безопасность, WebSocket и GraphQL (Блок 2 — реализовано)**:
   - CORS без `KRUG_ALLOWED_ORIGINS` разрешает `credentials` только для same-origin и не отражает чужие `Origin`.
   - `trust proxy` включается исключительно через `KRUG_TRUST_PROXY`.
   - `/auth/claim-admin` без `KRUG_ADMIN_PASSWORD` разрешен только первому пользователю при инициализации с записью предупреждения в лог безопасности.
   - В `src/ws.ts` добавлены лимит `maxPayload` (64 КБ), проверка `Origin` на handshake и серверный heartbeat `ping/pong` каждые 30 с; в `frontend/app.js` добавлен экспоненциальный reconnect (`500 мс * 2^n`, до 30 с).
   - `sendMessage` в `src/graphql.ts` использует общий код `createChatMessage()` с REST (лимит 4000 символов, уведомления, push, `enrichMessage`).
6. **Задача 24 (CI/CD и контейнеризация)**: добавлены `Dockerfile`, `docker-compose.yml`, `.github/workflows/ci.yml`, `.github/dependabot.yml`, `package-lock.json` и `npm run test:coverage`.

## 3. Запланированный бэклог (Задачи 25–29)

- `tasks/task_25_async_auth_and_sql_pagination.md` — Асинхронная криптография и прямая SQL-пагинация
- `tasks/task_26_realtime_reliability_and_queues.md` — Reconnect Redis, WS heartbeat, RFC 8291 Push и очереди доставки
- `tasks/task_27_security_hardening_and_media.md` — Magic bytes, контроль секретов в production и OAuth UX
- `tasks/task_28_frontend_architecture_and_ux.md` — Модульный фронтенд, виртуализация ленты, Markdown и UX мессенджера
- `tasks/task_29_observability_and_dx.md` — Prometheus-метрики, OpenAPI 3.1 и доработка CI/CD
