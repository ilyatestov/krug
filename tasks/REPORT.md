# Сводный статус проекта «Круг»

Все базовые и расширенные этапы разработки (**P0 → P3-7**) завершены. PostgreSQL-схема развивается миграциями до `0016`; организации и Wiki используют durable persistence и PostgreSQL HTTP API. Зашифрованные backup и транзакционное восстановление включают Wiki pages/revisions, а standalone режим сохраняет in-memory совместимость. OpenAPI 3.1 также актуален.

## Завершённые ключевые блоки

- **Безопасность и доступ:** fail-closed сессии и межрепликовый CSRF через Redis, одноразовые realtime-тикеты (`?ticket=`), шифруемые бэкапы `AES-256-GCM` (`sealed_secrets`), AST-валидация GraphQL, SSRF-защита (IPv4/IPv6), гранулярный RBAC и консоль активных сессий.
- **Данные и надёжность:** локальный `$0`-режим (`node:sqlite` + JSON-снимки) и полноценный режим PostgreSQL с транзакциями, `FOR UPDATE SKIP LOCKED` для диспетчера отложенных сообщений и атомарным `POST /admin/backup/restore`, включая Wiki pages/revisions.
- **Клиент, мобильный UX и коммуникации:** модульный ES2022-клиент (`<= 580` строк на файл), мягкое обновление PWA, мобильные touch-цели и доступность, голосовые сообщения (волна и скорость), фильтры поиска, треды, задачи, рабочие пространства, WebRTC-звонки и Android WebView-сборка в CI.

## Статус Wiki

- В PostgreSQL-режиме страницы и ревизии Wiki хранятся в `wiki_pages` и `wiki_revisions` (миграция `0016`); чтение, изменение, удаление, экспорт и восстановление ревизий используют durable repository.
- Backup экспортирует авторитетные PostgreSQL-данные либо standalone in-memory состояние; restore валидирует parent tree и revision references, затем восстанавливает Wiki в той же транзакции, что и остальные данные.
- Старые backup без Wiki-разделов остаются читаемыми; standalone Wiki сохраняет snapshot round-trip.
- CI покрывает холодную реплику, ACL связанных данных, отказ БД, backup/restore, rollback и некорректные циклические snapshot.

## Статус организаций и остаточные ограничения

- В PostgreSQL-режиме организации, членство, связи с workspace и аудит хранятся в PostgreSQL; HTTP API `/orgs` использует транзакционный router и repository.
- В standalone режиме без PostgreSQL сохраняется прежний in-memory fallback.
- Проверки прав выполняются по актуальным user/org membership данным внутри транзакций; workspace linking дополнительно требует workspace membership (кроме системного администратора).
- Членство в организации не заменяет workspace/chat ACL и само по себе не даёт доступ к сообщениям, файлам или Wiki.
- Cross-domain ACL audit продолжается: PostgreSQL regression tests проверяют изоляцию workspace/Wiki, chat messages, files, media, search, exports и revisions. В realtime-пути найденный межрепликовый риск WebSocket inbound authorization и chat fan-out исправлен в PR #97 (merged; authoritative PostgreSQL membership checks и regression tests). Аналогичный stale-cache риск в HTTP chat ACL и мутациях участников исправлен в PR #98 (merged): проверки доступа сверяются с PostgreSQL, а изменение роли больше не восстанавливает отозванное членство через upsert. Stale-cache риск в GET/POST /invites/:token закрыт в PR #99 (merged): preview/join используют authoritative PostgreSQL token lookup, устаревшие и ротированные токены отклоняются. Дополнительно stale chat-list cache после межрепликового отзыва членства закрыт в PR #100 (merged): GET /chats проверяет актуальный список membership IDs в PostgreSQL, отключает локальный response cache в authoritative mode и покрыт PostgreSQL regression test.
- Передача владения реализована отдельной транзакционной операцией: только текущий владелец может передать права существующему активному участнику; прежний владелец становится администратором, новый — владельцем, событие аудита записывается атомарно (PR #95). Repository-level и HTTP route tests проходят (PR #96).

См. [план hardening организаций](../KRUG_ROADMAP.md#этап-31-долговечность-и-api-организаций--persistence-завершён) и [AI data handling contract](../docs/AI_DATA_HANDLING.md).

## Проверка и дальнейшие шаги

- Локальные проверки выполняются через `npm run build`, `npm run lint` и `npm test`.
- Деструктивные интеграционные тесты PostgreSQL (`tests/db_*.integration.test.ts`) запускаются в CI на одноразовом сервисе `postgres:16`.
- Планы следующих этапов вынесены в [KRUG_ROADMAP.md](../KRUG_ROADMAP.md); технические рекомендации — в [docs/ARCHITECTURE_AND_RECOMMENDATIONS.md](../docs/ARCHITECTURE_AND_RECOMMENDATIONS.md). Архитектурный контракт обработки AI-данных — [docs/AI_DATA_HANDLING.md](../docs/AI_DATA_HANDLING.md).
