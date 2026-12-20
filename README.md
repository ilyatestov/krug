# Круг

**Круг** — командный мессенджер реального времени: веб-клиент PWA, серверное REST/GraphQL API и Android-оболочка на WebView.

[![Krug CI](https://github.com/ilyatestov/krug/actions/workflows/ci.yml/badge.svg)](https://github.com/ilyatestov/krug/actions/workflows/ci.yml)
[![Android APK](https://github.com/ilyatestov/krug/actions/workflows/release-apk.yml/badge.svg)](https://github.com/ilyatestov/krug/actions/workflows/release-apk.yml)

## Технологии

- **Runtime:** Node.js `>=22.18`, TypeScript, Express 5.
- **API и realtime:** REST, GraphQL, WebSocket (`ws`) и SSE fallback.
- **Web/PWA:** Vanilla JavaScript (нативные ES modules), CSS, Service Worker; отдельная frontend-сборка не требуется.
- **Android:** Gradle-приложение с WebView.
- **Данные:** локальное хранилище и резервные снимки; PostgreSQL и Redis подключаются конфигурацией для соответствующих сценариев.

## Возможности

- Учётные записи, сессии, TOTP 2FA и профили.
- Личные и групповые чаты, каналы, папки, рабочие пространства.
- Сообщения, ответы, реакции, пересылка, поиск, опросы и статусы прочтения.
- Вложения, голосовые и запланированные сообщения.
- WebSocket/SSE, PWA и офлайн-возможности.
- Администрирование, аудит и резервное копирование.
- Android WebView-клиент и автоматизированная сборка APK.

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

Перед публичным развертыванием настройте секреты, постоянное хранилище и параметры безопасности. Не используйте демонстрационные значения секретов из примеров.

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

Docker: `docker compose up --build`. Перед внешним доступом задайте секреты, настройте постоянные тома и сетевые правила.

## Структура

```text
.
├── android/       Android-приложение и Gradle
├── docs/          Руководства, архитектура, OpenAPI и эксплуатация
├── frontend/      PWA-клиент на ES modules
├── scripts/       Вспомогательные проверки
├── src/           Серверные модули и PostgreSQL-слой
├── tasks/         План работ и отчёт о ходе задач
├── tests/         Unit-, integration-, security-, performance- и E2E-тесты
├── server.ts      Точка входа сервера
├── package.json   Команды и зависимости
└── KRUG_ROADMAP.md Техническая дорожная карта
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
- [FAQ](docs/faq_and_troubleshooting.md)
- [OpenAPI 3.1](docs/openapi.yaml)
- [Дорожная карта](KRUG_ROADMAP.md)
- [Технический журнал задач](tasks/REPORT.md)

## Принципы разработки

- Не удаляйте модули без проверки импортов, маршрутов, тестов, ресурсов и CI.
- Сохраняйте совместимость API или документируйте миграцию.
- Не коммитьте секреты, runtime-данные и результаты локальных запусков тестов.
- Сопровождайте исправления безопасности регрессионными тестами.
- Обновляйте документацию вместе с изменением поведения.

## Лицензия

См. [LICENSE](LICENSE).
