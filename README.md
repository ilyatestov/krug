# Круг — командный и корпоративный чат реального времени

**Круг** — мессенджер реального времени на **Node.js (>=22.18) + Express 5 + TypeScript + WebSocket (`ws`) + GraphQL** с адаптивным PWA-клиентом (`frontend/`). Основной режим работы (регистрация/вход по паролю + TOTP 2FA, чаты, сообщения, файлы) работает автономно без обязательных внешних баз и платных сервисов.

## Требования к системе

- **Node.js** `>= 22.18` (нативный запуск TypeScript `node server.ts` и встроенный раннер `node --test`)
- **npm** `>= 10`
- Свободный TCP-порт (по умолчанию `PORT=3000`, `HOST=0.0.0.0`, настраивается через `.env`)

## Быстрый старт (локально)

```bash
# 1. Установка зависимостей по зафиксированному package-lock.json
npm ci

# 2. (Опционально) Создание .env для настройки порта, секретов и интеграций
cp .env.example .env

# 3. Запуск сервера (загружает .env автоматически через dotenv)
npm run dev
# или напрямую без tsx (на Node >=22.18):
npm start
```

После запуска:
- Веб-клиент и PWA: `http://localhost:3000/`
- Интерактивная документация API (OpenAPI 3.1): `http://localhost:3000/api/docs` (`/openapi.yaml`)
- Проверка работоспособности: `http://localhost:3000/health`

## Скрипты `package.json`

| Команда | Назначение |
|---|---|
| `npm run dev` | Запуск в режиме разработки (`tsx server.ts`) |
| `npm start` | Запуск напрямую через Node.js (`node server.ts`) |
| `npm run build` | Проверка типов TypeScript (`tsc --noEmit`) |
| `npm run lint` | Проверка типов (`tsc --noEmit`) |
| `npm test` | Запуск тестов (`node --test tests/*.test.ts`) |
| `npm run test:coverage` | Прогон тестов с отчетом покрытия кода |

## Основные возможности

- **Чаты и сообщения**: групповые, личные (`direct`) и тематические (`topic`) чаты, ответы, реакции, редактирование с историей, закрепление (`pin`), пересылка (`forward`), отключение уведомлений (`mute`), статусы доставки/прочтения (`✓` / `✓✓`), поиск, массовое удаление и cursor-пагинация.
- **Реальное время и PWA**: WebSocket (`/ws`) с экспоненциальным reconnect и heartbeat, индикатор набора текста, онлайн-присутствие, нативные ES-модули (`api.js`, `format.js`, `ui.js`, `app.js`) с оконной виртуализацией ленты, Service Worker (`frontend/sw.js`) и персистентная офлайн-очередь в `localStorage`.
- **Файлы**: потоковая загрузка и шифрование `AES-256-GCM`, проверка magic bytes и EICAR-сигнатур, кольцо ключей и ротация (`POST /files/rotate-keys`), квоты и TTL-очистка, потоковая расшифровка (`fs`), `ETag`/`304`, подключаемый драйвер хранения (`memory` / `fs` / объектный HTTP endpoint).
- **Безопасность и наблюдаемость**: PBKDF2-HMAC-SHA256 пароли с солью, `HttpOnly` cookie и Bearer-сессии, RFC 6238 TOTP 2FA, защита от XSS/CSRF/SSRF, rate limiting, аудит, резервные копии (`/admin/backup`), `X-Request-Id`, OpenAPI 3.1 (`/api/docs`) и Prometheus (`/metrics/prometheus`).
- **Опциональные интеграции (через env)**: PostgreSQL / Drizzle ORM (`SQL_*`), Redis (`KRUG_REDIS_URL`), Google Firebase Auth / GitHub / OIDC, Web Push (VAPID, RFC 8291), SMTP с очередью ретраев и вебхуки (Generic / Slack / Telegram).

## Документация

- [Подробная инструкция по установке и запуску](docs/INSTALL.md)
- [Архитектура и рекомендации](docs/ARCHITECTURE_AND_RECOMMENDATIONS.md)
- [Документация API](docs/api_documentation.md) и [OpenAPI 3.1 YAML](docs/openapi.yaml)
- [Тестирование и производительность](docs/testing_and_performance.md)
- [Отчет по задачам (`tasks/`)](tasks/REPORT.md)
