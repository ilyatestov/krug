# Круг — командный и корпоративный мессенджер реального времени

[![Krug CI](https://github.com/ilyatestov/krug/actions/workflows/ci.yml/badge.svg)](https://github.com/ilyatestov/krug/actions/workflows/ci.yml)
[![Build & Release Android APK](https://github.com/ilyatestov/krug/actions/workflows/release-apk.yml/badge.svg)](https://github.com/ilyatestov/krug/actions/workflows/release-apk.yml)

**Круг** — мессенджер реального времени на **Node.js (>=22.18) + Express 5 + TypeScript + WebSocket (`ws`) + GraphQL** с модульным PWA-клиентом (`frontend/`) и Android-приложением (`android/`).

Основной режим работы (регистрация, вход с паролем + TOTP 2FA, чаты, каналы, сообщения, опросы, шифрованные файлы, голосовые сообщения и офлайн-очередь) полностью автономен и не требует обязательных внешних СУБД или платных облачных сервисов. При необходимости подключаются **PostgreSQL (Drizzle ORM)**, **Redis**, **Firebase Auth** и внешние **OAuth 2.0 / OIDC** провайдеры.

---

## Возможности

- **Чаты, каналы и папки**:
  - Папки чатов (`Все`, `Личные`, `Группы`, `Новые`), закрепление чатов вверху списка (`📌`), личное **Избранное** (`POST /chats/saved`) для заметок и пересылки.
  - Личные чаты 1-на-1 (`POST /chats/direct`), групповые чаты, тематические ветки и **каналы только для чтения** с публикациями администраторов.
  - Раздел общих **медиа, файлов, голосовых и ссылок** (`GET /chats/:chat_id/shared`), несколько закреплённых сообщений с быстрым переключением.
- **Сообщения, медиа и интерактивность**:
  - Умная группировка сообщений одного отправителя, компактный режим ленты, кнопка «Вниз» с бейджем новых сообщений, разделитель непрочитанного.
  - Безопасный Markdown, автодополнение `@упоминаний`, предпросмотр ссылок (OpenGraph), реакции, ответы, редактирование с историей, пересылка и массовое выделение сообщений.
  - Интерактивные **опросы** (до 10 вариантов, обновление результатов в реальном времени).
  - Короткие **голосовые сообщения** (онлайн-запись до 2 минут, встроенный аудиоплеер), загрузка файлов с подписями, просмотр изображений в полноэкранном режиме, пользовательские аватары профилей и чатов.
  - Подробные статусы доставки и прочтения (`✓` / `✓✓`, список прочитавших), индикация набора текста и записи голоса.
- **Поиск и приглашения**:
  - Глобальный поиск (`GET /search`, `Ctrl+K`) по чатам, сообщениям и пользователям с переходом к конкретному сообщению.
  - Пригласительные ссылки (`/?invite=...`) с ротацией и отзывом.
- **Транспорт и отказоустойчивость**:
  - WebSocket (`/ws`) с автоматическим переключением на Server-Sent Events (`/events`) за строгими прокси/CDN.
  - Поддержка обратных прокси (`CF-Connecting-IP`, `True-Client-IP`, `Forwarded`, `X-Forwarded-*`), wildcard CORS (`KRUG_ALLOWED_ORIGINS`), адаптивное gzip/brotli сжатие (с потоковым порогом для больших ответов), Service Worker и офлайн-очередь отправки.
- **Android-клиент (`android/`)**:
  - WebView-оболочка с подключением к `https://krug-studio.ai.studio`, резервными зеркалами, правом микрофона (`RECORD_AUDIO`) для голосовых сообщений, камерой, pull-to-refresh и автосборкой APK через GitHub Actions.

---

## Архитектура проекта

```text
├── server.ts                  # Точка входа Express 5, HTTP/WS, статический PWA-сервер, заголовки защиты, shutdown
├── src/
│   ├── auth.ts                # PBKDF2-HMAC-SHA256, сессии (Bearer/HttpOnly cookie), TOTP 2FA, CSRF, rate limiting
│   ├── chat.ts                # HTTP-маршруты чатов, участников, закрепов, общих медиа и аватаров
│   ├── chatService.ts         # Сервисный слой чатов: ACL-проверки, создание/обогащение сообщений, превью, пересчёт непрочитанных
│   ├── messageRoutes.ts       # Маршруты сообщений, поиска, массовых операций, реакций, прочтения, пересылки и опросов
│   ├── discoveryRoutes.ts     # Маршруты пригласительных ссылок (/invites) и глобального поиска (/search)
│   ├── polls.ts               # Создание и голосование в интерактивных опросах (/chats/:chat_id/polls*)
│   ├── files.ts               # Потоковая загрузка (мультимедиа/голос/аватары), AES-256-GCM, ротация ключей, квоты, TTL
│   ├── storage.ts             # Драйверы объектного хранилища (memory / filesystem / HTTP S3-совместимый endpoint)
│   ├── store.ts               # In-memory хранилище с O(1)-индексами файлов, аватаров чатов/пользователей, участников и сообщений
│   ├── proxy.ts               # Trust proxy, определение клиентского IP/HTTPS, CORS и потоковое HTTP-сжатие
│   ├── linkPreview.ts         # Извлечение метаданных ссылок с SSRF-защитой и кэшированием
│   ├── webhooks.ts            # Исходящие вебхуки (Generic / Slack / Telegram) с проверкой IP и HMAC-SHA256 подписью
│   ├── users.ts               # Профили пользователей, настройки приватности/уведомлений, загрузка аватара, админ-функции
│   ├── ws.ts                  # WebSocket (/ws) и SSE (/events) сервер реального времени + Redis Pub/Sub синхронизация
│   ├── oauth.ts               # Google (Firebase Auth), GitHub OAuth 2.0 и корпоративный OIDC с anti-replay state
│   ├── graphql.ts             # GraphQL API (/graphql) с проверкой сессии и лимитом глубины/сложности
│   ├── push.ts                # Web Push (VAPID RFC 8291) подписки и рассылка уведомлений
│   ├── backup.ts              # Периодические и аварийные снимки данных (SQLite/JSON) + автовосстановление
│   ├── cache.ts / redis.ts    # Локальный LRU/TTL кэш с опциональной интеграцией Redis
│   ├── validation.ts          # Валидация имён, паролей, email, безопасная очистка текста
│   ├── logging.ts / mailer.ts # Аудит-логи, события безопасности, Prometheus-метрики (/metrics) и SMTP уведомления
│   ├── lib/                   # Инициализация Firebase Admin SDK
│   └── db/                    # Drizzle ORM схема, миграции и опциональный репозиторий PostgreSQL / Cloud SQL
├── frontend/                  # Vanilla ES2022 PWA-клиент (без сборочного шага)
│   ├── index.html             # Семантическая разметка приложения
│   ├── styles.css             # Адаптивные стили, светлая/тёмная тема, компактный режим, мобильная вёрстка
│   ├── app.js                 # Контроллер приложения, чаты, папки, каналы, Избранное, отложенная загрузка медиа и кэши
│   ├── voice.js               # Онлайн-запись голосовых сообщений и аудиоплеер
│   ├── polls.js               # Рендеринг и голосование в опросах
│   ├── realtime.js            # Клиент WebSocket + автоматический fallback на SSE
│   ├── modals.js              # Модальные окна поиска, профиля, инвайтов, опросов, 2FA, медиа-просмотра и админки
│   ├── format.js              # Безопасный Markdown-рендерер, BoundedBlobUrlCache, сортировка, группировка, офлайн-очередь
│   ├── api.js / ui.js / icons.js
│   └── sw.js / manifest.json  # Service Worker (`krug-shell-v10`), офлайн-кэш оболочки и Web Push
├── android/                   # Android WebView-приложение (Gradle)
├── docs/                      # Руководства пользователя/администратора, INSTALL.md и OpenAPI 3.1 спецификация
└── tests/                     # Интеграционные, юнит-, безопасность/производительность и E2E-тесты
```

---

## Безопасность и оптимизация производительности

### Защитные механизмы
- **Аутентификация и сессии**: пароли хешируются через PBKDF2-HMAC-SHA256 (`120 000` итераций) со сравнением `timingSafeEqual`; токены сессий проверяются в `HttpOnly; SameSite=None; Partitioned` (по HTTPS) или `Bearer` заголовке, поддерживается строгий парсинг cookie с безопасным декодированием и фильтрацией управляющих символов.
- **Защита маршрутов и заголовки**: отключён `X-Powered-By`, выставлены `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `X-Permitted-Cross-Domain-Policies: none`, `Permissions-Policy`; для приватных маршрутов API выставляется `Cache-Control: no-store`.
- **Файлы и вложения**: потоковое шифрование `AES-256-GCM` с поддержкой ротации ключей (`POST /files/rotate-keys`), обязательная проверка расширения и magic bytes, запрет расширений без типа и исполняемых бинарников, принудительная нейтрализация активных MIME-типов (`text/html`, `image/svg+xml`, `javascript` → `application/octet-stream`), безопасные RFC 5987 `Content-Disposition` заголовки.
- **Защита от SSRF и XSS**: исходящие запросы в предпросмотрах ссылок (`src/linkPreview.ts`) и вебхуках (`src/webhooks.ts`) проверяют DNS и блокируют локальные/приватные/link-local диапазоны; клиентский Markdown-парсер (`frontend/format.js`) экранирует HTML и разрешает только `http://` и `https://` ссылки; OAuth redirect origin строго валидирует `Host`.

### Оптимизации производительности
- **O(1)-индексированные ACL-проверки файлов и аватаров (`src/store.ts`, `src/files.ts`)**: при загрузке/скачивании вложений и удалении старых аватаров используются обратные индексы (`messageChatIdsByFileId`, `userAvatarOwnersByFileId`, `chatAvatarOwnersByFileId`) вместо полных переборов коллекций пользователей, чатов и сообщений.
- **Мгновенный TTL и троттлинг очистки (`src/files.ts`)**: просроченные файлы сразу отсекаются за O(1) при запросе по `file_id`, а общая очистка (`pruneExpiredFilesIfDue`) ограничена интервалом охлаждения.
- **Один проход при сортировке чатов (`src/chat.ts`)**: список чатов предварительно вычисляет участника, список участников и предпросмотр последнего сообщения один раз перед сортировкой.
- **Потоковое сжатие с ограничением буфера (`src/proxy.ts`)**: буферизация gzip/brotli автоматически переключается в потоковый passthrough при превышении `4 МБ`, исключая рост потребления памяти на больших ответах.
- **Ограниченный LRU-кэш на клиенте (`frontend/format.js`, `frontend/app.js`)**: `BoundedBlobUrlCache` автоматически вытесняет и освобождает (`URL.revokeObjectURL`) старые Blob URL для миниатюр и аватаров; рендер списка чатов объединён через `DocumentFragment`.

---

## Быстрый старт

### Системные требования
- **Node.js** `>= 22.18` (нативный запуск TypeScript, встроенные `node:test` и `node:sqlite`)
- **npm** `>= 10`

### Локальный запуск

```bash
# 1. Установка зависимостей по lockfile
npm ci

# 2. (Опционально) Настройка переменных окружения
cp .env.example .env

# 3. Запуск в режиме разработки
npm run dev

# или production-запуск напрямую через Node.js:
npm start
```

После запуска:
- **Веб-приложение и PWA**: `http://localhost:3000/`
- **Интерактивная документация API (OpenAPI 3.1)**: `http://localhost:3000/api/docs` (`/openapi.yaml`)
- **Проверка состояния**: `http://localhost:3000/health`

### Запуск через Docker

```bash
docker compose up --build
```

---

## Переменные окружения (основные)

Полный список находится в [`.env.example`](.env.example).

| Переменная | Назначение | По умолчанию |
|---|---|---|
| `PORT` / `HOST` | Порт и адрес прослушивания сервера | `3000` / `0.0.0.0` |
| `KRUG_ADMIN_PASSWORD` | Пароль для первичного получения прав администратора | — |
| `KRUG_FILE_ENCRYPTION_KEY` | Ключ шифрования файлов (`AES-256-GCM`) | Автогенерация `data/encryption.key` |
| `KRUG_FILE_ENCRYPTION_KEY_ID` / `KRUG_FILE_ENCRYPTION_KEYS` | Идентификатор активного ключа и связка ключей для ротации | `v1` |
| `KRUG_TRUST_PROXY` | Доверие заголовкам прокси/CDN (`true`, `false`, число хопов) | `false` |
| `KRUG_ALLOWED_ORIGINS` | Разрешённые origin для CORS/WS (поддержка wildcard `https://*.domain`) | Текущий `Host` |
| `KRUG_STORAGE_DRIVER` | Драйвер файлов (`memory`, `fs`, `object`) | `memory` |
| `KRUG_REDIS_URL` | Строка подключения к Redis для кэша, rate-limit и WS Pub/Sub | — |
| `SQL_HOST`, `SQL_DB_NAME`, `SQL_USER`, `SQL_PASSWORD` | Параметры подключения к PostgreSQL / Cloud SQL | — |
| `APP_URL` | Публичный базовый URL для OAuth redirect URI | Из `Host` (после валидации) |

---

## Команды разработки и тестирования

| Команда | Назначение |
|---|---|
| `npm run dev` | Запуск сервера разработки (`tsx server.ts`) |
| `npm start` | Запуск сервера в Node.js (`node server.ts`) |
| `npm run build` | Проверка типов TypeScript (`tsc --noEmit`) |
| `npm run lint` | Статическая проверка TypeScript (`tsc --noEmit`) |
| `npm test` | Запуск юнит- и интеграционных тестов (`node --test tests/*.test.ts`) |
| `npm run test:coverage` | Прогон тестов с отчётом покрытия кода |

---

## Дополнительная документация

- [Дорожная карта развития и технический аудит (P0–P3)](KRUG_ROADMAP.md)
- [Руководство пользователя](docs/for_users/README.md)
- [Руководство администратора](docs/for_admins/README.md)
- [Установка, Docker, Cloud Run, Android APK и зеркала](docs/INSTALL.md)
- [Архитектура и справочник API](docs/ARCHITECTURE_AND_RECOMMENDATIONS.md)
- [OpenAPI 3.1 спецификация](docs/openapi.yaml)
