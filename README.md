# Круг — командный и корпоративный чат реального времени

**Круг** — мессенджер реального времени на **Node.js (>=22.18) + Express 5 + TypeScript + WebSocket (`ws`) + GraphQL** с модульным адаптивным PWA-клиентом (`frontend/`) и Android-оболочкой (`android/`).

Основной режим (регистрация, вход с паролем + TOTP 2FA, чаты, сообщения, шифрованные файлы, офлайн-очередь) работает полностью автономно без обязательных внешних СУБД и платных облачных сервисов.

## Требования к системе

- **Node.js** `>= 22.18` (нативный запуск `.ts` через `node server.ts`, встроенные `node:sqlite` и `node:test`)
- **npm** `>= 10`
- Свободный TCP-порт (по умолчанию `PORT=3000`, `HOST=0.0.0.0`, настраивается через `.env`)

## Быстрый старт (локально)

```bash
# 1. Установка зависимостей по зафиксированному package-lock.json
npm ci

# 2. (Опционально) Создание .env для настройки порта, секретов и интеграций
cp .env.example .env

# 3. Запуск сервера (загружает .env автоматически)
npm run dev
# или напрямую без tsx (Node >= 22.18):
npm start
```

После запуска:
- **Веб-клиент и PWA**: `http://localhost:3000/` (также `/ui`)
- **Интерактивная документация API (OpenAPI 3.1)**: `http://localhost:3000/api/docs` (`/openapi.yaml`)
- **Healthcheck**: `http://localhost:3000/health`

## Структура проекта

```text
├── server.ts                 # Точка входа Express + WebSocket + раздача frontend/ + graceful shutdown
├── src/                      # Серверные модули (TypeScript)
│   ├── auth.ts               # Авторизация, PBKDF2, сессии, TOTP 2FA, CSRF, rate limiting
│   ├── chat.ts               # Чаты (direct/group/topic), закреп чатов, сообщения, @упоминания, непрочитанное, поиск
│   ├── polls.ts              # Интерактивные опросы (/chats/:chat_id/polls*)
│   ├── linkPreview.ts        # Серверные предпросмотры ссылок (OpenGraph/HTML) с SSRF-защитой и кэшем
│   ├── files.ts              # Потоковая загрузка (в т.ч. голосовые), AES-256-GCM, ротация ключей, квоты, TTL
│   ├── proxy.ts              # Trust proxy, CDN/reverse-proxy IP & HTTPS, wildcard CORS, HTTP gzip/brotli
│   ├── users.ts              # Профиль, приватность (last seen / email / phone), уведомления, администрирование
│   ├── ws.ts                 # WebSocket (/ws) + SSE (/events) fallback реального времени
│   ├── graphql.ts            # GraphQL API (/graphql)
│   ├── webhooks.ts           # Вебхуки (Generic/Slack/Telegram) с SSRF-защитой и HMAC-SHA256
│   ├── push.ts / oauth.ts    # Web Push (VAPID RFC 8291) и внешний OAuth 2.0 / OIDC / Firebase
│   ├── store.ts / backup.ts  # Индексированное хранилище + SQLite/JSON снимки и автовосстановление
│   └── db/                   # Опциональный PostgreSQL / Drizzle ORM + миграции
├── frontend/                 # Модульный Vanilla ES2022 PWA-клиент (без сборочного шага)
│   ├── index.html            # Семантическая разметка интерфейса
│   ├── styles.css            # Адаптивные стили, светлая/темная тема, мобильный thumb-zone layout
│   ├── app.js                # Основная логика клиента, закреп чатов, профили, превью ссылок, hotkeys
│   ├── voice.js              # Запись коротких голосовых сообщений и встроенный аудиоплеер
│   ├── polls.js              # Интерактивные карточки опросов и голосование
│   ├── realtime.js           # Транспорт WebSocket (/ws) с автопереключением на SSE (/events)
│   ├── modals.js             # Модальные окна (профиль собеседника, чаты, опросы, 2FA, админка, Ctrl+K, ?)
│   ├── format.js             # Безопасный Markdown, @упоминания, сортировка закрепов, last seen, офлайн-очередь
│   ├── icons.js              # SVG-иконки интерфейса
│   ├── api.js / ui.js        # HTTP-клиент, прогресс загрузки, тосты, медиа-предпросмотр
│   └── sw.js / manifest.json # Service Worker (`krug-shell-v8`), Web Push и PWA-манифест
├── android/                  # Android WebView (подключается к `https://krug-studio.ai.studio` или своему серверу/зеркалам)
├── docs/                     # Инструкции для пользователей, администраторов, разработчиков и OpenAPI
└── tests/                    # Интеграционные, юнит- и E2E-тесты (`node --test` и Playwright)
```

## Скрипты `package.json`

| Команда | Назначение |
|---|---|
| `npm run dev` | Запуск в режиме разработки (`tsx server.ts`) |
| `npm start` | Продакшн-запуск напрямую через Node.js (`node server.ts`) |
| `npm run build` | Проверка типов TypeScript (`tsc --noEmit`) |
| `npm run lint` | Проверка типов (`tsc --noEmit`) |
| `npm test` | Запуск всех юнит- и интеграционных тестов (`node --test tests/*.test.ts`) |
| `npm run test:coverage` | Прогон тестов с отчетом покрытия кода |

## Основные возможности

- **Мини-Telegram в браузере и телефоне**: закрепление важных чатов вверху списка (`📌`), личные чаты 1-на-1 (`POST /chats/direct`), просмотр профиля собеседника по клику на имя/аватар с точным временем последнего визита («в сети» / «был(а) в сети …») и гибкими флагами приватности, автоматические карточки предпросмотра ссылок и запись коротких голосовых сообщений (`🎤`, до 2 минут) со встроенным плеером и перемоткой.
- **Удобный интерфейс и управление**: многострочный редактор (`Enter` — отправка, `Shift+Enter` — перенос строки), панель форматирования Markdown (`B`, `I`, код, блок кода, список), автодополнение `@упоминаний`, фильтр `Новые` для непрочитанных чатов и разделитель «Новые сообщения», Drag & Drop и вставка скриншотов (`Ctrl/Cmd + V`), быстрый переход (`Ctrl/Cmd + K`), смена чатов (`Alt + ↑/↓`), панель горячих клавиш (`?`).
- **Чаты, опросы и сообщения**: групповые, личные (`direct`) и тематические (`topic`) чаты, интерактивные опросы (до 10 вариантов, обновление в реальном времени), ответы, реакции, редактирование с историей, закрепление сообщений, пересылка, отключение уведомлений (`mute`), статусы доставки/прочтения (`✓` / `✓✓`), поиск и cursor-пагинация.
- **Сетевая устойчивость, CDN и PWA**: WebSocket (`/ws`) с автоматическим переключением на SSE (`/events`) за жёсткими прокси/CDN, поддержка CDN-заголовков (`CF-Connecting-IP`, `True-Client-IP`, `Forwarded`, `X-Forwarded-*`), wildcard `KRUG_ALLOWED_ORIGINS`, сжатие `gzip`/`br`, Service Worker (`frontend/sw.js`) и персистентная офлайн-очередь.
- **Мобильный клиент (`android/`) и Cloud-связь**: WebView-приложение по умолчанию подключается к `https://krug-studio.ai.studio`, поддерживает список резервных CDN-зеркал с автопереключением, жест pull-to-refresh, съёмку с камеры, Bearer-загрузку файлов и сборку релизных APK в `.github/workflows/release-apk.yml`.
- **Безопасность и файлы**: PBKDF2-HMAC-SHA256 пароли, `HttpOnly` cookie + Bearer-сессии, RFC 6238 TOTP 2FA, потоковое `AES-256-GCM` шифрование файлов с ротацией ключей, O(1)-учёт квот, защита от XSS/CSRF/SSRF (включая вебхуки и предпросмотр ссылок), rate limiting, аудит и резервные копии.

## Документация

- [Руководство пользователя (клавиши, форматирование, файлы, 2FA)](docs/for_users/README.md)
- [Руководство администратора (мониторинг, бэкапы, безопасность)](docs/for_admins/README.md)
- [Установка, Docker и Cloud Run](docs/INSTALL.md)
- [Архитектура и рекомендации](docs/ARCHITECTURE_AND_RECOMMENDATIONS.md)
- [Документация API](docs/api_documentation.md) и [OpenAPI 3.1 YAML](docs/openapi.yaml)
- [FAQ и устранение неполадок](docs/faq_and_troubleshooting.md)
- [Тестирование и производительность](docs/testing_and_performance.md)
