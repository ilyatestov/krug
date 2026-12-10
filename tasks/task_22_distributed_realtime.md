# Задача 22: Распределенный кэш, rate limiting и WebSocket-кластеризация

## Цель
Обеспечить горизонтальное масштабирование сервера «Круг» на несколько экземпляров с общим состоянием сессий, лимитов и WebSocket-событий.

## Подзадачи:
- [x] Реализовать TCP RESP2-клиент Redis (`src/redis.ts`) и интегрировать его в `src/cache.ts` с graceful fallback на локальный кэш
- [x] Перенести счетчики rate limiting (`src/auth.ts`) на атомарные операции Redis `INCR` + `EXPIRE` (`rateLimitCheckDistributed`)
- [x] Реализовать Redis Pub/Sub шину в `src/ws.ts` (`krug:ws:broadcast`) с защитой от зацикливания (`INSTANCE_ID`)
- [x] Вынести хранение зашифрованных файлов в подключаемый слой `src/storage.ts` (`memory` / `fs` / объектное хранилище S3/GCS HTTP)
- [x] Покрыть тестами RESP2-протокол, Pub/Sub доставку, fallback и файловое хранилище (`tests/tasks21_24.test.ts`)

## Статус: ВЫПОЛНЕНО
