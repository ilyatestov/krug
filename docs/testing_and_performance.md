# Тестирование и производительность

## Быстрые проверки

```bash
npm run build
npm run lint
npm test
npm run test:coverage
```

`build` выполняет TypeScript-проверку через `tsc --noEmit`. Команда `lint` дополнительно проверяет синтаксис всех JavaScript-файлов в `frontend/` через `node --check`. ESLint пока не подключён, поэтому правила стиля и потенциальные логические ошибки JavaScript этой проверкой не выявляются.

## Состав тестов

- `tests/*.test.ts` — Node.js test runner: unit-, integration-, security- и performance-проверки.
- `tests/p0_*.test.ts` — регрессионные наборы для приоритетных исправлений безопасности.
- `tests/perf.test.ts`, `tests/security_perf.test.ts` — проверки производительности и защитных ограничений.
- `tests/e2e/` — браузерные сценарии Playwright; запускаются отдельно от `npm test`.

Точный перечень тестов определяется текущим содержимым `tests/`; этот обзор не заменяет список файлов и тестовых кейсов.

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

## Метрики

- `GET /health` — базовое состояние сервера.
- `GET /metrics` — внутренние метрики с административным доступом.
- `GET /metrics/prometheus` — экспорт метрик Prometheus согласно настройкам сервера.

Пороговые значения производительности следует фиксировать как измеренный baseline конкретного окружения. Результат локального теста не является универсальной гарантией latency или пропускной способности.
