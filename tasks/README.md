# Задачи по развитию проекта "Круг"

## Завершенные этапы (Задачи 01–24)

Базовые и инфраструктурные задачи `01`–`24` полностью реализованы, покрыты автотестами и проверены (подробнее см. [REPORT.md](REPORT.md)):

- `01`–`05`: API эндпоинты, базовая безопасность, оптимизация, функциональность, UI/UX — **выполнено**
- `06`–`10`: Документация, PWA, веб-интерфейс, тестирование, мониторинг — **выполнено**
- `11`–`15`: Модульность, расширенная безопасность, REST/GraphQL/Webhooks, пользователи, чаты — **выполнено**
- `16`–`20`: Сообщения, шифрованная файловая система, логи, гибридный кэш, подготовка к деплою — **выполнено**
- `21`: Постоянная реляционная СУБД (Cloud SQL PostgreSQL + Drizzle ORM + миграции + GIN FTS) — **выполнено**
- `22`: Распределенный кэш, rate limiting и WebSocket Pub/Sub на Redis (`src/redis.ts`) + `src/storage.ts` — **выполнено**
- `23`: OAuth 2.0 / OIDC / Firebase Google Sign-In, Web Push VAPID, SMTP и Slack/Telegram вебхуки — **выполнено**
- `24`: `Dockerfile`, `docker-compose.yml`, GitHub Actions CI, Dependabot, Playwright E2E и coverage — **выполнено**

## Завершенный этап развития и оптимизации (Задачи 25–29)

Задачи `25`–`29` также полностью реализованы, покрыты автотестами (`tests/block5.test.ts`–`tests/block9.test.ts`) и проверены:

- `task_25_async_auth_and_sql_pagination.md` — Неблокирующая криптография (`pbkdf2`) и прямая SQL-пагинация PostgreSQL (`before_id`/`after_id`, `queryChatMessagesFromDb`, `queryAuditLogFromDb`) — **выполнено**
- `task_26_realtime_reliability_and_queues.md` — Reconnect Redis, WS heartbeat, RFC 8291 Web Push, общий Redis lookup сессий и очереди ретраев вебхуков/SMTP — **выполнено**
- `task_27_security_hardening_and_media.md` — Magic bytes, потоковое disk-backed шифрование и расшифровка, кольцо ключей и ротация (`POST /files/rotate-keys`), квоты, retention и OAuth UX — **выполнено**
- `task_28_frontend_architecture_and_ux.md` — Нативные ES-модули (`api.js`, `format.js`, `ui.js`, `app.js`), оконная виртуализация сообщений, Markdown, pin/forward/mute и офлайн-очередь PWA — **выполнено**
- `task_29_observability_and_dx.md` — Prometheus-метрики (`/metrics/prometheus`), OpenAPI 3.1 (`/openapi.yaml`, `/api/docs`), `package-lock.json` и CI с Playwright и Docker — **выполнено**
