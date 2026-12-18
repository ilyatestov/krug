# Круг

**Круг** — командный мессенджер реального времени с веб-клиентом PWA и Android-оболочкой.

[![Krug CI](https://github.com/ilyatestov/krug/actions/workflows/ci.yml/badge.svg)](https://github.com/ilyatestov/krug/actions/workflows/ci.yml)
[![Android APK](https://github.com/ilyatestov/krug/actions/workflows/release-apk.yml/badge.svg)](https://github.com/ilyatestov/krug/actions/workflows/release-apk.yml)

## Технологии

- Сервер: Node.js `>=22.18`, TypeScript, Express 5.
- Реальное время: WebSocket (`ws`) и резервный SSE.
- API: REST и GraphQL.
- Веб-клиент: Vanilla JavaScript (ES modules), CSS и PWA; отдельная frontend-сборка не требуется.
- Android: Gradle-приложение с WebView-клиентом.
- Хранение: автономный локальный режим; PostgreSQL и Redis подключаются опционально.

## Возможности

- Регистрация, вход, сессии, TOTP 2FA и профиль.
- Личные и групповые чаты, каналы, папки, избранное и приглашения.
- Сообщения, ответы, реакции, пересылка, поиск, опросы и статусы прочтения.
- Вложения и голосовые сообщения.
- WebSocket с SSE fallback, PWA и офлайн-возможности клиента.
- Административные инструменты, аудит и резервное копирование.
- Android WebView-приложение и автоматизированная сборка APK.

Это краткий обзор, а не исчерпывающая спецификация. Контракты API описаны в `docs/openapi.yaml`.

## Быстрый старт

Требуются Node.js `>=22.18` и npm `>=10`.

```bash
npm ci
npm run dev
```

Откройте http://localhost:3000.

Production-запуск:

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

Docker: `docker compose up --build`. Перед внешним доступом замените пароли и секреты, настройте тома и сетевые правила.

## Структура

```text
.
├── android/       Android-приложение и Gradle
├── docs/          Руководства, архитектура, OpenAPI и эксплуатация
├── frontend/      PWA-клиент
├── src/           Серверные модули
├── tasks/         Рабочие материалы
├── tests/         Unit-, integration-, security-, performance- и E2E-тесты
├── server.ts      Точка входа сервера
├── package.json   Команды и зависимости
└── KRUG_ROADMAP.md Технический аудит и план работ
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

## Принципы разработки

- Не удаляйте модули без проверки импортов, маршрутов, тестов, ресурсов и CI.
- Сохраняйте совместимость API или документируйте миграцию.
- Не коммитьте секреты и runtime-данные.
- Сопровождайте исправления безопасности регрессионными тестами.
- Обновляйте документацию вместе с изменением поведения.

## Лицензия

См. [LICENSE](LICENSE).
