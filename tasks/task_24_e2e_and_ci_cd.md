# Задача 24: E2E-тестирование (Playwright), CI/CD и контейнеризация

## Цель
Автоматизировать проверку UI, безопасности, типов и сборки в пайплайне непрерывной интеграции.

## Подзадачи:
- [x] Добавить `Dockerfile` (multi-stage, non-root пользователь `krug`) и `docker-compose.yml` (приложение + PostgreSQL 16 + Redis 7)
- [x] Настроить GitHub Actions pipeline (`.github/workflows/ci.yml`: `npm ci`, `npm run lint`, `npm test`, `npm run test:coverage`, `npm audit --audit-level=high`)
- [x] Написать E2E-тесты на Playwright (`playwright.config.ts`, `tests/e2e/krug.e2e.spec.ts`) для основных пользовательских сценариев
- [x] Настроить автоматический контроль обновлений зависимостей (`.github/dependabot.yml`)
- [x] Добавить генерацию отчета покрытия кода (`npm run test:coverage` на базе `node --experimental-test-coverage`)

## Статус: ВЫПОЛНЕНО
