# Локальная разработка

## Требования

- Node.js `>=22.18`, npm `>=10`.
- Git.
- Для E2E — Playwright и Chromium.
- Для Android — JDK и Android SDK.

## Первый запуск

```bash
npm ci
cp .env.example .env
npm run dev
```

Сервер по умолчанию доступен на http://localhost:3000. Файл `.env` необязателен для базового локального режима; описание переменных находится в `.env.example` и [руководстве по установке](INSTALL.md).

## Команды

| Команда | Назначение |
|---|---|
| `npm run dev` | Запуск через tsx |
| `npm start` | Запуск Node.js |
| `npm run build` | Проверка TypeScript |
| `npm run lint` | Проверяет TypeScript через `tsc --noEmit` и синтаксис всех JS-файлов в `frontend/` через `node --check`; ESLint пока не подключён |
| `npm test` | Node.js tests по шаблону `tests/*.test.ts` |
| `npm run test:coverage` | Те же тесты с покрытием |
| `npx playwright test` | Отдельные браузерные E2E из `tests/e2e/` |

Docker: перед `docker compose up --build` скопируйте `.env.example` в `.env` и задайте обязательные `POSTGRES_PASSWORD`, `KRUG_ADMIN_PASSWORD` и `KRUG_FILE_ENCRYPTION_KEY` (в Compose также включён `KRUG_REQUIRE_ENCRYPTION_KEY=1`), затем настройте постоянные тома и сетевые правила.

Инструменты разработки и проверки (`@types/*`, `typescript`, `tsx`, `drizzle-kit`) находятся в `devDependencies`: обычный `npm ci` устанавливает их для разработки и CI, а Docker runtime использует `npm ci --omit=dev`. Клиентский пакет `firebase` не нужен статическому frontend; серверная Firebase Auth-интеграция использует `firebase-admin`. Версия `@firebase/database-compat` зафиксирована через `overrides` на `2.1.6`, чтобы сохранить заявленную совместимость с Node.js 22; обновляйте этот pin только после проверки движка зависимостей и Firebase Admin на Node 22.

## Рабочий цикл

1. Создайте отдельную ветку от актуальной `main`.
2. Изучите модуль, его импорты, маршруты и тесты.
3. Делайте небольшие логически связанные изменения.
4. Добавляйте регрессионные тесты.
5. Запустите build, lint и unit/integration/security tests; для UI — Playwright.
6. Проверьте Docker build, если менялись сервер, зависимости или контейнер.
7. Обновите документацию и создайте PR с описанием рисков и проверок.

## Безопасность

Не коммитьте `.env`, ключи, keystore, service-account JSON, пользовательские данные или runtime-каталоги. Не используйте демонстрационные секреты в публичном развертывании. Не отключайте TLS- и origin-проверки ради обхода ошибок. Не удаляйте файлы до проверки статических и динамических ссылок, ресурсов PWA/Android и CI.
