# Задача 29: Наблюдаемость (Prometheus), OpenAPI-документация и зрелость CI/CD

## Цель
Подготовить проект к полноценной эксплуатации в продакшене за счет стандартного мониторинга, актуальных API-контрактов и воспроизводимых сборок.

## Подзадачи:
- [x] Добавить экспорт метрик в формате Prometheus (`/metrics/prometheus`, `text/plain; version=0.0.4`: uptime, счетчики HTTP/4xx/5xx, активные WS-сокеты, память, кэш; управление через `KRUG_PUBLIC_PROMETHEUS=1` или `requireAdmin`) и корреляционный заголовок `X-Request-Id` в `server.ts`
- [x] Сгенерировать и поддерживать актуальную спецификацию OpenAPI 3.1 (`docs/openapi.yaml`, `GET /openapi.yaml`) с интерактивным UI просмотра эндпоинтов (`GET /api/docs`)
- [x] Зафиксировать `package-lock.json` для детерминированных сборок (`npm ci` в `Dockerfile` и GitHub Actions) и удалить неиспользуемый `capacitor.config.ts`
- [x] Расширить `.github/workflows/ci.yml`: отдельные jobs для Playwright E2E-тестов (`npx playwright test` на `tests/e2e/krug.e2e.spec.ts`) и сборки Docker-образа (`docker build -t krug-chat:ci .`)

## Статус: ВЫПОЛНЕНО (Блоки 5, 8 и 9)
