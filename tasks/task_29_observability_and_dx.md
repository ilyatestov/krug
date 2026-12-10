# Задача 29: Наблюдаемость (Prometheus), OpenAPI-документация и зрелость CI/CD

## Цель
Подготовить проект к полноценной эксплуатации в продакшене за счет стандартного мониторинга, актуальных API-контрактов и воспроизводимых сборок.

## Подзадачи:
- [x] Добавить экспорт метрик в формате Prometheus (`/metrics/prometheus`, `text/plain; version=0.0.4`: uptime, счетчики HTTP/4xx/5xx, активные WS-сокеты, память, кэш; управление через `KRUG_PUBLIC_PROMETHEUS=1` или `requireAdmin`) и корреляционный заголовок `X-Request-Id` в `server.ts`
- [ ] Сгенерировать и поддерживать актуальную спецификацию OpenAPI 3.1 (`docs/openapi.yaml`) с интерактивным UI просмотра эндпоинтов
- [x] Зафиксировать `package-lock.json` для детерминированных сборок (`npm ci` в `Dockerfile` и GitHub Actions) и удалить неиспользуемый `capacitor.config.ts`
- [ ] Расширить `.github/workflows/ci.yml`: отдельный job для Playwright E2E-тестов (`tests/e2e/krug.e2e.spec.ts`), прогон интеграционных тестов с PostgreSQL/Redis сервис-контейнерами и сборка/публикация Docker-образа

## Статус: ЧАСТИЧНО ВЫПОЛНЕНО (Блок 5)
