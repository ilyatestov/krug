# Руководство администратора

## Запуск и требования
- Node.js 22+
- npm

```bash
npm install
npm run dev
```

## Переменные окружения (`.env.example`)
- `KRUG_SECRET_KEY` — ключ подписи/сессий
- `KRUG_ADMIN_PASSWORD` — опциональный пароль для назначения администратора через `POST /auth/claim-admin`
- `KRUG_FILE_ENCRYPTION_KEY` — секрет для шифрования загруженных файлов (AES-256-GCM; при отсутствии генерируется эфемерный ключ в памяти)
- `KRUG_JWT_EXPIRE_MINUTES` — время жизни сессии (по умолчанию `30`)
- `KRUG_ALLOWED_ORIGINS` — разрешенные CORS-источники (через запятую)
- `KRUG_MAX_FILE_SIZE` — максимальный размер загружаемого файла в байтах
- `KRUG_CACHE_DIR`, `KRUG_LOG_DIR`, `KRUG_BACKUP_DIR` — директории для файлового кэша, ротируемых логов и резервных копий

## Управление и мониторинг
- Первый пользователь может получить права администратора через интерфейс ("Стать администратором") или `POST /auth/claim-admin` (после появления администратора открытое получение прав блокируется).
- `GET /health` — проверка состояния сервиса, памяти и WebSocket-подключений.
- `GET /metrics` — детальные перцентили времени отклика API и статистика кэша (только для администратора).
- `GET /admin/audit`, `GET /admin/audit/export`, `GET /admin/logs` — журнал аудита, его JSON-экспорт и серверные логи на диске.
- `POST /admin/cache/clear`, `POST /admin/cache/flush`, `POST /files/cleanup` — управление кэшем и очистка просроченных файлов по TTL.
- `GET /admin/backup`, `GET /admin/backups`, `POST /admin/backup`, `POST /admin/backup/restore` — создание, просмотр и восстановление снимков данных.
- `POST /admin/users/{id}/block` — блокировка пользователя с завершением всех его сессий.