# Локальная разработка

## Требования

- Node.js `>=22.18` и npm `>=10`.
- Git.
- Для браузерных E2E — Playwright и Chromium.
- Для Android — JDK и Android SDK.

## Первый запуск

```bash
npm ci
cp .env.example .env
npm run dev
```

Сервер по умолчанию доступен на http://localhost:3000. Файл `.env` не обязателен для базового локального режима; описание переменных находится в [примере окружения](../.env.example) и [руководстве по установке](INSTALL.md).

## Команды

| Команда | Назначение |
|---|---|
| `npm run dev` | Запуск через tsx |
| `npm start` | Запуск Node.js |
| `npm run build` | Проверка TypeScript через `tsc --noEmit` |
| `npm run lint` | TypeScript-проверка, ESLint для `frontend/` и дополнительные frontend-проверки |
| `npm test` | Node.js test runner по `tests/*.test.ts` |
| `npm run test:coverage` | Те же тесты с покрытием |
| `npx playwright test` | Браузерные E2E из `tests/e2e/` |

Для Docker Compose сначала скопируйте `.env.example` в `.env` и задайте обязательные секреты: `POSTGRES_PASSWORD`, `KRUG_ADMIN_PASSWORD` и `KRUG_FILE_ENCRYPTION_KEY`.

## Рабочий цикл

1. Создайте отдельную ветку от актуальной `main`.
2. Изучите модуль, его импорты, маршруты, конфигурацию и тесты.
3. Делайте небольшие логически связанные изменения.
4. Добавляйте регрессионные тесты на исправляемое поведение.
5. Запустите `npm run build`, `npm run lint`, `npm test` и `npm run test:coverage`.
6. Для UI и клиентских сценариев запустите Playwright; для изменений контейнера проверьте Docker build.
7. Обновите документацию и создайте PR с описанием рисков и фактически выполненных проверок.

## Зависимости и frontend

Инструменты разработки (`typescript`, `tsx`, `eslint`, `drizzle-kit`, типы) находятся в `devDependencies`. Статический frontend не использует отдельный bundler. Серверная Firebase Auth-интеграция использует `firebase-admin`; не добавляйте клиентский пакет `firebase` без реального импортирующего кода и обоснования.

## Безопасность

Не коммитьте `.env`, ключи, keystore, service-account JSON, пользовательские данные или runtime-каталоги. Не используйте демонстрационные секреты в публичном развертывании. Не отключайте TLS- и origin-проверки ради обхода ошибок. Не удаляйте файлы до проверки статических и динамических ссылок, ресурсов PWA/Android и CI.
