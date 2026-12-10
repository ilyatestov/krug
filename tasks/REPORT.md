# Сводный отчет о состоянии задач проекта «Круг»

## 1. Базовая функциональность и тесты (Задачи 01–20)

Основной сервер (`server.ts`, `src/*`), PWA-клиент (`frontend/*`), API-контракты, базовая безопасность, кэширование и снимки бэкапов реализованы и проверяются наборами `tests/unit.test.ts`, `tests/krug.test.ts`, `tests/perf.test.ts` и `tsc --noEmit`.

## 2. Статус инфраструктурного этапа (Задачи 21–24)

1. **Задача 21 (БД и миграции)**: схема Drizzle ORM (`src/db/schema.ts`), ленивый пул `pg` (`src/db/index.ts`), репозиторий и миграции (`src/db/repository.ts`, `src/db/migrate.ts`) реализованы и включаются только при наличии `SQL_*` переменных окружения. Персистентность на живом бесплатном деплое и работа без платной внешней БД требуют отдельной проверки и доработки (авто-восстановление бэкапа / локальная файловая/SQLite-персистентность — Блок 2).
2. **Задача 22 (Redis и хранилище файлов)**: опциональный TCP RESP2-клиент Redis (`src/redis.ts`), распределенный rate limiter и Pub/Sub шина (`src/ws.ts`), а также файловый storage-драйвер (`src/storage.ts`) работают при заданных env с fallback в память. Проверено локальными мок-тестами (`tests/tasks21_24.test.ts`), без реального Redis-кластера в прод-среде.
3. **Задача 23 (OAuth 2.0 / OIDC, Web Push и оповещения)**: маршруты Firebase/GitHub/OIDC (`src/oauth.ts`), VAPID Web Push (`src/push.ts`, `frontend/sw.js`), SMTP (`src/mailer.ts`) и форматирование вебхуков для Slack/Telegram (`src/webhooks.ts`) реализованы. Сохранение VAPID-ключей между рестартами и адаптация входа под Android WebView планируются в следующих блоках.
4. **Задача 24 (CI/CD и контейнеризация)**: добавлены `Dockerfile`, `docker-compose.yml`, `.github/workflows/ci.yml`, `.github/dependabot.yml`, `package-lock.json` и скрипт `npm run test:coverage`.
   - Прогон Playwright E2E (`tests/e2e/krug.e2e.spec.ts`) в CI требует установки `@playwright/test` или очистки неиспользуемой конфигурации (запланировано в Блоке 5).
   - Зеленый статус GitHub Actions CI на `main` подтверждается после пуша `package-lock.json` и синхронизации workflow.

## 3. Запланированный бэклог (Задачи 25–29)

- `tasks/task_25_async_auth_and_sql_pagination.md` — Асинхронная криптография и прямая SQL-пагинация
- `tasks/task_26_realtime_reliability_and_queues.md` — Reconnect Redis, WS heartbeat, RFC 8291 Push и очереди доставки
- `tasks/task_27_security_hardening_and_media.md` — Magic bytes, контроль секретов в production и OAuth UX
- `tasks/task_28_frontend_architecture_and_ux.md` — Модульный фронтенд, виртуализация ленты, Markdown и UX мессенджера
- `tasks/task_29_observability_and_dx.md` — Prometheus-метрики, OpenAPI 3.1 и доработка CI/CD
