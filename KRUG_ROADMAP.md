# KRUG MASTER ROADMAP — Аудит и дорожная карта развития

**Репозиторий:** `https://github.com/ilyatestov/krug`  
**Целевой профиль развёртывания:** Cloud Run или Docker с опциональными PostgreSQL и Redis (с сохранением автономного режима без внешних БД).  
**Принцип развития:** постепенная модульная модернизация существующего стека (**Node.js >= 22.18 + Express 5 + TypeScript + `ws`/SSE + Drizzle/PostgreSQL + Vanilla ES2022 PWA + Android WebView**) без переписывания ради смены технологий.

> **Статус документа:** Фаза 0 завершена; этапы **P0-1 (DEF-01, DEF-02, DEF-03)** и **P0-2 (SEC-01, SEC-02, SEC-03, DEF-06)** реализованы и покрыты тестами (`tests/p0_1_session_security.test.ts`, `tests/p0_2_realtime_ticket_security.test.ts`, `tests/block4.test.ts`). Следующий плановый этап — **P0-3**.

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
| **DEF-04** | **P0** | `src/backup.ts` — `StoreSnapshot` (52–71), `exportStoreSnapshot` (82–134), `restoreStoreSnapshot` (136–248) | В снимке состояния отсутствуют `pushSubscriptions` (Web Push подписки) — при восстановлении из snapshot-бэкапа подписки на уведомления теряются | Потеря push-подписок пользователей после восстановления из JSON/SQLite снимка |
| **DEF-05** | **P0** | `src/db/repository.ts` — `syncUser` (560–616) | В блоке `onConflictDoUpdate` для таблицы `users` не обновляются `passwordHash` и `salt` | При смене или миграции пароля пользователя изменения могут не попасть в PostgreSQL при повторной синхронизации |
| **DEF-06** | **P1 (Исправлено)** | `android/app/src/main/java/com/krug/chat/MainActivity.java` — `KrugAndroidBridge.saveBase64File` | Исправлено: добавлены проверка runtime-разрешения `WRITE_EXTERNAL_STORAGE` (с fallback в `getExternalFilesDir` при отказе), стриминговое декодирование `Base64InputStream` на фоновом потоке и ограничение размера | Закрыто в P0-2 |

### 2.2. Потенциальные уязвимости

| ID | Приоритет | Файл, функция и строки | Суть проблемы | Риск |
|---|---|---|---|---|
| **SEC-01** | **P0 (Исправлено)** | `src/ws.ts`; `src/auth.ts`; `frontend/realtime.js` | Исправлено: `?token=` отклонён (`4401` / `401`); введены одноразовые тикеты `POST /auth/realtime-ticket` (TTL 30 сек, привязка к `tokenHash`), поддержка `HttpOnly` cookie и заголовка `Authorization: Bearer` | Закрыто в P0-2 |
| **SEC-02** | **P0 (Исправлено)** | `android/app/src/main/java/com/krug/chat/MainActivity.java` — `shouldOverrideUrlLoading`, `KrugAndroidBridge` | Исправлено: внешние `http`/`https` ссылки открываются во внешнем браузере; все чувствительные методы `KrugAndroidBridge` проверяют `isBridgeOriginTrusted()` (схема, хост, порт) | Закрыто в P0-2 |
| **SEC-03** | **P0 (Исправлено)** | `android/app/src/main/java/com/krug/chat/MainActivity.java` — `onReceivedSslError`; `AndroidManifest.xml`, `network_security_config.xml` | Исправлено: удалён `handler.proceed()`, все SSL-ошибки отменяются (`handler.cancel()`); `usesCleartextTraffic="false"` и `network_security_config.xml` разрешают HTTP только для `localhost`/`127.0.0.1`/`10.0.2.2` | Закрыто в P0-2 |
| **SEC-04** | **P0** | `src/backup.ts` — `exportStoreSnapshot` (82–134), `saveSnapshotToSqlite` (257–286), `saveBackupSnapshotToDisk` (311–342), `flushPersistenceSync` (373–392) | Ручные, автоматические JSON-бэкапы и SQLite `krug_state` сохраняются в открытом виде без шифрования и включают `password_hash`, `salt`, `two_factor_secret`, `token_hash` активных сессий и `secret` вебхуков | Раскрытие хешей паролей, TOTP-секретов, токенов сессий и ключей вебхуков при доступе к резервным копиям |
| **SEC-05** | **P1/P0** | `src/graphql.ts` — обработчик `POST /graphql` (82–95, 183–189) | Глубина запроса проверяется наивным подсчётом `{` и `}` в строке без AST-парсинга (`graphql` `parse`); нет оценки стоимости, лимита алиасов, цикличных фрагментов и запрета интроспекции в production | Ложный отказ для сообщений с `{` в тексте и риск DoS через алиасы/фрагменты или утечка схемы |
| **SEC-06** | **P0** | `docker-compose.yml` (строки 8, 47, 50, 57) | Захардкожены дефолтные пароли (`krug_dev_password`, `change-me-in-production-min-32-chars`) и не заданы `KRUG_FILE_ENCRYPTION_KEY` / `KRUG_ADMIN_PASSWORD` | Использование слабых секретов или перегенерация `data/encryption.key` при пересоздании томов |

### 2.3. Архитектурные ограничения и производительность

| ID | Приоритет | Файл, функция и строки | Суть ограничения | Риск и влияние |
|---|---|---|---|---|
| **ARCH-01** | **P0** | `src/db/repository.ts` — `ensureHydratedFromDb` (97–418), `runWriteBehind` (420–425), `upsertFirebaseUser` (457–459); `src/store.ts` (`db.seq`) | Все мутации в PostgreSQL уходят через fire-and-forget `runWriteBehind` без ожидания, транзакций и очереди повторов; ID генерируются локально (`++db.seq.*`); БД загружается целиком в RAM один раз на старте (`hydrated = true`) | Потеря последних записей при сбое/перезапуске, рассинхронизация и коллизии ID при запуске 2+ реплик Cloud Run / Docker |
| **ARCH-02** | **P0** | `src/backup.ts` — `exportStoreSnapshot` (85–107), `flushPersistenceSync` (373–392) | При каждом автосбросе на диск выполняется синхронное чтение `.enc` файлов (`fs.readFileSync`), `JSON.stringify` всего снимка и `fs.writeFileSync` + `DatabaseSync` на главном потоке | Блокировка event loop Express и WebSocket при росте базы сообщений и вложений |
| **ARCH-03** | **P1** | `frontend/app.js` (3 311 строк), `frontend/modals.js` (2 221 строка), `package.json` (`lint: "tsc --noEmit"`) | Логика состояния, API, DOM-рендера, lightbox и оверлеев сосредоточена в двух крупных файлах; отсутствует линтинг и статическая проверка для `frontend/*.js` | Высокий риск регрессий при доработках UI и слепые зоны в CI для клиентского кода |
| **ARCH-04** | **P1** | `src/ws.ts` — `sendToUser` (63–82), `broadcastChat` (213–224); `frontend/realtime.js` (1–188) | Нет монотонных sequence ID событий и буфера/дельта-дозагрузки пропущенных сообщений при переподключении; отправка не контролирует `ws.bufferedAmount` и backpressure SSE | Пропуск сообщений между обрывом и переподключением или деградация при медленных клиентах |
| **ARCH-05** | **P1** | `src/store.ts` (`notifications`, `auditLog`, `pollVotes`, `groupMembers`), `src/graphql.ts` (`stats` 124–127) | Часть коллекций хранится плоскими массивами с линейными сканированиями (`filter`, `findIndex`, `some`), а `stats()` перебирает все сообщения | Рост задержек CPU и расхода памяти при увеличении числа событий |

### 2.4. UX-недостатки и PWA

| ID | Приоритет | Файл / область | Суть недостатка |
|---|---|---|---|
| **UX-01** | **P2** | `frontend/index.html`, `frontend/styles.css` | На мобильных экранах (375–430 px) часть кнопок в шапке и реакциях имеет размер меньше `44×44 px`; модальные окна открываются по центру вместо выдвижных нижних панелей (bottom sheet); в шапке скапливаются иконки действий |
| **UX-02** | **P2** | `frontend/app.js`, `frontend/modals.js`, `frontend/styles.css` | Неполная клавиатурная навигация (`Tab` / фокус-ловушка / стрелки / возврат фокуса после закрытия) для пикера эмодзи, упоминаний и lightbox; не учтён `prefers-reduced-motion`; отсутствует настройка масштаба текста и состояния боковой панели в профиле |
| **UX-03** | **P2** | `frontend/sw.js` (строки 28–42, 49) | Немедленный `self.skipWaiting()` при установке нового Service Worker может смешивать версии ES-модулей в уже открытой вкладке вместо уведомления пользователя о доступном обновлении; в `SHELL_ASSETS` нет явной обработки `/ui` |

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
| **P0-3** | Шифровать резервные копии (`AES-256-GCM`), убрать незашифрованные секреты (`two_factor_secret`, `token_hash`, `secret` вебхуков) из открытого JSON, включить `pushSubscriptions` в экспорт/импорт, вынести файловые данные из синхронного snapshot на асинхронный/потоковый экспорт | Нет | Средняя | Несовместимость старых незашифрованных `.json` бэкапов — предусмотреть версионированный конвертер при импорте | Файлы в `data/backups/` и `krug_state` зашифрованы; `pushSubscriptions` сохраняются; главный поток не блокируется чтением всех `.enc` при каждом сообщении | Тесты шифрования/дешифровки бэкапов, восстановления `pushSubscriptions` и неблокирующей записи |
| **P0-4** | Перевести критичные записи (`users`, `sessions`, `chats`, `messages`, блокировки) в PostgreSQL на `await` + транзакции с DB sequences вместо `++db.seq.*`; обновить `syncUser` (`passwordHash`, `salt`); вынести дефолтные пароли `docker-compose.yml` в обязательные `.env` с безопасной документацией | P0-1 | Высокая | Рост латентности на запись — измерять `p95` до/после и батчить только некритичные метрики/аудит | Два параллельных процесса Node.js на общей PostgreSQL + Redis не создают дублей ID и видят новые сообщения, блокировки и смену пароля | Двухинстансный тест PostgreSQL + Redis, тесты транзакций и отката при недоступности БД |
| **P1-1** | Заменить подсчёт скобок в `src/graphql.ts` на реальный AST-валидатор (`parse` + проверка глубины/алиасов/стоимости) и отключать introspection при `NODE_ENV=production` по умолчанию | Нет | Низкая | Отказ клиентам, ожидающим `__schema` в dev — оставлять включённой в dev или по флагу `KRUG_GRAPHQL_INTROSPECTION=1` | Сообщения с `{` проходят, глубокие/фрагментные/алиасные атаки отклоняются с `400` | Unit + security тесты GraphQL AST |
| **P1-2** | Декомпозировать `frontend/app.js` и `frontend/modals.js` на модули (~300–500 строк: `state`, `chatList`, `feed`, `composer`, `lightbox`, `modals/*`), подключить ESLint для `frontend/*.js` в `npm run lint` и CI | P0-2 | Средняя | Ошибки циклических импортов в ES-модулях без сборщика — соблюдать однонаправленный граф зависимостей | Нет файлов > 600 строк во `frontend/`, `npm run lint` проверяет и `src/`, и `frontend/`, все Playwright E2E зелёные | Все существующие тесты + `npx playwright test` + `npm run lint` |
| **P1-3** | Добавить sequence ID / дельта-синхронизацию событий при реконнекте WS/SSE, backpressure по `ws.bufferedAmount`, индексирование массивов (`notifications`, `pollVotes`), а также зафиксировать базовые (baseline) и итоговые бенчмарки `p95` | P0-2, P0-4 | Средняя | Пропуски при переполнении буфера сокета — переводить клиента на catch-up через REST `after_id` | Обрыв и восстановление сети не теряют и не дублируют сообщения; замеры зафиксированы в `docs/` | Тесты reconnect-catchup без дублей и `tests/perf.test.ts` (сравнение до/после) |
| **P2-1** | Доработать мобильный интерфейс (`>= 44×44 px` тач-цели, bottom sheets, <=15% высота шапки), полную клавиатурную доступность и `prefers-reduced-motion`, настройки плотности/масштаба текста, а также мягкое обновление Service Worker без смешения чанков | P1-2 | Средняя | Поломка существующих Playwright-селекторов — сохранять стабильные `id` и `aria-*` атрибуты | 0 горизонтального скролла на `375px` и `1440px`, полный `Tab/Esc` цикл в оверлеях, баннер обновления PWA | Playwright проверки на Desktop `1440px` и Mobile `375px` + тесты офлайн/SW |
| **P3** | Продуктовые фичи после стабилизации P0–P2: Threads, отложенная отправка, WebRTC-звонки, расширенный RBAC, рабочие пространства | P0–P2 | Высокая | Усложнение схемы БД и ACL — проектировать каждую фичу отдельным планом | Отдельный цикл Анализ → План → Реализация → Тесты на каждую функцию | Юнит, интеграционные и E2E тесты под каждую фичу |

---

## 4. Рекомендуемый порядок старта

1. **P0-1 (Безопасность сессий и отзыв WS/SSE)** — минимальный риск регрессий, сразу закрывает критичные дыры доступа и межрепликового CSRF.
2. **P0-2 (Realtime без токенов в URL + защита Android WebView)** — устраняет утечку токенов и риск компрометации нативного моста через внешние ссылки.
3. **P0-3 (Шифрование бэкапов и асинхронный снапшотинг)** — защищает секреты на диске и убирает блокировки event loop.
4. **P0-4 (Согласованность `store` и PostgreSQL)** — фундамент для масштабирования на несколько инстансов Cloud Run / Docker.
5. Далее **P1-1 → P1-2 → P1-3 → P2-1 → P3**.
