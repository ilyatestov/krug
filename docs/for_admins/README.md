# Руководство администратора «Круг»

## 1. Получение прав администратора (первый запуск)
1. Зарегистрируйте первого пользователя через веб-интерфейс или `POST /auth/register`.
2. Откройте **Профиль → Стать администратором (первый запуск)** (или вызовите `POST /auth/claim-admin`).
3. После появления первого администратора открытое получение прав блокируется. Для последующих назначений требуется переменная окружения `KRUG_ADMIN_PASSWORD`.

## 2. Основные переменные окружения (`.env`)

| Переменная | Назначение |
|---|---|
| `PORT` / `HOST` | Порт и сетевой адрес сервера (по умолчанию `3000` / `0.0.0.0`). В Cloud Run (`K_SERVICE`) автоматически используется `0.0.0.0` и `PORT` среды. |
| `KRUG_SECRET_KEY` | Секрет для подписи сессий и токенов |
| `KRUG_ADMIN_PASSWORD` | Пароль для назначения администраторов через `/auth/claim-admin` |
| `KRUG_FILE_ENCRYPTION_KEY` | Постоянный секрет для `AES-256-GCM` шифрования файлов (при отсутствии сохраняется в `data/encryption.key`; с `KRUG_REQUIRE_ENCRYPTION_KEY=1` обязателен) |
| `KRUG_JWT_EXPIRE_MINUTES` | Срок жизни пользовательских сессий (по умолчанию `30`) |
| `KRUG_ALLOWED_ORIGINS` | Белый список CORS/WebSocket `Origin` через запятую (поддерживаются wildcard-домены `https://*.example.com`) |
| `KRUG_TRUST_PROXY` | Доверие заголовкам `CF-Connecting-IP`, `True-Client-IP`, `Forwarded`, `X-Forwarded-*` за CDN и reverse proxy (`1`, `true`, `loopback` или число хопов) |
| `KRUG_MAX_FILE_SIZE` | Ограничение размера загружаемого файла в байтах (по умолчанию 20 МБ) |
| `KRUG_DATA_DIR`, `KRUG_BACKUP_DIR`, `KRUG_LOG_DIR`, `KRUG_CACHE_DIR` | Каталоги локального хранилища, резервных копий, логов и файлового кэша |

## 3. Панель администратора в веб-интерфейсе
Кнопка **Админ** в шапке открывает сводную панель, где доступны:
- **Статистика в реальном времени**: количество пользователей (включая онлайн), чатов, сообщений и файлов.
- **Производительность**: `hits/misses/hit_rate` кэша, суммарное число запросов, потребление heap RAM и время рендера клиента.
- **Быстрые операции**:
  - *Очистить кэш* (`POST /admin/cache/clear`)
  - *Очистить старые файлы* по TTL (`POST /files/cleanup`)
  - *Экспорт аудита* в JSON (`GET /admin/audit/export`)
  - *Снимок БД* на диск (`POST /admin/backup`)
- **Модерация пользователей**: блокировка/разблокировка учётных записей с немедленным завершением всех активных сессий.
- **Управление вебхуками**: добавление и удаление подписок (Generic JSON, Slack, Telegram Bot) на события `new_message`, `security_alert`, `chat_created`, `member_added`, `file_uploaded`, `system_error`.
- **Просмотр журнала аудита и серверных логов**.

## 4. API-эндпоинты мониторинга и обслуживания
- `GET /health` — быстрый healthcheck (uptime, RAM, активные WebSocket и SSE подключения `ws_connections`, `sse_connections`). Не блокируется ленивым подключением к внешней БД.
- `GET /events` — резервный SSE-поток событий для сред, где прокси или корпоративный фаервол блокирует WebSocket Upgrade (`X-Accel-Buffering: no`, `Cache-Control: no-store`).
- `GET /metrics` — детальные метрики HTTP-маршрутов с нормализацией путей (`avg/p50/p95/max`) и кэша (требует права `admin`).
- `GET /metrics/prometheus` — экспорт в формате Prometheus (`krug_ws_connections`, `krug_sse_connections` и HTTP-метрики; требует `admin` или `KRUG_PUBLIC_PROMETHEUS=1`).
- `POST /files/rotate-keys` — ротация ключей шифрования файлов и перешифровка существующих объектов.
- `GET /admin/backups` и `POST /admin/backup/restore` — список и восстановление резервных копий.