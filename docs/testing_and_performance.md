# Тестирование и производительность

## Основные проверки

```bash
npm run build
npm run lint
npm test
npm run test:coverage
```

- `build` выполняет TypeScript-проверку через `tsc --noEmit`.
- `lint` выполняет TypeScript-проверку, ESLint для `frontend/` и дополнительные проверки JavaScript-клиента из `scripts/lint-frontend.mjs`.
- `test` запускает Node.js test runner по шаблону `tests/*.test.ts`.
- `test:coverage` повторяет набор с измерением покрытия.

## Состав тестов

- `tests/*.test.ts` — unit-, integration-, security- и performance-проверки.
- `tests/p0_*.test.ts`, `tests/p1_*.test.ts`, `tests/p2_*.test.ts`, `tests/p3_*.test.ts` — регрессионные наборы по этапам работ.
- `tests/e2e/` — браузерные сценарии Playwright; они запускаются отдельно от `npm test`.

Точный перечень тестов определяется текущим содержимым `tests/`; этот обзор не заменяет сами тесты и их assertions.

## Playwright E2E

```bash
npm install --no-save @playwright/test
npx playwright install chromium
npx playwright test
```

CI устанавливает браузер с системными зависимостями и запускает E2E после основного набора проверок.

## Docker

CI дополнительно собирает Docker-образ. Локальная проверка:

```bash
docker build -t krug-chat:local .
```

## Метрики и интерпретация

- `GET /health` — базовое состояние сервера.
- `GET /metrics` — внутренние метрики с административным доступом.
- `GET /metrics/prometheus` — экспорт метрик Prometheus согласно настройкам сервера.

Пороговые значения производительности следует фиксировать как измеренный baseline конкретного окружения. Результат локального теста не является универсальной гарантией latency или пропускной способности. Не публикуйте в документации реальные токены, URL с секретами, пользовательские данные или значения production-конфигурации.
