# Задача 26: Отказоустойчивость Redis/WebSocket, RFC 8291 Push и очереди доставки

## Цель
Повысить надежность межсерверной доставки событий, push-уведомлений и внешних интеграций при сетевых сбоях и многопроцессном запуске.

## Подзадачи:
- [ ] Добавить в `RedisRespClient` (`src/redis.ts`) автоматический reconnect с exponential backoff и повторную подписку Pub/Sub каналов (`subSocket`), а также общий lookup сессий в Redis между инстансами
- [ ] Внедрить серверный WebSocket heartbeat (`ws.ping()` каждые 25–30 сек) и распределенный `presence` с TTL в `src/ws.ts`
- [ ] Доработать Web Push (`src/push.ts`, `src/db/repository.ts`): загрузка подписок из PostgreSQL при старте, удаление из БД при `DELETE /users/me/push-subscribe` и шифрование payload по стандарту RFC 8291 (ECDH + HKDF + AES-128-GCM)
- [ ] Вынести доставку вебхуков (`src/webhooks.ts`) и SMTP-писем (`src/mailer.ts`) в фоновую очередь с ретраями (exponential backoff) и фиксацией неуспешных доставок

## Статус: НОВАЯ ЗАДАЧА
