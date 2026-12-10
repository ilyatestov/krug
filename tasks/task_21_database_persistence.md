# Задача 21: Постоянная СУБД (PostgreSQL / Cloud SQL) и миграции

## Цель
Перенести хранение пользователей, чатов, сообщений, файлов и аудита из памяти процесса (`src/store.ts`) в постоянную реляционную СУБД с пулами соединений и версионируемыми миграциями.

## Подзадачи:
- [x] Спроектировать схему таблиц (`src/db/schema.ts`: `users`, `sessions`, `chats`, `chat_members`, `messages`, `message_edits`, `reactions`, `files`, `notifications`, `push_subscriptions`, `user_groups`, `group_members`, `webhooks`, `webhook_deliveries`, `audit_log`, `schema_migrations`)
- [x] Подключить Cloud SQL PostgreSQL (`ai-studio-feb6ff05`, `europe-west2`) и настроить ленивый пул соединений с обработкой таймаутов (`src/db/index.ts`)
- [x] Реализовать репозиторий данных с параметризованными запросами и индексами, включая GIN-индекс `russian` для полнотекстового поиска (`src/db/repository.ts`)
- [x] Добавить систему версионируемых миграций и ленивую гидратацию при первом запросе (`src/db/migrate.ts`, `server.ts`)
- [x] Написать тесты схемы, изоляции, `upsertFirebaseUser` и сохранения состояния при перезапуске (`tests/tasks21_24.test.ts`)

## Статус: ВЫПОЛНЕНО
