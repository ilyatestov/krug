# KRUG MASTER ROADMAP — Аудит и дорожная карта развития

**Репозиторий:** `https://github.com/ilyatestov/krug`  
**Целевой профиль развёртывания:** Cloud Run или Docker с опциональными PostgreSQL и Redis (с сохранением автономного режима без внешних БД).  
**Принцип развития:** постепенная модульная модернизация существующего стека (**Node.js >= 22.18 + Express 5 + TypeScript + `ws`/SSE + Drizzle/PostgreSQL + Vanilla ES2022 PWA + Android WebView**) без переписывания ради смены технологий.

> **Статус документа:** Фаза 0 (**P0-1, P0-2, P0-3, P0-4**), Фаза 1 (**P1-1, P1-2, P1-3**), Фаза 2 (**P2-1**) и **P3-1** (отложенные сообщения) завершены и покрыты тестами (`tests/p0_1_session_security.test.ts`, `tests/p0_2_realtime_ticket_security.test.ts`, `tests/p0_3_backup_security.test.ts`, `tests/p0_4_postgres_consistency.test.ts`, `tests/p1_1_graphql_security.test.ts`, `tests/p1_2_frontend_modular.test.ts`, `tests/p1_3_realtime_sync_perf.test.ts`, `tests/p2_1_ux_a11y_pwa.test.ts`, `tests/p3_1_scheduled_messages.test.ts`, `tests/perf.test.ts`, `tests/block4.test.ts`). Следующие плановые фичи — **P3-2+**.

---

## 1. Резюме актуального состояния

Аудит актуального кода подтверждает, что значительная часть базовой защиты и оптимизаций в проекте **уже реализована**:
- пароли хешируются асинхронным `PBKDF2-HMAC-SHA256` (`120 000` итераций, `timingSafeEqual`) в `src/auth.ts`;
- файлы шифруются потоковым `AES-256-GCM` с поддержкой ротации ключей (`POST /files/rotate-keys`), magic bytes и EICAR-проверками в `src/files.ts`;
- исходящие запросы в предпросмотрах ссылок (`src/linkPreview.ts`) и вебхуках (`src/webhooks.ts`) защищены от `SSRF` (блокировка приватных IP, редиректов и DNS-резолвинга во внутренние сети);
- `src/store.ts` поддерживает вторичные O(1)-индексы (`membersByChat`, `chatsByUser`, `messagesByChat`, `filesByUser`, `filesByChat`, `userAvatarOwnersByFileId`, `chatAvatarOwnersByFileId`);
- браузерный клиент (`frontend/api.js`) хранит bearer-токен только в памяти и опирается на `HttpOnly` cookie `krug_session`.

Ниже зафиксированы выявленные **реальные проблемы**, **потенциальные уязвимости**, **архитектурные ограничения**, **UX-недостатки** и **идеи будущих функций** по итогам прямой проверки исходников.

---

## 2. Классификация находок по типам

### 2.1. Подтверждённые дефекты

| ID | Приоритет | Файл, функция и строки | Суть проблемы | Риск |
|---|---|---|---|---|
| **DEF-01** | **P0 (Исправлено)** | `src/auth.ts` — `validateSession`, `validateSessionAsync`; `src/db/repository.ts` — `fetchUserByIdFromDb` | Исправлено: отсутствующий пользователь отклоняется fail-closed; при активной PostgreSQL статус догружается из БД и неактивные/удалённые пользователи вытесняются из кэша и Redis | Закрыто в P0-1 |
| **DEF-02** | **P0 (Исправлено)** | `src/auth.ts` — `verifyCsrfTokenAsync`, `GET /auth/csrf-token` | Исправлено: CSRF-токены сохраняются через `await redis.set` и проверяются асинхронно через `verifyCsrfTokenAsync` напрямую из Redis (с локальным fallback при недоступности Redis) | Закрыто в P0-1 |
| **DEF-03** | **P0 (Исправлено)** | `src/ws.ts` — `disconnectRealtimeSessions`; `src/auth.ts`; `src/users.ts`; `frontend/realtime.js`, `frontend/app.js` | Исправлено: WS/SSE привязываются к `tokenHash`; `logout`/`DELETE /sessions/:id` закрывают только отозванную сессию (`4401`/`session_revoked`), а `block`/массовый сброс — все сокеты пользователя локально и через Redis Pub/Sub | Закрыто в P0-1 |
| **DEF-04** | **P0 (Исправлено)** | `src/backup.ts`, `src/push.ts`, `src/store.ts` | Исправлено: `db.pushSubscriptions` включены в `StoreSnapshot` (экспорт/импорт с запечатыванием ключей), а `data/push-subscriptions.json` шифруется `AES-256-GCM` | Закрыто в P0-3 |
| **DEF-05** | **P0 (Исправлено)** | `src/db/repository.ts` — `buildUserUpsertConflictSet`, `upsertUser` | Исправлено: конфликтное обновление таблицы `users` обновляет `passwordHash` и `salt`, обеспечивая корректную репликацию смены/миграции пароля в PostgreSQL | Закрыто в P0-4 |
| **DEF-06** | **P1 (Исправлено)** | `android/app/src/main/java/com/krug/chat/MainActivity.java` — `KrugAndroidBridge.saveBase64File` | Исправлено: добавлены проверка runtime-разрешения `WRITE_EXTERNAL_STORAGE` (с fallback в `getExternalFilesDir` при отказе), стриминговое декодирование `Base64InputStream` на фоновом потоке и ограничение размера | Закрыто в P0-2 |

### 2.2. Потенциальные уязвимости

| ID | Приоритет | Файл, функция и строки | Суть проблемы | Риск |
|---|---|---|---|---|
| **SEC-01** | **P0 (Исправлено)** | `src/ws.ts`; `src/auth.ts`; `frontend/realtime.js` | Исправлено: `?token=` отклонён (`4401` / `401`); введены одноразовые тикеты `POST /auth/realtime-ticket` (TTL 30 сек, привязка к `tokenHash`), поддержка `HttpOnly` cookie и заголовка `Authorization: Bearer` | Закрыто в P0-2 |
| **SEC-02** | **P0 (Исправлено)** | `android/app/src/main/java/com/krug/chat/MainActivity.java` — `shouldOverrideUrlLoading`, `KrugAndroidBridge` | Исправлено: внешние `http`/`https` ссылки открываются во внешнем браузере; все чувствительные методы `KrugAndroidBridge` проверяют `isBridgeOriginTrusted()` (схема, хост, порт) | Закрыто в P0-2 |
| **SEC-03** | **P0 (Исправлено)** | `android/app/src/main/java/com/krug/chat/MainActivity.java` — `onReceivedSslError`; `AndroidManifest.xml`, `network_security_config.xml` | Исправлено: удалён `handler.proceed()`, все SSL-ошибки отменяются (`handler.cancel()`); `usesCleartextTraffic="false"` и `network_security_config.xml` разрешают HTTP только для `localhost`/`127.0.0.1`/`10.0.2.2` | Закрыто в P0-2 |
| **SEC-04** | **P0 (Исправлено)** | `src/backup.ts`, `src/cryptoKeys.ts`, `src/users.ts` | Исправлено: ручные, авто-бэкапы, `GET /admin/backup` и SQLite `krug_state` шифруются `AES-256-GCM` (HKDF), а `password_hash`, `salt`, `two_factor_secret`, `sessions`, `webhooks.secret` и `pushSubscriptions` удалены из открытой части снимка в `sealed_secrets` (с поддержкой совместимости старых v1-снимков) | Закрыто в P0-3 |
| **SEC-05** | **P1 (Исправлено)** | `src/graphql.ts` — `validateGraphqlQuery`, `analyzeGraphqlDocument`, `POST /graphql` | Исправлено: добавлен AST-парсинг и валидация (`parse` с лимитом токенов, `validate`), ограничения глубины (`<= 8`), алиасов (`<= 15`), числа полей и стоимости запроса, проверка цикличных фрагментов и отключение интроспекции по умолчанию при `NODE_ENV=production` (`KRUG_GRAPHQL_INTROSPECTION=1` для явного включения) | Закрыто в P1-1 |
| **SEC-06** | **P0 (Исправлено)** | `docker-compose.yml`, `.env.example`, `docs/INSTALL.md`, `docs/DEVELOPMENT.md` | Исправлено: удалён слабый пароль по умолчанию `krug_dev_password`; Compose требует явных `POSTGRES_PASSWORD`, `KRUG_ADMIN_PASSWORD`, `KRUG_FILE_ENCRYPTION_KEY` и включает `KRUG_REQUIRE_ENCRYPTION_KEY=1` | Закрыто в P0-4 |

### 2.3. Архитектурные ограничения и производительность

| ID | Приоритет | Файл, функция и строки | Суть ограничения | Риск и влияние |
|---|---|---|---|---|
| **ARCH-01** | **P0 (Исправлено)** | `src/db/repository.ts`, `src/auth.ts`, `src/chatService.ts`, `src/chat.ts`, `src/messageRoutes.ts`, `src/polls.ts`, `src/users.ts`, `src/files.ts`, `src/graphql.ts` | Исправлено: критичные мутации выполняются через `await` и транзакции PostgreSQL с DB sequences (`nextval(pg_get_serial_sequence(...))`) и fail-closed откатом (`503`) до изменения RAM; добавлена межрепликовая догрузка чатов/сообщений/пользователей | Закрыто в P0-4 |
| **ARCH-02** | **P0 (Исправлено)** | `src/backup.ts`, `src/users.ts` | Исправлено: добавлены неблокирующие `exportStoreSnapshotAsync`, `flushPersistenceAsync` с коалесцированием и `saveBackupSnapshotToDiskAsync`; автосброс больше не читает `.enc` файлы с диска (`includeExternalFileData: false`) | Закрыто в P0-3 |
| **ARCH-03** | **P1 (Исправлено)** | `frontend/app.js`, `frontend/state.js`, `frontend/auth-ui.js`, `frontend/chat-header.js`, `frontend/composer.js`, `frontend/feed.js`, `frontend/message-item.js`, `frontend/lightbox.js`, `frontend/realtime-events.js`, `frontend/format-*.js`, `frontend/modals/*.js`, `eslint.config.mjs` | Исправлено: `app.js`, `modals.js` и `format.js` декомпозированы на 32 ES2022-модуля (`<= 580` строк каждый, однонаправленный граф без циклов); добавлен ESLint и контроль размера файлов в `npm run lint` и `sw.js` | Закрыто в P1-2 |
| **ARCH-04** | **P1 (Исправлено)** | `src/ws.ts` — `sendToUser`, `computeUserReplay`, `evaluateBackpressure`; `frontend/realtime.js`, `frontend/feed.js`, `frontend/app.js` | Исправлено: введены монотонные `seq` и `instance_id` событий, буфер воспроизведения на 200 событий для WS (`since_seq` / `resume`) и SSE (`Last-Event-ID`), клиентский `syncChatDelta` по `?after_id=`, дедупликация `seq`, а также защита от backpressure (`> 64 KB` пропуск `typing`, `> 512 KB` закрытие `4408` / сброс медленного SSE с catch-up) | Закрыто в P1-3 |
| **ARCH-05** | **P1 (Исправлено)** | `src/store.ts`, `src/db/repository.ts`, `src/logging.ts`, `src/users.ts`, `src/polls.ts`, `src/graphql.ts` | Исправлено: добавлены вторичные O(1)-индексы `notificationsByUser`, `unreadNotificationsByUser`, `pollVotesByPollUser`, `groupMembersByGroup`/`groupMembersByUser`, `auditLogByUser`, `onlineUserIds` и O(1)-счётчик `activeMessagesCount` (`stats` / `/admin/stats`); замеры до/после зафиксированы в `docs/BENCHMARKS.md` | Закрыто в P1-3 |

### 2.4. UX-недостатки и PWA

| ID | Приоритет | Файл / область | Суть недостатка |
|---|---|---|---|
| **UX-01** | **P2 (Исправлено)** | `frontend/index.html`, `frontend/styles.css` | Исправлено: мобильные кнопки в шапке, действиях чата, реакциях, опросах, панели форматирования и эмодзи приведены к `>= 44×44 px`; модальные окна открываются выдвижной нижней панелью (bottom sheet) с ручкой и safe-area отступом; суммарная высота шапки на мобильных — `96px` (`<= 15%` от `667px`) |
| **UX-02** | **P2 (Исправлено)** | `frontend/ui.js`, `frontend/lightbox.js`, `frontend/composer.js`, `frontend/modals/user-modals.js`, `frontend/auth-ui.js`, `frontend/format-storage.js`, `frontend/styles.css` | Исправлено: добавлены фокус-ловушка `Tab`/`Shift+Tab` и возврат фокуса для модальных окон и lightbox, стрелочная навигация и возврат фокуса по `Escape` в пикере эмодзи, `animation: none !important` в `prefers-reduced-motion`, а также настройки масштаба текста (`sm`/`md`/`lg`) и сворачивания боковой панели на десктопе |
| **UX-03** | **P2 (Исправлено)** | `frontend/sw.js`, `frontend/pwa.js`, `frontend/index.html`, `frontend/styles.css` | Исправлено: `CACHE_NAME` обновлён до `krug-shell-v15`, добавлен `/ui` в `SHELL_ASSETS`, безусловный `self.skipWaiting()` убран из `install` и перенесён на обработчик `message` (`SKIP_WAITING`), добавлен баннер обновления PWA `#swUpdateBanner` с кнопками «Обновить» и «Позже» |

### 2.5. Идеи будущих функций (P3 — бэклог)

- **Коммуникации:** цепочки обсуждений (Threads), отложенные/запланированные сообщения, голосовые и видеозвонки (WebRTC) с демонстрацией экрана, улучшенная работа с голосовыми (ускорение `1.5x`/`2x`, визуализация волны).
- **Поиск и совместная работа:** фильтры поиска по датам/участникам/типам вложений, задачи/чек-листы и заметки внутри чатов, база знаний.
- **Администрирование и расширяемость:** гранулярные RBAC-роли, консоль управления активными сессиями и политиками безопасности, рабочие пространства, плагины/автоматизация и опциональные AI-сводки (только по явному решению владельца).

---

## 3. Единая дорожная карта работ (P0 → P3)

| Этап | Задачи и объём | Зависимости | Сложность | Технические риски | Критерии готовности (DoD) | Обязательные тесты |
|---|---|---|---|---|---|---|
| **P0-1 ✅** | Исправить `validateSession` / `validateSessionAsync` (fail-closed + догрузка из PostgreSQL `fetchUserByIdFromDb`), перевести `verifyCsrfTokenAsync` на Redis, добавить принудительное закрытие `WS`/`SSE` по `tokenHash` при `logout`/`DELETE /sessions/:id` и по `userId` при `block`/сбросе сессий (+ Redis Pub/Sub и реакция клиента `session_revoked`) | Нет | Средняя | Случайное отключение валидной соседней сессии при `logout` — закрываются только соединения отозванного `tokenHash`, а при блокировке все сокеты пользователя | Заблокированный/удалённый пользователь мгновенно теряет REST и `WS`/`SSE` доступ; CSRF валидируется между репликами через Redis | Выполнено (`tests/p0_1_session_security.test.ts`: fail-closed кэш/БД, кросс-инстанс CSRF, точечный и полный отзыв WS/SSE + Pub/Sub) |
| **P0-2 ✅** | Убрать `?token=` из URL `/ws` и `/events` (перейти на `HttpOnly` cookie + одноразовые `POST /auth/realtime-ticket` с TTL 30 сек для Bearer/Android); в Android `MainActivity.java` открывать внешние `http/https` во внешнем браузере, проверять `isBridgeOriginTrusted()` в `KrugAndroidBridge`, отменить SSL-обход (`handler.cancel()`, `usesCleartextTraffic="false"` + `network_security_config.xml`) и перевести `saveBase64File` на `Base64InputStream` + проверку прав `< API 29` | P0-1 | Средняя | Совместимость со старыми/cookie-клиентами — поддержаны `HttpOnly` cookie, `Authorization: Bearer` и `?ticket=`, а `?token=` отклонён | В `frontend/realtime.js`, `/ws` и `/events` нет передачи токенов в URL; чужие домены не открываются внутри `WebView` и не имеют доступа к `KrugAndroid` | Выполнено (`tests/p0_2_realtime_ticket_security.test.ts` + расширенный `tests/block4.test.ts`) |
| **P0-3 ✅** | Шифровать резервные копии (`AES-256-GCM`), убрать незашифрованные секреты (`two_factor_secret`, `token_hash`, `secret` вебхуков) из открытого JSON, включить `pushSubscriptions` в экспорт/импорт, вынести файловые данные из синхронного snapshot на асинхронный экспорт | Нет | Средняя | Совместимость со старыми незашифрованными `.json` бэкапами — сохранён конвертер при импорте | Файлы в `data/backups/`, `push-subscriptions.json` и `krug_state` зашифрованы; `pushSubscriptions` сохраняются; главный поток не блокируется чтением `.enc` при каждом сообщении | Выполнено (`tests/p0_3_backup_security.test.ts`: шифрование/откат при подмене, `pushSubscriptions`, legacy v1 и отсутствие синхронных чтений `.enc`) |
| **P0-4 ✅** | Критичные записи (`users`, `sessions`, `chats`, `messages`, `files`, `polls`, блокировки) переведены на `await` и транзакции PostgreSQL с DB sequences; `buildUserUpsertConflictSet` обновляет `passwordHash`/`salt`; пароли Compose вынесены в обязательные `.env`; некритичный аудит остаётся write-behind | P0-1 | Высокая | Рост латентности на запись — измерять `p95` до/после и батчить только некритичные метрики/аудит | Два параллельных процесса Node.js на общей PostgreSQL не создают дублей ID и видят новые сообщения, блокировки и смену пароля; сбой БД откатывает транзакцию с `503` без загрязнения RAM | Выполнено (`tests/p0_4_postgres_consistency.test.ts`: `DEF-05`, транзакции и откат с `503`, двухинстансная консистентность sequences/сообщений/блокировок, `SEC-06` Compose и `sw.js`) |
| **P1-1 ✅** | Заменить подсчёт скобок в `src/graphql.ts` на реальный AST-валидатор (`parse` + проверка глубины/алиасов/стоимости) и отключать introspection при `NODE_ENV=production` по умолчанию | Нет | Низкая | Отказ клиентам, ожидающим `__schema` в dev — оставлять включённой в dev или по флагу `KRUG_GRAPHQL_INTROSPECTION=1` | Сообщения с `{` проходят, глубокие/фрагментные/алиасные атаки отклоняются с `400` | Выполнено (`tests/p1_1_graphql_security.test.ts`: строковые `{`, глубина AST/фрагментов, циклы, алиасы, сложность и отключение интроспекции в production) |
| **P1-2 ✅** | Декомпозировать `frontend/app.js`, `frontend/modals.js` и `frontend/format.js` на модули (~100–450 строк: `state`, `auth-ui`, `chat-header`, `feed`, `message-item`, `composer`, `lightbox`, `realtime-events`, `format-*`, `modals/*`), подключить ESLint для `frontend/**/*.js` в `npm run lint` и обновить `sw.js` | P0-2 | Средняя | Ошибки циклических импортов в ES-модулях без сборщика — соблюдён однонаправленный граф зависимостей через shared `state` и `actions` | Нет файлов > 580 строк во `frontend/`, `npm run lint` проверяет `src/`, `frontend/` и `sw.js`, 0 циклов импорта | Выполнено (`tests/p1_2_frontend_modular.test.ts` + `npm run lint` + E2E Playwright) |
| **P1-3 ✅** | Добавить sequence ID / дельта-синхронизацию событий при реконнекте WS/SSE, backpressure по `ws.bufferedAmount`, индексирование массивов (`notifications`, `pollVotes`), а также зафиксировать базовые (baseline) и итоговые бенчмарки `p95` | P0-2, P0-4 | Средняя | Пропуски при переполнении буфера сокета — переводить клиента на catch-up через REST `after_id` | Обрыв и восстановление сети не теряют и не дублируют сообщения; замеры зафиксированы в `docs/BENCHMARKS.md` | Выполнено (`tests/p1_3_realtime_sync_perf.test.ts` + `tests/perf.test.ts` + `docs/BENCHMARKS.md`) |
| **P2-1 ✅** | Доработать мобильный интерфейс (`>= 44×44 px` тач-цели, bottom sheets, <=15% высота шапки), полную клавиатурную доступность и `prefers-reduced-motion`, настройки плотности/масштаба текста и сворачивания боковой панели, а также мягкое обновление Service Worker без смешения чанков | P1-2 | Средняя | Поломка существующих Playwright-селекторов — сохранять стабильные `id` и `aria-*` атрибуты | 0 горизонтального скролла на `375px` и `1440px`, полный `Tab/Esc` цикл в оверлеях, баннер обновления PWA | Выполнено (`tests/p2_1_ux_a11y_pwa.test.ts` + Playwright Desktop `1440px` и Mobile `375px`) |
| **P3-1 ✅** | Отложенные (запланированные) сообщения: REST API (`GET/POST/PUT/DELETE /chats/:id/scheduled`, `POST /:id/send-now`), фоновый диспетчер с `unref()`, шифруемый backup/restore, ACL и модальное окно с пресетами (`+10 мин`, `+1 час`, `Завтра 09:00`) | P2-1 | Средняя | Потеря прав в канале до наступления времени отправки — повторная проверка `canPostInChat` при диспетчеризации (статус `failed`) | Пользователь может планировать, отменять и мгновенно отправлять сообщения; очередь сохраняется в снапшотах | Выполнено (`tests/p3_1_scheduled_messages.test.ts` + Playwright Desktop/Mobile) |
| **P3** | Продуктовые фичи после P3-1: Threads, улучшенные голосовые (`1.5x`/`2x` + волна), фильтры поиска, WebRTC-звонки, расширенный RBAC, рабочие пространства | P0–P3-1 | Высокая | Усложнение схемы БД и ACL — проектировать каждую фичу отдельным планом | Отдельный цикл Анализ → План → Реализация → Тесты на каждую функцию | Юнит, интеграционные и E2E тесты под каждую фичу |

---

## 4. Рекомендуемый порядок старта

1. **P0-1 (Безопасность сессий и отзыв WS/SSE)** — минимальный риск регрессий, сразу закрывает критичные дыры доступа и межрепликового CSRF.
2. **P0-2 (Realtime без токенов в URL + защита Android WebView)** — устраняет утечку токенов и риск компрометации нативного моста через внешние ссылки.
3. **P0-3 (Шифрование бэкапов и асинхронный снапшотинг)** — защищает секреты на диске и убирает блокировки event loop.
4. **P0-4 (Согласованность `store` и PostgreSQL)** — фундамент для масштабирования на несколько инстансов Cloud Run / Docker.
5. Далее **P1-1 → P1-2 → P1-3 → P2-1 → P3**.
