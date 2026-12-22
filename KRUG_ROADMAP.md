# KRUG ROADMAP — Перспективный план развития

**Репозиторий:** `https://github.com/ilyatestov/krug`  
**Текущий фундамент:** этапы безопасности, архитектуры, UX и функций P0 → P3-7 завершены; PostgreSQL включает 27 таблиц и миграции `0001`–`0013`. Durable persistence и PostgreSQL HTTP API организаций уже реализованы. При этом организация пока не заменяет фактические ACL чатов и рабочих пространств, поэтому cross-domain tenant isolation остаётся отдельной задачей. Подробности — в [текущем статусе задач](tasks/REPORT.md) и [архитектурном обзоре](docs/ARCHITECTURE_AND_RECOMMENDATIONS.md).

Ниже — приоритетные направления следующего цикла развития.

---

## Этап 1. Надёжность, наблюдаемость и масштабирование ✅

- **Декомпозиция крупных серверных модулей:** завершено — все 7 модулей (`src/db/repository.ts`, `src/auth.ts`, `src/files.ts`, `src/store.ts`, `src/backup.ts`, `src/chat.ts`, `src/ws.ts`) разбиты на компактные предметные подмодули с полным сохранением экспортов и безопасности.
- **Трассировка и мониторинг:** завершено — добавлена трассировка OpenTelemetry (`src/telemetry.ts`, W3C `traceparent`, HTTP/DB/WS спаны, экспорт OTLP/HTTP JSON), расширен `/metrics/prometheus` (p50/p95/p99, очереди SMTP/webhooks/scheduled, ошибки Pub/Sub и OTel) и добавлены конфигурации Prometheus/алертов и дашборд Grafana (`monitoring/`).
- **Отказоустойчивость и нагрузка:** завершено — добавлены таймауты переподключения Redis (`src/redis.ts`), набор тестов отказа/восстановления Redis и PostgreSQL (`tests/resilience_failover.test.ts`) и повторяемый нагрузочный скрипт `npm run test:load` (`scripts/load-check.ts`).
- **Полная верификация БД в CI:** настроено — в `.github/workflows/ci.yml` добавлены еженедельный запуск (`schedule`), проверка `npm run test:load` и строгий контроль отсутствия пропущенных тестов во всех 4 интеграционных наборах PostgreSQL (`chat_tasks`, `workspaces`, `scheduled_messages`, `backup_restore`).

## Этап 2. Полировка UX, Android-клиент и качество WebRTC ✅

- **WebRTC для сложных сетей:** завершено — добавлены TURN REST-учётные данные (`src/calls.ts`), профиль coturn (`monitoring/turn/turnserver.conf`, `docker-compose.yml`), адаптивный битрейт, мониторинг качества связи и устойчивый ICE restart (`frontend/calls-quality.js`).
- **Развитие Android-приложения:** завершено — добавлены опциональный транспорт FCM (`src/fcmPush.ts`, `KrugFcmHelper.java`), биометрическая разблокировка (`BiometricLockHelper.java`), офлайн-кэш WebView и медиа в Service Worker (`krug-media-v1`, `krug-shell-v25`), а также фоновая доотправка черновиков (`DraftSyncWorker.java`).
- **UX и доступность:** завершено — добавлены единый центр материалов пространства (`src/workspaceMedia.ts`), кросс-девайс синхронизация черновиков (`src/drafts.ts`, `frontend/draft-sync.js`), расширенные горячие клавиши и проверки доступности/регрессии в Playwright (`tests/e2e/krug.e2e.spec.ts`).

## Этап 3. Командная работа, автоматизация и E2EE — с оговоркой по организациям

- **Боты и расширяемость:** завершено — добавлены управляемый каталог ботов и встроенный помощник (`/help`, `/ping`, `/roll`, `/task`), песочница прав и лимиты по чатам (`src/bots.ts`, `/bots/incoming/:slug` с HMAC/Bearer-хешами), а также журнал доставок вебхуков с ручным повтором (`src/webhooks.ts`, `frontend/modals/bot-modals.js`).
- **База знаний (Wiki):** завершено — добавлены иерархические страницы внутри рабочих пространств с защитой от циклов, перекрёстными ссылками на чаты/задачи с проверкой ACL, историей ревизий и восстановлением, поиском и экспортом в Markdown/JSON (`src/wiki.ts`, `frontend/modals/wiki-modals.js`).
- **Сквозное шифрование (E2EE):** завершено — добавлены опциональные E2EE-чаты с клиентскими ключами ECDH P-256 и шифрованием AES-GCM (`src/e2ee.ts`, `frontend/e2ee.js`), проверкой отпечатка безопасности, зашифрованной резервной копией по фразе восстановления (PBKDF2) и хранением только шифртекста на сервере (`frontend/modals/e2ee-modals.js`).
- **Организации — durable API реализован, cross-domain tenant isolation ещё требует проверки:** добавлены PostgreSQL-таблицы `organizations`, `organization_members`, `organization_workspaces`, `organization_audit` (миграция `0013`), транзакционный репозиторий и PostgreSQL router `src/organizationPostgresRoutes.ts`. При активной БД данные переживают перезапуск и синхронизируются между репликами; standalone режим сохраняет in-memory fallback `src/organizations.ts`. Уникальный индекс закрепляет правило «одно workspace — одна организация». Членство в организации не заменяет workspace membership и само по себе не даёт доступ к чатам, файлам или Wiki.

## Этап 3.1. Долговечность и API организаций — persistence завершён

- [x] Добавить PostgreSQL-схему и миграцию `0013_organizations` для organizations, organization_members, organization_workspaces и organization_audit.
- [x] Вынести чтение/запись организаций в транзакционный репозиторий с уникальными ограничениями, внешними ключами и bounded audit history.
- [x] Перевести HTTP API `/orgs` на PostgreSQL при активной БД; сохранить in-memory fallback для автономного режима.
- [x] Проверять системную роль и membership в БД внутри транзакций; сериализовать конфликтующие операции и запретить удаление owner membership до отдельной передачи владения.
- [x] Добавить PostgreSQL integration tests для CRUD, участников, workspace linking, квот, retention, pinned messages, аудита и tenant access.
- [ ] Провести полный cross-domain ACL audit для сообщений, файлов и Wiki: проверить все read/write/export/media endpoints и межрепликовые пути авторизации.
- [x] Добавить первые негативные PostgreSQL integration tests: членство в организации не даёт доступ к workspace/Wiki; членство в workspace не даёт доступ к сообщениям и файлам связанного чата.
- [ ] Расширить негативные тесты на остальные связанные API, включая media, search, exports, revisions и cross-workspace IDOR.
- [ ] Спроектировать отдельную транзакционную операцию передачи владения организацией.

**Статус:** durable persistence и API организаций готовы. Начат cross-domain ACL audit; первые отрицательные сценарии для workspace, Wiki, chat messages и files добавлены, но полный аудит и покрытие всех связанных endpoints ещё не завершены.

## Этап 4. Опциональные AI-возможности (strictly opt-in)

Все функции ниже включаются **только явным решением администратора/пользователя**, отключены по умолчанию и строго соблюдают фактические ACL чатов и рабочих пространств. Перед реализацией provider adapter требуется согласовать [контракт обработки AI-данных](docs/AI_DATA_HANDLING.md):

- **Сводки обсуждений:** краткое резюме длинных тредов и пропущенных сообщений за день.
- **Семантический поиск:** поиск по смыслу по доступным сообщениям и страницам базы знаний с изоляцией прав.
- **Работа с голосом и языками:** расшифровка голосовых сообщений и перевод текстов по явному запросу пользователя.
