# Архитектура и рекомендации по развитию KRUG

## 1. Архитектурный обзор

KRUG — модульный монолит. Express 5 обслуживает REST (OpenAPI 3.1) и GraphQL API, статический PWA-клиент, WebSocket (с SSE fallback) и сигналинг WebRTC. Android-приложение — отдельная защищённая WebView-оболочка. Frontend написан на нативных ES2022-модулях без отдельной сборки.

| Слой | Реализация | Границы и замечания |
|---|---|---|
| HTTP и realtime | `server.ts`, `src/ws.ts`, `src/calls.ts` | Replay-буфер `seq`, backpressure и WebRTC-сигналинг; Redis синхронизирует реплики через Pub/Sub |
| Доступ и безопасность | `src/auth.ts`, `src/rbac.ts`, `src/validation.ts` | Fail-closed сессии, одноразовые realtime-тикеты, CSRF, TOTP, rate limits и гранулярный RBAC |
| Доменные маршруты | `src/chat.ts`, `src/messageRoutes.ts`, `src/polls.ts`, `src/tasks.ts`, `src/workspaces.ts`, `src/scheduledMessages.ts` | Все доменные записи проходят через репозитории PostgreSQL при активной БД с явным fallback в RAM без БД |
| Локальный режим и бэкапы | `src/store.ts`, `src/backup.ts`, `src/storage.ts`, `src/cryptoKeys.ts` | Автономный `$0`-режим (`node:sqlite` + шифруемые `AES-256-GCM` снимки с `sealed_secrets`) |
| PostgreSQL (22 таблицы) | `src/db/schema.ts`, `src/db/migrate.ts`, `src/db/repository.ts`, `src/db/taskRepository.ts`, `src/db/workspaceRepository.ts`, `src/db/scheduledRepository.ts`, `src/db/backupRestore.ts` | Параметризованные запросы, 10 миграций (`0001`–`0010`), `FOR UPDATE SKIP LOCKED` для отложенных сообщений и транзакционное восстановление |
| Клиент | `frontend/` | ES2022-модули без bundler; ESLint проверяет размер файлов, циклы и синхронность precache в `sw.js` |
| Android | `android/` | WebView со строгими проверками origin/TLS, резервными зеркалами, файловым мостом и `RECORD_AUDIO` |

## 2. Подтверждённые сильные стороны

- Полный цикл PostgreSQL-персистентности (22 таблицы) и транзакционного восстановления бэкапов при сохранении автономного режима без внешних БД.
- Защита на всех уровнях: `PBKDF2-HMAC-SHA256`, `AES-256-GCM` для файлов и снимков с ротацией ключей, SSRF-фильтрация (IPv4/IPv6/hex-mapped IPv4), AST-валидация GraphQL, `HttpOnly` cookie и WebView origin/TLS-изоляция.
- Вторичные O(1)-индексы в памяти, измеренные бенчмарки (`docs/BENCHMARKS.md`), `seq`-восстановление после обрыва сети и защита от backpressure.
- Автоматизированный CI (verify, PostgreSQL integration на одноразовой БД, Playwright E2E, Docker) и публикация Android APK.

## 3. Актуальный технический долг и зоны роста

- **Декомпозиция крупных серверных модулей:** вынести крупные доменные блоки из `src/db/repository.ts` (~2590 строк), `src/auth.ts` (~1350), `src/files.ts` (~1150), `src/store.ts` (~1080), `src/backup.ts` (~1070), `src/chat.ts` (~1000) и `src/ws.ts` (~950) в компактные подмодули.
- **Наблюдаемость и эксплуатация:** добавить распределённую трассировку (OpenTelemetry), готовые алерты/дашборды поверх `/metrics/prometheus` и регулярные failover/нагрузочные прогоны для PostgreSQL + Redis.
- **WebRTC и мобильный опыт:** интеграция управляемого TURN-сервера и адаптивного битрейта для сложных сетей, расширенные нативные возможности и офлайн-очередь в Android-клиенте.
- **Командная работа и приватность:** развиваемый каталог ботов, база знаний внутри workspaces и сквозное шифрование (E2EE) для приватных диалогов.

Подробные этапы дальнейшего развития зафиксированы в [KRUG_ROADMAP.md](../KRUG_ROADMAP.md) и сводном статусе [tasks/REPORT.md](../tasks/REPORT.md).
