# Задача 26: Отказоустойчивость Redis/WebSocket, RFC 8291 Push и очереди доставки

## Цель
Повысить надежность межсерверной доставки событий, push-уведомлений и внешних интеграций при сетевых сбоях и многопроцессном запуске.

## Подзадачи:
- [x] Добавить в `RedisRespClient` (`src/redis.ts`) автоматический reconnect с exponential backoff и повторную подписку Pub/Sub каналов (`subSocket`)
- [x] Внедрить серверный WebSocket heartbeat (`ws.ping()` каждые 30 сек, Блок 2) и распределенный `presence` с TTL 90 сек в Redis в `src/ws.ts` (Блок 6)
- [x] Доработать Web Push (`src/push.ts`, `src/db/repository.ts`): загрузка и удаление подписок в PostgreSQL (`loadPushSubscriptionsFromDb`, `deletePushSubscriptionInDb`), а также шифрование payload по стандарту RFC 8291 (`aes128gcm`: ECDH + HKDF-SHA256 + AES-128-GCM)
- [x] Добавить фоновый механизм ретраев доставки вебхуков с экспоненциальным backoff при сбоях сети и HTTP 5xx/429/408 (`src/webhooks.ts`)
- [x] Добавить очередь с ретраями и хранением статусов для отправки SMTP-писем (`src/mailer.ts`, `GET /admin/smtp-deliveries`) и общий lookup сессий между инстансами в Redis (`src/auth.ts`, `src/ws.ts`)

## Статус: ВЫПОЛНЕНО (Блоки 6 и 8)
