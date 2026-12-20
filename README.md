# Круг

**Круг** — командный мессенджер реального времени с веб-клиентом PWA, серверным REST/GraphQL API, WebSocket/SSE, WebRTC-звонками и Android-оболочкой на WebView.

[![Krug CI](https://github.com/ilyatestov/krug/actions/workflows/ci.yml/badge.svg)](https://github.com/ilyatestov/krug/actions/workflows/ci.yml)
[![Android APK](https://github.com/ilyatestov/krug/actions/workflows/release-apk.yml/badge.svg)](https://github.com/ilyatestov/krug/actions/workflows/release-apk.yml)

## Технологии

- **Runtime:** Node.js `>=22.18`, TypeScript, Express 5.
- **API и realtime:** REST (OpenAPI 3.1), GraphQL (с AST-валидацией), WebSocket (`ws` с replay/backpressure), SSE fallback и WebRTC-сигналинг.
- **Web/PWA:** Vanilla JavaScript (модульные ES2022-файлы без сборщика), CSS, Service Worker с мягким обновлением.
- **Android:** Gradle-приложение с защищённым WebView, резервными зеркалами, загрузкой/сохранением файлов и записью голосовых.
- **Данные:** автономный локальный режим (`node:sqlite` + шифруемые снимки `AES-256-GCM`) или **PostgreSQL** (22 таблицы, Drizzle ORM, транзакционное восстановление резервных копий и `FOR UPDATE SKIP LOCKED` для отложенных сообщений) + опциональный **Redis** (кэш, CSRF, rate limit, присутствие, Pub/Sub).

## Возможности

- **Учётные записи и безопасность:** сессии через `HttpOnly` cookie, одноразовые realtime-тикеты, TOTP 2FA, OAuth 2.0/OIDC, гранулярный RBAC (`member`/`moderator`/`admin`) и консоль управления активными сессиями.
- **Коммуникации:** личные и групповые чаты, каналы, папки, «Избранное», рабочие пространства (`workspaces`) с invite-ссылками, цепочки обсуждений (Threads), ответы, реакции, пересылка, мультизакрепление, опросы и статусы прочтения.
- **Медиа и поиск:** шифруемые вложения `AES-256-GCM` с квотами, ротацией ключей и magic-byte/EICAR проверками, голосовые сообщения (волна и скорость `1x / 1.5x / 2x`), глобальный поиск и фильтры по типам/авторам/датам.
- **Совместная работа:** задачи и чек-листы внутри чатов, отложенные (запланированные) сообщения с мгновенной отправкой, WebRTC аудио/видеозвонки с демонстрацией экрана.
- **Эксплуатация:** зашифрованное резервное копирование и транзакционное восстановление, аудит, SMTP/Slack/Telegram/Web Push уведомления, Prometheus-метрики и автоматизированная сборка Android APK.

## Быстрый старт

Требуются Node.js `>=22.18` и npm `>=10`.

```bash
npm ci
npm run dev
```

Откройте http://localhost:3000.

Для production-проверки и запуска:

```bash
npm run build
npm start
```

Docker Compose (PostgreSQL 16 + Redis 7): скопируйте `.env.example` в `.env`, задайте обязательные секреты и выполните `docker compose up -d --build`.

## Проверки

```bash
npm run build
npm run lint
npm test
npm run test:coverage
```

Playwright E2E запускается отдельно:

```bash
npm install --no-save @playwright/test
npx playwright install chromium
npx playwright test
```

## Структура

```text
.
├── android/          Android-приложение и Gradle
├── docs/             Руководства, архитектура, бенчмарки и OpenAPI 3.1
├── frontend/         Модульный PWA-клиент на ES2022
├── scripts/          Вспомогательные проверки frontend
├── src/              Серверные модули, безопасность и PostgreSQL-слой (22 таблицы)
├── tasks/            Сводный статус текущих задач
├── tests/            Unit-, integration-, PostgreSQL-, security-, perf- и E2E-тесты
├── server.ts         Точка входа сервера
├── package.json      Команды и зависимости (npm)
└── KRUG_ROADMAP.md   Перспективная дорожная карта развития
```

Подробности: [карта проекта](docs/PROJECT_STRUCTURE.md).

## Документация

Начните с [индекса документации](docs/README.md).

- [Установка и развертывание](docs/INSTALL.md)
- [Руководство пользователя](docs/for_users/README.md)
- [Руководство администратора](docs/for_admins/README.md)
- [Локальная разработка](docs/DEVELOPMENT.md)
- [Архитектура и рекомендации](docs/ARCHITECTURE_AND_RECOMMENDATIONS.md)
- [Тестирование и производительность](docs/testing_and_performance.md)
- [Бенчмарки](docs/BENCHMARKS.md)
- [OpenAPI 3.1](docs/openapi.yaml)
- [Дорожная карта развития](KRUG_ROADMAP.md)
- [Текущий статус задач](tasks/REPORT.md)

## Лицензия

См. [LICENSE](LICENSE).
