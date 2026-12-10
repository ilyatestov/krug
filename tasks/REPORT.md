# Сводный отчет о состоянии задач проекта «Круг»

## 1. Базовая функциональность и тесты (Задачи 01–20)

Основной сервер (`server.ts`, `src/*`), PWA-клиент (`frontend/*`), API-контракты, базовая безопасность, кэширование и снимки бэкапов реализованы и проверяются наборами `tests/unit.test.ts`, `tests/krug.test.ts`, `tests/perf.test.ts`, `tests/block2.test.ts`, `tests/block3.test.ts`, `tests/block4.test.ts`, `tests/block5.test.ts` и `tsc --noEmit`.

## 2. Статус инфраструктурного этапа (Задачи 21–24) и бесплатной персистентности

1. **Бесплатная персистентность без внешней БД (Блок 2 — реализовано)**:
   - Встроенная локальная персистентность работает при `$0` стоимости без PostgreSQL/Cloud SQL/Redis: снимки состояния сохраняются через `node:sqlite` (`./data/krug.sqlite`) и атомарные JSON-снимки (`./data/backups/krug-auto-latest.json`), а при старте сервера автоматически восстанавливаются функцией `restoreLatestBackupIfEmpty()` (управляется `KRUG_AUTO_RESTORE`, по умолчанию включено вне тестового прогона).
   - Ключ шифрования файлов (`data/encryption.key`, права `0600`) и VAPID-ключи Web Push (`data/vapid.json`, права `0600`) генерируются один раз и сохраняются между перезапусками; в облачном/Docker-окружении без `KRUG_FILE_ENCRYPTION_KEY` сервер продолжает запуск через `data/encryption.key`, а строгий fail-fast включается флагом `KRUG_REQUIRE_ENCRYPTION_KEY=1`.
2. **Опциональный PostgreSQL (Задача 21)**: схема Drizzle ORM (`src/db/schema.ts`), ленивый пул `pg` (`src/db/index.ts`), репозиторий и миграции (`src/db/repository.ts`, `src/db/migrate.ts`) включаются только при наличии `SQL_*` переменных окружения и не обязательны для работы «Круга». Внешняя платная БД/Cloud SQL в бесплатной конфигурации не используется.
3. **Задача 22 (Redis и хранилище файлов)**: опциональный TCP RESP2-клиент Redis (`src/redis.ts`), распределенный rate limiter и Pub/Sub шина (`src/ws.ts`), а также файловый storage-драйвер (`src/storage.ts`, каталог по умолчанию `./data/objects`) работают при заданных env с fallback в память.
4. **Задача 23 (OAuth 2.0 / OIDC, Web Push и оповещения)**: маршруты Firebase/GitHub/OIDC (`src/oauth.ts`), VAPID Web Push (`src/push.ts`, `frontend/sw.js`), SMTP (`src/mailer.ts`) и форматирование вебхуков для Slack/Telegram (`src/webhooks.ts`) реализованы. Основной путь авторизации — логин/пароль + TOTP 2FA.
5. **Безопасность, WebSocket и GraphQL (Блок 2 — реализовано)**:
   - CORS без `KRUG_ALLOWED_ORIGINS` разрешает `credentials` только для same-origin и не отражает чужие `Origin`.
   - `trust proxy` включается исключительно через `KRUG_TRUST_PROXY`.
   - `/auth/claim-admin` без `KRUG_ADMIN_PASSWORD` разрешен только первому пользователю при инициализации с записью предупреждения в лог безопасности.
   - В `src/ws.ts` добавлены лимит `maxPayload` (64 КБ), проверка `Origin` на handshake и серверный heartbeat `ping/pong` каждые 30 с; в `frontend/app.js` добавлен экспоненциальный reconnect (`500 мс * 2^n`, до 30 с).
   - `sendMessage` в `src/graphql.ts` использует общий код `createChatMessage()` с REST (лимит 4000 символов, уведомления, push, `enrichMessage`).
6. **Задача 24 (CI/CD и контейнеризация)**: добавлены `Dockerfile`, `docker-compose.yml`, `.github/workflows/ci.yml`, `.github/dependabot.yml`, `package-lock.json` и `npm run test:coverage`.
7. **Иконки и PWA (Блок 3 — реализовано)**:
   - Из `favicon.ico` сгенерированы `frontend/icon-192.png` (192×192), `frontend/icon-512.png` (512×512), `frontend/icon-maskable-192.png` и `frontend/icon-maskable-512.png` (safe-zone маска на фоне `#0B172D`), `frontend/apple-touch-icon.png` (180×180) и многоразмерный `frontend/favicon.ico` (16/32/48).
   - В `frontend/manifest.json` прописаны `id`, `start_url`, `scope`, `display: "standalone"` и раздельные иконки `purpose: "any"` / `"maskable"`.
   - В `frontend/sw.js` обновлена версия кэша до `krug-shell-v2`, добавлено предкэширование иконок и защита от кэширования ошибочных ответов с сохранением Web Push (`push`, `notificationclick`).
   - В `frontend/index.html` и `frontend/app.js` добавлены PWA-метатеги, логотип в шапке и кнопка установки (`beforeinstallprompt` + инструкция для iOS Safari), а также скрыта кнопка `← Чаты` на экране входа.
8. **Android APK и GitHub Releases пайплайн (Блок 4 — реализовано)**:
   - Добавлен Android Gradle-проект (`android/`) на AndroidX/WebView без лишних npm-зависимостей: адаптивные и legacy-иконки (`mipmap-*`, `ic_launcher_foreground.png`), постоянные cookie-сессии, выбор файлов для загрузки (`onShowFileChooser`), мост сохранения blob-файлов (`KrugAndroid.saveBase64File`), аппаратная кнопка «Назад» и диалог смены URL сервера (`KrugAndroid.openServerSettings`).
   - Добавлен бесплатный CI-пайплайн `.github/workflows/release-apk.yml` (JDK 17, Android SDK, Gradle 8.9): собирает signed release и debug APK при создании тега `v*` или ручном запуске и публикует их вместе с `SHA256SUMS.txt` в GitHub Releases.
9. **Производительность, безопасность медиа, OAuth UX и наблюдаемость (Блок 5 — реализовано)**:
   - Асинхронная криптография `hashPasswordAsync` / `verifyPasswordAsync` на базе `crypto.pbkdf2` в маршрутах регистрации, входа и отключения 2FA (`src/auth.ts`).
   - Cursor-based пагинация (`before_id`, `after_id`) на `GET /chats/:chat_id/messages` с сохранением обратной совместимости (`page`, `per_page`, `offset`, `limit`) (`src/chat.ts`).
   - Проверка magic bytes (`validateFileMagicBytes` для PNG, JPEG, GIF, WebP, PDF, ZIP и блокировка ELF/PE), устранение дублирования шифротекста в `db.files` при `KRUG_STORAGE_DRIVER=fs|object` с чтением объектов в `exportStoreSnapshot()`, а также заголовки `ETag` и `Cache-Control: private, max-age=300` с поддержкой `304 Not Modified` (`src/files.ts`, `src/backup.ts`).
   - Браузерный `302 /` редирект с `HttpOnly` cookie `krug_session` на `GET /auth/oauth/:provider/callback` с сохранением JSON-ответа для API-клиентов (`src/oauth.ts`).
   - Корреляционный заголовок `X-Request-Id` (`server.ts`) и Prometheus-метрики на `GET /metrics/prometheus` (`src/logging.ts`, `server.ts`); удален неиспользуемый файл `capacitor.config.ts`.
10. **Отказоустойчивость Redis/WS, RFC 8291 Push и очередь ретраев вебхуков (Блок 6 — реализовано)**:
   - В `RedisRespClient` (`src/redis.ts`) добавлен автоматический reconnect `subSocket` с экспоненциальным backoff и повторной подпиской на все каналы.
   - В `src/ws.ts` добавлена синхронизация online-присутствия пользователей в Redis (`krug:presence:<id>`) с TTL 90 с и очисткой при отключении.
   - В `src/push.ts` и `src/db/repository.ts` реализовано шифрование полезной нагрузки Web Push по стандарту RFC 8291 (`Content-Encoding: aes128gcm`, ECDH + HKDF-SHA256 + AES-128-GCM), а также загрузка и удаление подписок в PostgreSQL.
   - В `src/webhooks.ts` добавлена фоновая очередь ретраев с экспоненциальным backoff (до 3 попыток) при сетевых сбоях и кодах 5xx/429/408 (`tests/block6.test.ts`).
11. **Модульный фронтенд, безопасный Markdown, предпросмотр медиа и мессенджер-UX (Блок 7 — реализовано)**:
   - Клиентский код декомпозирован на нативные ES-модули `frontend/format.js` (безопасный Markdown, защита URL/XSS, форматирование размеров, черновики) и `frontend/ui.js` (тосты, жизненный цикл модальных окон с очисткой `blob:` URL, `XMLHttpRequest.upload.onprogress`, модальный предпросмотр изображений, аудио, видео, PDF и текста через `?preview=1`).
   - На бэкенде (`src/store.ts`, `src/chat.ts`, `src/files.ts`) добавлены `POST /chats/:chat_id/pin` (с WS-событием `chat_pinned`), `POST /chats/:chat_id/mute` (с подавлением уведомлений и Web Push для заглушенного чата) и `POST /chats/:chat_id/messages/:message_id/forward` с расширенным ACL доступа к пересланным вложениям и корректной обработкой ошибок Multer (`413`/`400`).
   - Усилена валидация переменных окружения (`server.ts`, `src/ws.ts`, `src/files.ts`, `src/storage.ts`, `src/cache.ts`, `src/backup.ts`, `src/logging.ts`, `src/oauth.ts`) от некорректных/неформатных значений и добавлена подгрузка истории `before_id` («Показать ранние сообщения»), индикатор черновиков в списке чатов и закрепленный баннер (`tests/block7.test.ts`, 43/43 автотеста по итогам Блока 7).

## 3. Запланированный бэклог (Задачи 25–29)

- `tasks/task_25_async_auth_and_sql_pagination.md` — Прямая SQL-пагинация PostgreSQL (частично выполнено в Блоке 5)
- `tasks/task_26_realtime_reliability_and_queues.md` — Ретраи SMTP и общий lookup сессий в Redis (основная часть выполнена в Блоке 6)
- `tasks/task_27_security_hardening_and_media.md` — Потоковый upload, квоты и retention файлов (частично выполнено в Блоке 5)
- `tasks/task_28_frontend_architecture_and_ux.md` — Модульный фронтенд, виртуализация ленты, Markdown и UX мессенджера (основная часть выполнена в Блоке 7)
- `tasks/task_29_observability_and_dx.md` — OpenAPI 3.1 и Playwright/PG job в CI (частично выполнено в Блоке 5)
