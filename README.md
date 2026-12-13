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
│   ├── chat.ts               # Чаты (direct/group/topic), сообщения, опросы, @упоминания, непрочитанное, поиск
│   ├── files.ts              # Потоковая загрузка, AES-256-GCM, ротация ключей, O(1) индексы квот, TTL, EICAR
│   ├── proxy.ts              # Trust proxy, CDN/reverse-proxy IP & HTTPS, wildcard CORS, HTTP gzip/brotli
│   ├── users.ts              # Профиль, приватность, уведомления, администрирование, аудит
│   ├── ws.ts                 # WebSocket (/ws) + SSE (/events) fallback реального времени
│   ├── graphql.ts            # GraphQL API (/graphql)
│   ├── webhooks.ts           # Вебхуки (Generic/Slack/Telegram) с SSRF-защитой и HMAC-SHA256
│   ├── push.ts / oauth.ts    # Web Push (VAPID RFC 8291) и внешний OAuth 2.0 / OIDC / Firebase
│   ├── store.ts / backup.ts  # Индексированное хранилище + SQLite/JSON снимки и автовосстановление
│   └── db/                   # Опциональный PostgreSQL / Drizzle ORM + миграции
├── frontend/                 # Модульный Vanilla ES2022 PWA-клиент (без сборочного шага)
│   ├── index.html            # Семантическая разметка интерфейса
│   ├── styles.css            # Адаптивные стили, светлая/темная тема, мобильный thumb-zone layout
│   ├── app.js                # Основная логика клиента, WebSocket reconnect, drag&drop, hotkeys
│   ├── modals.js             # Модальные окна (чаты, опросы, профиль/2FA, админка, Ctrl+K, справка)
│   ├── format.js             # Безопасный Markdown, @упоминания, черновики, офлайн-очередь, оконная лента
│   ├── icons.js              # SVG-иконки интерфейса
│   ├── api.js / ui.js        # HTTP-клиент, прогресс загрузки, тосты, медиа-предпросмотр
│   └── sw.js / manifest.json # Service Worker (`krug-shell-v6`), Web Push и PWA-манифест
├── android/                  # Android WebView (зеркала CDN, pull-to-refresh, камера, Bearer-загрузки)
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

- **Удобный интерфейс и управление**: многострочный редактор (`Enter` — отправка, `Shift+Enter` — перенос строки), панель форматирования Markdown (`B`, `I`, код, блок кода, список), автодополнение `@упоминаний`, индикаторы непрочитанных сообщений в списке чатов и разделитель «Новые сообщения», загрузка файлов перетаскиванием (**Drag & Drop**) и из буфера (`Ctrl/Cmd + V`), быстрый переход между чатами (`Ctrl/Cmd + K`), панель горячих клавиш (`?`).
- **Чаты, опросы и сообщения**: групповые, личные (`direct`) и тематические (`topic`) чаты, интерактивные опросы (один или несколько вариантов, обновление результатов в реальном времени), ответы, реакции, редактирование с историей, закрепление (`pin`), пересылка (`forward`), отключение уведомлений (`mute`), статусы доставки/прочтения (`✓` / `✓✓`), поиск и cursor-пагинация.
- **Сетевая устойчивость, CDN и PWA**: WebSocket (`/ws`) с автоматическим переключением на SSE (`/events`) за жёсткими прокси/CDN, поддержка CDN-заголовков (`CF-Connecting-IP`, `True-Client-IP`, `Forwarded`, `X-Forwarded-*`), wildcard `KRUG_ALLOWED_ORIGINS`, сжатие `gzip`/`br`, Service Worker (`frontend/sw.js`) и офлайн-очередь.
- **Мобильный клиент (`android/`)**: WebView-приложение с поддержкой резервных CDN-зеркал и автопереключением, жестом обновления pull-to-refresh, съёмкой с камеры, Bearer-загрузкой файлов и подтверждением самоподписанных SSL-сертификатов.
- **Безопасность и файлы**: PBKDF2-HMAC-SHA256 пароли, `HttpOnly` cookie + Bearer-сессии, RFC 6238 TOTP 2FA, `AES-256-GCM` шифрование файлов с ротацией ключей, O(1)-учёт квот, защита от XSS/CSRF/SSRF, rate limiting, аудит и резервные копии.

## Документация

- [Руководство пользователя (клавиши, форматирование, файлы, 2FA)](docs/for_users/README.md)
- [Руководство администратора (мониторинг, бэкапы, безопасность)](docs/for_admins/README.md)
- [Установка, Docker и Cloud Run](docs/INSTALL.md)
- [Архитектура и рекомендации](docs/ARCHITECTURE_AND_RECOMMENDATIONS.md)
- [Документация API](docs/api_documentation.md) и [OpenAPI 3.1 YAML](docs/openapi.yaml)
- [FAQ и устранение неполадок](docs/faq_and_troubleshooting.md)
- [Тестирование и производительность](docs/testing_and_performance.md)
