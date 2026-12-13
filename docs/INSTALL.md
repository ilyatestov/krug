# Руководство по установке, настройке и развертыванию «Круг»

## 1. Требования
- **ОС**: Linux, macOS или Windows (WSL2).
- **Node.js**: `>= 22.18` (нативное выполнение TypeScript `node server.ts`, встроенные `node:sqlite` и `node:test`).
- **npm**: `>= 10`.
- **Базы данных**: для базовой работы не требуются — состояние сохраняется локально в `./data/`. Для горизонтального масштабирования можно подключить PostgreSQL (`SQL_*`) и Redis (`KRUG_REDIS_URL`).

## 2. Локальный запуск

```bash
# 1. Установка зависимостей по package-lock.json
npm ci

# 2. (Опционально) Настройка переменных окружения
cp .env.example .env

# 3. Запуск в режиме разработки
npm run dev

# Или проверка типов и продакшн-старт без сборщика
npm run build
npm start
```

Проверка после старта:
```bash
curl http://localhost:3000/health
```

## 3. Переменные окружения

| Переменная | По умолчанию | Описание |
|---|---|---|
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Порт и интерфейс прослушивания |
| `KRUG_ADMIN_PASSWORD` | пусто | Пароль для назначения администратора через `/auth/claim-admin` |
| `KRUG_FILE_ENCRYPTION_KEY` | `data/encryption.key` | Ключ `AES-256-GCM` для файлов; при `KRUG_REQUIRE_ENCRYPTION_KEY=1` должен быть задан явно |
| `KRUG_DATA_DIR` / `KRUG_BACKUP_DIR` | `./data` / `./data/backups` | Каталоги локального хранилища и снимков |
| `KRUG_AUTO_RESTORE` | `1` | Автовосстановление последнего снимка при запуске (`0` отключает) |
| `KRUG_ALLOWED_ORIGINS` | пусто | Разрешенные CORS/WebSocket `Origin` (поддерживаются маски `https://*.example.com`) |
| `KRUG_TRUST_PROXY` | `false` | Доверие `CF-Connecting-IP` / `Forwarded` / `X-Forwarded-*` за CDN и reverse proxy (`1`, `true`, `loopback` или число хопов) |
| `KRUG_JWT_EXPIRE_MINUTES` | `30` | Время жизни сессии в минутах |
| `KRUG_MAX_FILE_SIZE` | `20971520` | Максимальный размер файла в байтах (20 МБ) |

Дополнительные интеграции (`SQL_HOST`/`SQL_USER`/`SQL_DB_NAME`, `KRUG_REDIS_URL`, `KRUG_GITHUB_*`, `KRUG_OIDC_*`, `KRUG_VAPID_*`, `KRUG_SMTP_*`) активируются только при заполнении соответствующих переменных в `.env`.

## 4. Запуск в Docker и Docker Compose

Для развертывания с PostgreSQL 16 и Redis 7 предусмотрены `Dockerfile` и `docker-compose.yml`:
```bash
docker compose up -d --build
```
Сервер поднимется на порту `3000`, подключит Postgres и Redis и начнет обслуживать веб-клиент и API.

## 5. Развертывание в Cloud Run

- Точка запуска контейнера: `"start": "node server.ts"`.
- Сервер автоматически биндится к `0.0.0.0:$PORT` при наличии переменных `K_SERVICE`/`K_REVISION` (игнорируя некорректные значения `HOST`).
- Маршруты `/health`, `/`, `/ui` и статические файлы отвечают мгновенно, не дожидаясь ленивой гидратации PostgreSQL/Cloud SQL, чтобы healthcheck-пробы проходили без задержек.
- Рекомендуется задавать `KRUG_TRUST_PROXY=1`, `KRUG_SECRET_KEY` и `KRUG_FILE_ENCRYPTION_KEY` в переменных среды сервиса.

## 6. Мобильное приложение Android (APK через GitHub Releases)

Проект включает сборку Android APK (`android/`) на базе GitHub Actions:
1. **Релиз по тегу**:
   ```bash
   git tag v1.0.0
   git push origin v1.0.0
   ```
   Workflow `.github/workflows/release-apk.yml` соберёт `krug-v1.0.0.apk`, `krug-v1.0.0-debug.apk` и `SHA256SUMS.txt`.
2. **Ручной запуск**: **Actions → Build & Release Android APK → Run workflow** с указанием `server_url` и списка резервных CDN-зеркал `fallback_urls`.
3. **Постоянная подпись**: добавьте `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` в GitHub Secrets.
4. **Зеркала и настройки сервера в приложении**: на экране входа и в **Профиль → Адрес сервера (Android)** можно задать основной URL и список резервных CDN-зеркал (по одному в строке) для автоматического переключения при недоступности основного адреса.
5. **Проксирование через CDN / Nginx / Cloudflare**: включите `KRUG_TRUST_PROXY=1`, проксируйте `/ws` (Upgrade) и `/events` (отключите буферизацию `proxy_buffering off` — сервер также выставляет `X-Accel-Buffering: no`). Если прокси блокирует WebSocket, клиент автоматически перейдёт на SSE (`/events`).

## 7. Проверка и тестирование

```bash
npm run build
npm run lint
npm test
```
