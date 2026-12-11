# Задача 25: Неблокирующая криптография и прямая SQL-пагинация

## Цель
Устранить блокировки event loop при массовой аутентификации и снизить потребление RAM за счет отказа от полной загрузки таблиц и файлов в память процесса.

## Подзадачи:
- [x] Перевести `hashPasswordAsync` и `verifyPasswordAsync` (`src/auth.ts`) с синхронного `crypto.pbkdf2Sync` на асинхронный `crypto.pbkdf2` в маршрутах `/register`, `/login` и `/2fa/disable` (синхронные хелперы сохранены для обратной совместимости)
- [x] Добавить cursor-based пагинацию (`before_id`, `after_id`) в `GET /chats/:chat_id/messages` (`src/chat.ts`)
- [x] Добавить прямые параметризованные SQL-запросы PostgreSQL для истории сообщений (`queryChatMessagesFromDb`, cursor `before_id`/`after_id`) и журнала аудита (`queryAuditLogFromDb`) в `src/db/repository.ts`, `src/chat.ts` и `src/users.ts` с сохранением `$0` in-memory/SQLite fallback
- [x] Не дублировать бинарные буферы файлов в `db.files` в RAM, когда активен внешний драйвер хранения (`KRUG_STORAGE_DRIVER=fs|object`), с поддержкой чтения шифротекста при экспорте бэкапов (`src/files.ts`, `src/backup.ts`)
- [x] Добавить тесты на параллельный вход/регистрацию пользователей и cursor-пагинацию переписок (`tests/block5.test.ts`, `tests/block9.test.ts`)

## Статус: ВЫПОЛНЕНО (Блоки 5 и 9)
