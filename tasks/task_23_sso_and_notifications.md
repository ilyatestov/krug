# Задача 23: Внешняя аутентификация (OAuth 2.0 / OIDC) и каналы уведомлений

## Цель
Добавить вход через внешние провайдеры и полноценную доставку уведомлений за пределы открытой вкладки браузера.

## Подзадачи:
- [x] Реализовать вход через Firebase Auth (Google Sign-In) и OAuth 2.0 / OIDC (GitHub / корпоративный IdP) с привязкой аккаунта (`src/oauth.ts`, `src/lib/firebase-admin.ts`, `frontend/app.js`)
- [x] Добавить поддержку Web Push уведомлений: VAPID P-256 ключи и ES256 JWT (`src/push.ts`), UI подписки в профиле и обработчики `push`/`notificationclick` в `frontend/sw.js`
- [x] Подключить нулевозависимый SMTP-транспорт (`src/mailer.ts`) с защитой от инъекции заголовков для security-алертов и упоминаний `@username`
- [x] Добавить шаблоны форматирования вебхуков для Slack и Telegram Bot API поверх `src/webhooks.ts` и выбор канала в админ-панели
- [x] Покрыть тестами одноразовый CSRF `state`, привязку аккаунтов, VAPID, SMTP и шаблоны Slack/Telegram (`tests/tasks21_24.test.ts`)

## Статус: ВЫПОЛНЕНО
