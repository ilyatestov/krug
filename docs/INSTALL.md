# Руководство по установке, настройке и развертыванию «Круг»

## 1. Требования
- **ОС**: Linux, macOS или Windows (WSL2).
- **Node.js**: `>= 22.18` (нативное выполнение TypeScript-файлов через `node server.ts`, встроенный тестовый runner `node:test` и `node:sqlite` для снимков резервных копий). SQLite-хранилище снимков включено по умолчанию; его можно отключить через `KRUG_SQLITE_ENABLED=0`.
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
| `KRUG_FILE_ENCRYPTION_KEY` | не задана (локальный ключ в `data/encryption.key`) | Секрет `AES-256-GCM` для файлов и резервных копий |
| `KRUG_REQUIRE_ENCRYPTION_KEY` | `0` | При `1` запуск завершается ошибкой, если `KRUG_FILE_ENCRYPTION_KEY` не задан |
| `KRUG_DATA_DIR` / `KRUG_BACKUP_DIR` | `./data` / `./data/backups` | Каталоги локального хранилища и снимков |
| `KRUG_AUTO_RESTORE` | `1` | Автовосстановление последнего снимка при запуске (`0` отключает) |
| `KRUG_ALLOWED_ORIGINS` | пусто | Разрешенные CORS/WebSocket `Origin` (поддерживаются маски `https://*.example.com`) |
| `KRUG_TRUST_PROXY` | `false` | Доверие `CF-Connecting-IP` / `Forwarded` / `X-Forwarded-*` за CDN и reverse proxy (`1`, `true`, `loopback` или число хопов) |
| `KRUG_JWT_EXPIRE_MINUTES` | `30` | Время жизни сессии в минутах |
| `KRUG_MAX_FILE_SIZE` | `20971520` | Максимальный размер файла в байтах (20 МБ) |
| `KRUG_GRAPHQL_INTROSPECTION` | авто (`0` при `NODE_ENV=production`) | Явное включение/отключение интроспекции GraphQL (`1`/`0`) |

Дополнительные интеграции (`SQL_HOST`/`SQL_USER`/`SQL_DB_NAME`, `KRUG_REDIS_URL`, `KRUG_GITHUB_*`, `KRUG_OIDC_*`, `KRUG_VAPID_*`, `KRUG_SMTP_*`) активируются только при заполнении соответствующих переменных в `.env`.

## 4. Запуск в Docker и Docker Compose

Для развертывания с PostgreSQL 16 и Redis 7 предусмотрены `Dockerfile` и `docker-compose.yml`:
```bash
docker compose up -d --build
```
Сервер поднимется на порту `3000`, подключит Postgres и Redis и начнет обслуживать веб-клиент и API.

> **Важно для production и Docker Compose:** Compose подхватывает `.env` автоматически и требует обязательного заполнения `POSTGRES_PASSWORD`, `KRUG_ADMIN_PASSWORD` и `KRUG_FILE_ENCRYPTION_KEY` (запуск без них прерывается с явной ошибкой). Значение `KRUG_REQUIRE_ENCRYPTION_KEY` в Compose по умолчанию равно `1`. Храните ключ шифрования в секретном хранилище или защищённой резервной копии отдельно от томов БД.

## 5. Развертывание в Cloud Run

- Точка запуска контейнера: `"start": "node server.ts"`.
- Сервер автоматически биндится к `0.0.0.0:$PORT` при наличии переменных `K_SERVICE`/`K_REVISION` (игнорируя некорректные значения `HOST`).
- Маршруты `/health`, `/`, `/ui` и статические файлы отвечают мгновенно, не дожидаясь ленивой гидратации PostgreSQL/Cloud SQL, чтобы healthcheck-пробы проходили без задержек.
- Рекомендуется задавать `KRUG_TRUST_PROXY=1`, `KRUG_FILE_ENCRYPTION_KEY`, `KRUG_REQUIRE_ENCRYPTION_KEY=1` и `KRUG_ADMIN_PASSWORD` в переменных среды сервиса.

## 6. Как работает связь GitHub, сервера (`krug-studio.ai.studio`) и Android APK

1. **Веб-приложение и API (`https://krug-studio.ai.studio`)**:
   - На сервере работает единый процесс Express (`server.ts`), который раздаёт интерфейс (`frontend/`), REST API, GraphQL, WebSocket (`/ws`) и резервный поток SSE (`/events`).
   - Исходный код в GitHub-репозитории `ilyatestov/krug` и опубликованная сборка в AI Studio / Cloud Run синхронизируются вручную: после изменений в AI Studio выполните **Publish**, а чтобы в GitHub появились те же файлы и исправленный пайплайн APK, отправьте коммит в ветку `main`.
2. **Android-оболочка (`android/`)**:
   - В `android/app/build.gradle` по умолчанию зашиты `KRUG_SERVER_URL = "https://krug-studio.ai.studio"` и `KRUG_FALLBACK_URLS` (резервные CDN/mirror-адреса через запятую).
   - APK не содержит устаревшую копию фронтенда: при запуске он открывает актуальный веб-интерфейс с выбранного сервера, добавляет заголовок `X-Requested-With: ru.krug.chat`, умеет сохранять вложения, снимать фото камерой, запрашивать разрешение микрофона (`RECORD_AUDIO`) только для доверенных доменов сервера (для записи голосовых сообщений) и синхронизировать тему.
   - Пользователь в любой момент может поменять основной адрес и резервные зеркала на экране входа или в **Профиль → Адрес сервера (Android)** без пересборки APK.

## 7. Сборка Android APK через GitHub Actions и Releases

1. **Автоматический релиз по тегу**:
   ```bash
   git tag v1.0.1
   git push origin v1.0.1
   ```
   Workflow `.github/workflows/release-apk.yml` соберёт `krug-v1.0.1.apk`, `krug-v1.0.1-debug.apk` и `SHA256SUMS.txt` и прикрепит их к GitHub Release.
2. **Ручной запуск (`workflow_dispatch`)**:
   - Откройте **Actions → Build & Release Android APK → Run workflow**.
   - Доступные входные параметры: `server_url` (по умолчанию `https://krug-studio.ai.studio`), `fallback_urls` (резервные адреса через запятую), `publish_release` (публиковать ли GitHub Release при ручном запуске) и `clean_gradle_cache` (собирать без восстановленного Gradle-кэша). Параметра `release_tag` в workflow нет: при ручном запуске версия и тег формируются автоматически как `1.0.<run_number>` и `v1.0.<run_number>`.
   - APK и `SHA256SUMS.txt` загружаются в артефакт **krug-android-apk**. При ручном запуске GitHub Release создаётся только если включён `publish_release`; при запуске по тегу `v*` релиз публикуется автоматически.
3. **Настройка Android SDK, лицензий и диагностика сбоев в CI**:
   - Workflow проверяет права на запись в `ANDROID_HOME` (и при необходимости разворачивает свежий SDK в `${RUNNER_TEMP}/android-sdk`), принудительно принимает лицензии через `sdkmanager --licenses`, ставит `platforms;android-35` и `build-tools;35.0.0`, а также записывает `sdk.dir` в `android/local.properties`.
   - В `android/app/build.gradle` зафиксированы `compileSdk 35`, `buildToolsVersion "35.0.0"` и отключена блокировка release-сборки линт-проверками; пароли хранилища ключей передаются через маскированные переменные окружения, а не в аргументах CLI.
   - При любом сбое Gradle подробный лог (`--stacktrace`) автоматически сохраняется в артефакт `krug-android-apk-build-log` (без раскрытия секретов) для мгновенной диагностики.
4. **Постоянная подпись релизного APK**: добавьте секреты `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` в настройках репозитория (**Settings → Secrets and variables → Actions**). Без них release APK подписывается временным ключом, который меняется от сборки к сборке.

## 8. Запуск своего мессенджера и настройка зеркал при блокировках (CDN / Reverse Proxy)

1. Разверните сервер одним из способов выше (локально на VPS с Node.js 22+, через `docker compose up -d --build` с PostgreSQL/Redis или в Cloud Run).
2. Настройте внешний домен и reverse proxy (Nginx / Caddy / Cloudflare):
   - Задайте в `.env` на сервере: `KRUG_TRUST_PROXY=1` и `KRUG_ALLOWED_ORIGINS=https://chat.example.com,https://*.mirror.example.com`.
   - Проксируйте `/ws` с поддержкой `Upgrade: websocket` и `Connection: upgrade`.
   - Для `/events` (SSE-резерв на случай блокировки WebSocket) отключите буферизацию (`proxy_buffering off;` в Nginx — сервер также выставляет `X-Accel-Buffering: no`).
3. Выпустите несколько зеркальных доменов (например, основной + CDN-прокси Cloudflare/резервный VPS) и укажите их в `KRUG_FALLBACK_URLS` при сборке APK или в диалоге **Адрес сервера (Android)** — при недоступности основного URL клиент переключится на следующее рабочее зеркало.
4. Отключить серверную загрузку превью ссылок при строгих правилах исходящего трафика можно переменной `KRUG_DISABLE_LINK_PREVIEW=1`.

## 9. Проверка и тестирование

```bash
npm run build
npm run lint
npm test
```
