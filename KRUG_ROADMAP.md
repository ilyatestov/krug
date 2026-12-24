# KRUG ROADMAP — Перспективный план развития

**Репозиторий:** `https://github.com/ilyatestov/krug`  
**Текущий фундамент:** этапы безопасности, архитектуры, UX и функций P0 → P3-7 завершены; PostgreSQL-схема развивается миграциями до `0016`. Durable persistence и PostgreSQL HTTP API организаций и Wiki реализованы, включая резервное копирование и транзакционное восстановление Wiki. При этом организация не заменяет фактические ACL чатов и рабочих пространств, поэтому cross-domain tenant isolation остаётся отдельной задачей. Подробности — в [текущем статусе задач](tasks/REPORT.md) и [архитектурном обзоре](docs/ARCHITECTURE_AND_RECOMMENDATIONS.md).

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
- **База знаний (Wiki):** завершено — иерархические страницы и ревизии хранятся в PostgreSQL при активной БД (миграция `0016`, транзакционный репозиторий); HTTP routes используют authoritative storage и актуальные ACL, standalone сохраняет in-memory режим. Зашифрованные backup включают страницы и историю, restore проверяет дерево и восстанавливает обе таблицы атомарно. UI, поиск и Markdown/JSON export сохранены (`src/wiki.ts`, `src/db/wikiRepository.ts`, `frontend/modals/wiki-modals.js`).
- **Сквозное шифрование (E2EE):** завершено — добавлены опциональные E2EE-чаты с клиентскими ключами ECDH P-256 и шифрованием AES-GCM (`src/e2ee.ts`, `frontend/e2ee.js`), проверкой отпечатка безопасности, зашифрованной резервной копией по фразе восстановления (PBKDF2) и хранением только шифртекста на сервере (`frontend/modals/e2ee-modals.js`).
- **Организации — durable API реализован, cross-domain tenant isolation ещё требует проверки:** добавлены PostgreSQL-таблицы `organizations`, `organization_members`, `organization_workspaces`, `organization_audit` (миграция `0013`), транзакционный репозиторий и PostgreSQL router `src/organizationPostgresRoutes.ts`. При активной БД данные переживают перезапуск и синхронизируются между репликами; standalone режим сохраняет in-memory fallback `src/organizations.ts`. Уникальный индекс закрепляет правило «одно workspace — одна организация». Членство в организации не заменяет workspace membership и само по себе не даёт доступ к чатам, файлам или Wiki.

## Этап 3.2. Durable Wiki storage и backup/restore — завершено

- [x] Добавить PostgreSQL-схему и миграцию `0016_wiki_pages_revisions`.
- [x] Перевести PostgreSQL Wiki HTTP routes на транзакционный repository; standalone оставить на in-memory реализации.
- [x] Проверить актуальные workspace/chat/task ACL и fail-closed поведение при ошибках БД.
- [x] Включить Wiki pages/revisions в encrypted backup для PostgreSQL и standalone режимов.
- [x] Валидировать parent/workspace links, циклы, revision references и bounded history перед restore.
- [x] Восстанавливать Wiki pages и revisions в одной PostgreSQL-транзакции с сохранением serial sequence high-water marks.
- [x] Добавить PostgreSQL и standalone regression tests для cold replica, backup round-trip, rollback, corrupt snapshots и legacy backups.

**Статус:** durable Wiki storage и backup/restore завершены; cross-domain ACL audit для остальных связанных API остаётся отдельной задачей.

## Этап 3.1. Долговечность и API организаций — persistence завершён

- [x] Добавить PostgreSQL-схему и миграцию `0013_organizations` для organizations, organization_members, organization_workspaces и organization_audit.
- [x] Вынести чтение/запись организаций в транзакционный репозиторий с уникальными ограничениями, внешними ключами и bounded audit history.
- [x] Перевести HTTP API `/orgs` на PostgreSQL при активной БД; сохранить in-memory fallback для автономного режима.
- [x] Проверять системную роль и membership в БД внутри транзакций; сериализовать конфликтующие операции и запретить удаление owner membership до отдельной передачи владения.
- [x] Добавить PostgreSQL integration tests для CRUD, участников, workspace linking, квот, retention, pinned messages, аудита и tenant access.
- [ ] Провести полный cross-domain ACL audit для сообщений, файлов, Wiki и realtime: проверить все read/write/export/media endpoints, WebSocket/SSE fan-out и межрепликовые пути авторизации.
- [x] Добавить первые негативные PostgreSQL integration tests: членство в организации не даёт доступ к workspace/Wiki; членство в workspace не даёт доступ к сообщениям и файлам связанного чата.
- [ ] Расширить негативные тесты на остальные связанные API, включая media, search, exports, revisions и cross-workspace IDOR.
- [x] Реализовать отдельную транзакционную операцию передачи владения организацией; бывший владелец становится admin, новый — owner, изменения и audit фиксируются атомарно (PR #95).

**Статус:** durable persistence и API организаций готовы; передача владения реализована (PR #95) и покрыта repository- и HTTP route tests (PR #96). Cross-domain ACL audit продолжается: основные негативные сценарии для workspace, Wiki, chat messages, files, media и search присутствуют. Проблема realtime fan-out/inbound authorization при устаревшем межрепликовом chat membership cache исправлена и покрыта PostgreSQL regression tests (PR #97, merged). Аналогичный stale-cache риск в HTTP chat ACL и операциях изменения участников закрыт в PR #98 (merged) с PostgreSQL regression tests. Риск устаревших пригласительных ссылок в multi-replica режиме закрыт в PR #99 (merged): preview/join сверяются с authoritative PostgreSQL token lookup, а устаревшие и ротированные токены отклоняются. Риск stale chat-list cache после отзыва членства закрыт в PR #100 (merged): GET /chats строится по актуальным PostgreSQL membership IDs и не использует process-local response cache в authoritative mode; добавлен PostgreSQL regression test для межрепликового revoke. Cross-domain ACL audit продолжается; оставшиеся связанные endpoints требуют отдельной проверки.

## Этап 4. Опциональные AI-возможности (strictly opt-in)

Все функции ниже включаются **только явным решением администратора/пользователя**, отключены по умолчанию и строго соблюдают фактические ACL чатов и рабочих пространств. Перед реализацией provider adapter требуется согласовать [контракт обработки AI-данных](docs/AI_DATA_HANDLING.md):

- **Сводки обсуждений:** краткое резюме длинных тредов и пропущенных сообщений за день.
- **Семантический поиск:** поиск по смыслу по доступным сообщениям и страницам базы знаний с изоляцией прав.
- **Работа с голосом и языками:** расшифровка голосовых сообщений и перевод текстов по явному запросу пользователя.
