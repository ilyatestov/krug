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

## Следующий этап развития и оптимизации (Задачи 25–29)

- `task_25_async_auth_and_sql_pagination.md` — Неблокирующая криптография (`pbkdf2`/`scrypt`) и прямая SQL-пагинация без полной загрузки в RAM
- `task_26_realtime_reliability_and_queues.md` — Reconnect Redis, WS heartbeat, RFC 8291 Web Push и очереди доставки вебхуков/почты
- `task_27_security_hardening_and_media.md` — Magic bytes для файлов, потоковое шифрование, валидация продакшн-секретов и OAuth UX
- `task_28_frontend_architecture_and_ux.md` — Модуляризация фронтенда, виртуализация сообщений, Markdown, pin/forward/mute и офлайн-очередь
- `task_29_observability_and_dx.md` — Prometheus-метрики, OpenAPI 3.1, `package-lock.json` и расширенный CI/CD с Playwright и Docker
