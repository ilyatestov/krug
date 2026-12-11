# Задача 27: Усиление безопасности файлов, OAuth UX и управление секретами

## Цель
Закрыть потенциальные риски при загрузке медиафайлов, работе с ключами шифрования в продакшене и браузерном сценарии OAuth.

## Подзадачи:
- [x] Добавить проверку magic bytes (сигнатуры PNG, JPEG, GIF, WebP, PDF, ZIP и блокировка ELF/PE) в `src/files.ts` и отдавать файлы с заголовками `ETag` / `Cache-Control: private, max-age=300` (поддержка `304 Not Modified`)
- [x] Заменить `multer.memoryStorage()` на потоковую disk-backed загрузку/шифрование и реализовать ротацию ключей шифрования файлов (`KRUG_FILE_ENCRYPTION_KEYS`, `KRUG_FILE_ENCRYPTION_KEY_ID`, `POST /files/rotate-keys`, потоковая расшифровка для `fs` > 512 КБ)
- [x] Добавить управление строгой проверкой `KRUG_FILE_ENCRYPTION_KEY` через `KRUG_REQUIRE_ENCRYPTION_KEY=1` (с безопасным сохранением `data/encryption.key` для Cloud Run)
- [x] Доработать `GET /auth/oauth/:provider/callback` (`src/oauth.ts`): установка `HttpOnly` cookie `krug_session` и `302` редирект в веб-клиент `/` для браузерных запросов (`Accept: text/html`) с сохранением JSON-ответа для API-клиентов
- [x] Реализовать квоты на объем файлов на пользователя/чат (`KRUG_MAX_USER_STORAGE_BYTES`, `KRUG_MAX_CHAT_STORAGE_BYTES`, `GET /files/quota`) и фоновую очистку истекших вложений по расписанию (`startFileRetentionScheduler`)

## Статус: ВЫПОЛНЕНО (Блоки 5, 8 и 9)
