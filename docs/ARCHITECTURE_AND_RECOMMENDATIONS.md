# Архитектура, оптимизация и рекомендации по развитию «Круг»

## 1. Текущая архитектура модулей

- **Сетевой контур и транспорт (`server.ts`, `src/proxy.ts`, `src/ws.ts`)**: Express 5 + WebSocket (`/ws`) с автоматическим переключением на Server-Sent Events (`/events`) и `POST /chats/:chat_id/typing` за жёсткими прокси/CDN, поддержка CDN-заголовков клиентского IP/протокола, wildcard CORS (`KRUG_ALLOWED_ORIGINS`) и потоковое HTTP-сжатие (`gzip`/`br`).
- **Аутентификация и безопасность (`src/auth.ts`, `src/validation.ts`, `src/webhooks.ts`, `src/linkPreview.ts`)**: асинхронный PBKDF2-HMAC-SHA256, `HttpOnly` cookie + Bearer-сессии (с опциональным общим lookup в Redis), TOTP 2FA, CSRF-защита, rate limiting и многослойная проверка исходящих URL от SSRF (блокировка loopback, private RFC1918, CGNAT, link-local/metadata IP, редиректов и DNS-резолвинга в частные сети).
- **Мессенджер, каналы, опросы и предпросмотр ссылок (`src/chat.ts`, `src/polls.ts`, `src/linkPreview.ts`)**: личные чаты 1-на-1 (`POST /chats/direct`), «Избранное» (`POST /chats/saved`), групповые чаты, темы и **каналы только для чтения** (`kind: 'channel'`), пригласительные ссылки (`invite_token`, `/invites/:token`), глобальный поиск (`GET /search`), персональное закрепление чатов (`is_pinned`, `pinned_at`), **мультизакрепление сообщений** (`pinned_message_ids`), **раздел общих медиа/файлов/голосовых/ссылок** (`GET /chats/:chat_id/media`), **массовая пересылка** (`POST /chats/:chat_id/messages/bulk-forward`), **подробный статус прочтения** (`GET /chats/:chat_id/messages/:message_id/readers`), cursor-пагинация, `@упоминания`, реакции, опросы и асинхронное обогащение ссылок OpenGraph/HTML с 6-часовым кэшем.
- **Файлы, аватарки и квоты (`src/files.ts`, `src/storage.ts`, `src/users.ts`)**: потоковая загрузка на диск, проверка magic bytes и EICAR, `AES-256-GCM` шифрование с кольцом ключей и ротацией (`POST /files/rotate-keys`), загрузка/удаление личных и чатовых аватарок (`/users/me/avatar`, `/chats/:chat_id/avatar`, до 5 МБ с защищённой отдачей через `/files/:id?preview=1`), O(1)-индексы квот (`filesByUser`, `filesByChat`), `ETag/304` кэширование и фоновая очистка по TTL.
- **Персистентность и масштабирование (`src/store.ts`, `src/backup.ts`, `src/db/`, `src/redis.ts`)**:
  - Автономный `$0` режим: индексированное хранилище в памяти + снимки `node:sqlite` / атомарный JSON в `./data/` с автовосстановлением при старте.
  - Масштабируемый режим: опциональные PostgreSQL + Drizzle ORM (миграции до `0007_channels_multipin_avatars` + прямые SQL-запросы для длинных лент, глобального поиска и аудита) и Redis Pub/Sub / presence / rate limit при задании переменных окружения.
- **Клиент (`frontend/`, Vanilla ES2022 PWA + `android/`)**: ES-модули без сборочного шага (`app.js`, `api.js`, `format.js`, `ui.js`, `modals.js`, `realtime.js`, `polls.js`, `voice.js`, `icons.js`), папки чатов, пикер эмодзи, предпросмотр файлов с подписью и полноэкранный Lightbox, режим выделения нескольких сообщений, оконная виртуализация ленты, группировка сообщений, компактный режим, живой статус записи голосового (`recording_voice`), персистентная офлайн-очередь и Service Worker (`krug-shell-v10`).

## 2. Ключевые оптимизации производительности

1. **Вторичные O(1)-индексы (`src/store.ts`)**: `membersByChat`, `chatsByUser`, `messagesByChat`, `reactionsByMessage`, `filesByUser`, `filesByChat`, `polls` и `pollVotes` исключают линейное сканирование при загрузке чатов, сообщений, реакций и расчёте дисковых квот.
2. **Неблокирующие I/O и потоковое шифрование**: загрузка, хеширование SHA-256 и шифрование/расшифровка крупных файлов (`> 512 КБ`) работают потоково без удержания полного буфера в RAM, а пароли проверяются через асинхронный `crypto.pbkdf2`.
3. **Ускоренный старт и рендер**: HTTP-сервер начинает слушать порт немедленно до фоновой гидратации БД, а в `frontend/` длинные переписки рендерятся окнами (`DEFAULT_MESSAGE_WINDOW = 80`), обновления `link_preview` применяются точечно в DOM, а событие `typing` троттлится.

## 3. Операционные рекомендации для продакшена

1. **Задавайте постоянный `KRUG_FILE_ENCRYPTION_KEY`**: в Docker и Cloud Run переменная гарантирует расшифровку загруженных файлов и голосовых сообщений после пересоздания контейнера (иначе при эфемерной ФС ключ перегенерируется).
2. **Настройте постоянную подпись Android APK**: добавьте `ANDROID_KEYSTORE_*` в секреты GitHub, чтобы обновления APK устанавливались поверх предыдущей версии без удаления приложения на устройствах пользователей.
3. **Изоляция исходящих запросов предпросмотра ссылок**: при запуске в закрытых корпоративных сетях используйте `KRUG_DISABLE_LINK_PREVIEW=1` или проксируйте только разрешённый egress-трафик, хотя встроенный парсер уже блокирует внутренние адреса и редиректы.
4. **Подключайте PostgreSQL + Redis при росте аудитории**: для нескольких реплик сервера заполните `SQL_*` и `KRUG_REDIS_URL` — это синхронизирует сессии, онлайн-статусы (`krug:presence:<id>`) и события реального времени между всеми инстансами.
5. **Актуальная дорожная карта модернизации (`KRUG_ROADMAP.md`)**: по результатам технического аудита приоритетные задачи **P0** перед запуском нескольких реплик и масштабных UI-доработок — устранение пробелов в кэше сессий и межрепликовом CSRF (`src/auth.ts`), принудительное закрытие `WS`/`SSE` при блокировке/выходе, отказ от передачи токена в query-параметре `/ws` и `/events`, изоляция `KrugAndroidBridge` от сторонних ссылок и строгая проверка SSL в Android `WebView`, шифрование резервных копий (`src/backup.ts`) и перевод критичных записей PostgreSQL на транзакции с последовательностями БД (`src/db/repository.ts`). Полный список находок и этапов **P0–P3** зафиксирован в [`KRUG_ROADMAP.md`](../KRUG_ROADMAP.md).

## 4. Краткий справочник API и примеры интеграции

Полная интерактивная спецификация доступна после запуска сервера по адресу `/api/docs` (исходник: [docs/openapi.yaml](openapi.yaml)). Авторизация: `Authorization: Bearer <token>` или `HttpOnly` cookie `krug_session`.

- **Аутентификация (`/auth`)**: `POST /auth/register`, `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`, `POST /auth/claim-admin`, `GET /auth/sessions`, `POST /auth/2fa/setup|enable|disable`, `GET /auth/csrf-token`.
- **Чаты, каналы, поиск и приглашения (`/chats`, `/search`, `/invites`)**: `POST /chats/`, `POST /chats/direct`, `POST /chats/saved`, `GET /chats/`, `GET /search`, `POST|DELETE /chats/{chat_id}/invite`, `GET /invites/{token}`, `POST /invites/{token}/join`, `POST /chats/{chat_id}/pin-chat`, `POST /chats/{chat_id}/pin`, `GET /chats/{chat_id}/media`, `POST|DELETE /chats/{chat_id}/avatar`, `POST /chats/{chat_id}/mute`, `POST /chats/{chat_id}/archive`, `POST /chats/{chat_id}/messages`, `GET /chats/{chat_id}/messages`, `GET /chats/{chat_id}/messages/search`, `PUT /chats/{chat_id}/messages/{message_id}`, `GET /chats/{chat_id}/messages/{message_id}/readers`, `POST /chats/{chat_id}/messages/{message_id}/reactions`, `POST /chats/{chat_id}/messages/{message_id}/forward`, `POST /chats/{chat_id}/messages/bulk-forward`, `POST /chats/{chat_id}/messages/bulk-delete`, `POST /chats/{chat_id}/polls*`.
- **Пользователи, файлы, GraphQL, вебхуки**: `GET /users`, `GET /users/{user_id}`, `PUT /users/me/profile|privacy|notifications|theme`, `POST|DELETE /users/me/avatar`, `POST /files/upload`, `GET /files/{file_id}`, `POST /files/rotate-keys`, `POST /graphql`, `GET|POST /webhooks`, `GET /events` (SSE), `WS /ws`.

```bash
# Регистрация и создание чата
curl -X POST "http://localhost:3000/auth/register" -H "Content-Type: application/json" \
  -d '{"username": "john_doe", "password": "secure_password"}'

curl -X POST "http://localhost:3000/chats/" -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" -d '{"kind": "group", "title": "Рабочая группа"}'
```

Проверка HMAC-подписи вебхука (`X-Krug-Signature`) в Node.js:
```js
import crypto from 'node:crypto';
export function verifyKrugWebhook(rawBody, signatureHeader, secret) {
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader || ''));
}
```

## 5. Тестирование и контроль производительности

- Запуск всех юнит- и интеграционных тестов: `npm test` (включая функциональные тесты API/WS/файлов и нагрузочные замеры `tests/perf.test.ts` с проверкой `p95 < 250 мс`).
- Заголовок `X-Process-Time-Ms` показывает серверное время обработки каждого запроса; `GET /health`, `GET /metrics` и `GET /metrics/prometheus` предоставляют телеметрию в реальном времени.
