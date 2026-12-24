# Полный аудит и укрепление Android-приложения KRUG

## 1. Исходное состояние и база

- Репозиторий: `https://github.com/ilyatestov/krug`
- Актуальный `main`: `d9f74956` (`fix(chat): enforce live ACL when removing members (#103)`).
- Последний успешный CI на `main`: `Krug CI #428` (`d9f74956`, success).
- Последняя успешная сборка APK в GitHub Actions: `Build & Release Android APK #18` (`2ba827d1`, run `51666709033`, артефакт `krug-android-apk`).
- Тесты очистки аватаров в `tests/db_files_fail_closed.integration.test.ts` уже восстановлены и слиты в PR #102 (`2abeec35`) — в комплект Android-PR этот файл **не входит**.
- Ограничения соблюдены: `src/**`, PostgreSQL, ACL, миграции, API-контракты, `frontend/**`, `.github/**`, `docs/**`, `KRUG_ROADMAP.md` и `tasks/REPORT.md` не изменялись.

## 2. Инвентаризация `android/**`

Проверены все 28 исходных файлов проекта:
- Код: `MainActivity.java`, `DraftSyncWorker.java`, `BiometricLockHelper.java`, `KrugFcmHelper.java`.
- Манифест и сборка: `AndroidManifest.xml`, `android/build.gradle`, `android/app/build.gradle`, `android/gradle.properties`, `android/settings.gradle`, `android/app/proguard-rules.pro`.
- Сетевая конфигурация и ресурсы: `res/xml/network_security_config.xml`, `res/xml/file_paths.xml`, `res/drawable/ic_stat_krug.xml`, `res/values/{colors,strings,styles}.xml`, `res/values-v28/styles.xml`, `res/mipmap-anydpi-v26/ic_launcher*.xml`, плотности `mipmap-*`.

## 3. Выполненные фазы и исправленные проблемы

### Фаза A–B — Аудит безопасности, Manifest, URL и заголовков

1. **`AndroidManifest.xml` и `network_security_config.xml`**: проверены `allowBackup="false"`, `usesCleartextTraffic="false"`, `FileProvider` (`exported="false"`, ограничен `cache/camera/`), `WRITE_EXTERNAL_STORAGE` (`maxSdkVersion="28"`), `<queries>` для `IMAGE_CAPTURE`, отсутствие лишних разрешений (локация, контакты, `READ_EXTERNAL_STORAGE`), `<certificates src="user" />` только в `<debug-overrides>`. Дефектов, требующих правки манифеста, не осталось.
2. **`MainActivity.java` — защита от утечки токена между серверами**: при смене или сбросе основного URL в `showServerUrlDialog()` вызывается `clearSessionForServerChange()` — очищаются `authToken`, `currentTrustedWebUrl`, учётные данные/очередь `DraftSyncWorker` и кешированный FCM-токен (`KrugFcmHelper.clearFcmToken`).
3. **`MainActivity.java` — защита `DownloadListener` и `syncAuthToken`**: перед добавлением `Cookie`/`Authorization` дополнительно проверяется `downloadUri.getUserInfo() == null`; токен проверяется через `DraftSyncWorker.isValidAuthToken()` (защита от HTTP header injection через `\r`/`\n`/управляющие символы/пробелы).
4. **`MainActivity.java` и `DraftSyncWorker.java` — валидация базового URL сервера**: запрещены query (`?`), fragment (`#`), userinfo, `\\`, пробелы и управляющие символы в URL сервера, чтобы исключить искажение конструируемых путей (`/chats/{id}/draft`).

### Фаза C — Фоновая синхронизация (`DraftSyncWorker.java`), авторизация и жизненный цикл

1. **HTTP `3xx` и повторные попытки**:
   - `classifyHttpStatus(int status)`: `2xx`, `400`, `403`, `404` -> `REMOVE`; `401` -> `CLEAR_AUTH_AND_FAIL`; `3xx` (`301`, `302`, `303`, `307`, `308`) и `408`/`429`/`5xx` -> `RETRY`.
   - `setInstanceFollowRedirects(false)` сохранён, заголовок `Location` не читается, `Authorization` никогда не пересылается на другой host.
   - `BackoffPolicy.EXPONENTIAL` (15 с) и ограничение `MAX_RETRY_ATTEMPTS = 5`; при исчерпании попыток очередь **не удаляется**.
2. **Конкурентный доступ и сохранность черновиков**:
   - Введён `QUEUE_LOCK` на все операции чтения/записи `KEY_QUEUE_JSON` и токенов.
   - В цикле `doWork()` добавлена проверка `isStopped()`.
   - Слияние `mergeQueueRemovals()` удаляет из актуальной очереди только те черновики, чей JSON не изменился за время запроса, и ничего не записывает после выхода или смены сервера.
   - Очистка при `401` выполняется только если `serverUrl` и `encSnapshot` совпадают с текущими (устаревший `401` не стирает новую сессию).
   - Повреждённый JSON в `KEY_QUEUE_JSON` при `enqueueDraft()` восстанавливается в пустой `JSONObject`, не теряя новый черновик.
3. **Сетевая гигиена и `chatId`**: добавлены `isValidAuthToken()`, `isValidPositiveChatId()` (с защитой от переполнения `long`), `conn.setUseCaches(false)`, `conn.setFixedLengthStreamingMode(payload.length)` и `Accept: application/json`.
4. **Жизненный цикл `MainActivity.java`**: добавлены `onSaveInstanceState` и восстановление проверенных `activeServerUrl` и `currentTrustedWebUrl` при пересоздании `Activity`, без повторного открытия устаревшего `EXTRA_TARGET_URL` из уведомления.

### Фаза D — Биометрическая защита (`BiometricLockHelper.java`) и FCM (`KrugFcmHelper.java`)

1. **`BiometricLockHelper.java`**:
   - Перевод системных часов назад в фоне (`now < lastBg`) трактуется как истёкший льготный период (защита от обхода блокировки сменой времени).
   - В `MainActivity.onStart()` при `shouldPromptOnStart() == false` восстанавливается `webView.setAlpha(1f)` (защита от «пустого экрана» после отключения биометрии в системных настройках).
   - Подтверждены: проверка `isAvailable()`, запрет повторного показа через `promptShowing`, обработка `ERROR_LOCKOUT`/`ERROR_LOCKOUT_PERMANENT` и отмены.
2. **`KrugFcmHelper.java`**:
   - Исправлен дефект regex `clean.matches(".*\\s.*")` (в Java `.` не матчит `\n`/`\r`): заменено на `Pattern.compile("[\\s\\u0000-\\u001F\\u007F]")`, плюс лимит длины токена `4096`.
   - Добавлен `clearFcmToken(Context)` (и вызывается при смене сервера).
   - Санитизация и ограничение длины `title` (`120` символов), `body` (`500` символов) и `targetUrl` (`2048` символов, без `\\`, `//`, пробелов и управляющих символов).
   - Усилена приватность экрана блокировки: `channel.setLockscreenVisibility(VISIBILITY_PRIVATE)` и `setPublicVersion(...)` с нейтральным текстом «Круг / Новое сообщение».
   - Вызов `NotificationManagerCompat.notify()` обёрнут в `catch (SecurityException ignored)`.

### Фаза E–F — WebView, разрешения, совместимость и стабильность

1. В обработчике выбора файлов добавлена поддержка `ClipData` (`parseFileChooserResult`) и проверка непустого файла камеры (`camFile.exists() && camFile.length() > 0L`) — исключается загрузка `0`-байтного JPEG.
2. Усилен `sanitizeFileName()` (удаление управляющих символов, блокировка `.`/`..` и ведущих точек, лимит `180` символов с сохранением расширения) и добавлен `req.setTitle(fileName)` в `DownloadManager`.
3. В `MainActivity.onDestroy()` добавлен `webView.setWebViewClient(null)`, а `fileIoExecutor.shutdownNow()` заменён на `shutdown()` с защитой `isShutdown()` в `deleteFileQuietly()`, чтобы не прерывать сохранение файла или удаление временного фото.
4. `resolveTrustedTargetUrl()` использует общую санитизацию `KrugFcmHelper.sanitizeNotificationTargetUrl()`.
5. Проверено отсутствие утечек `Activity` и корректность очистки `pendingFileCallback`, `pendingCameraFile`, `pendingWebPermissionRequest`, `pendingSave*` и `networkCallback`.

## 4. Добавленные и обновлённые тесты

- `tests/android_draft_sync_redirect.test.ts` — обработка `2xx`, `301`, `302`, `303`, `307`, `308`, `400`, `401`, `403`, `404`, `408`, `429`, `5xx`, ограничение повторов, `QUEUE_LOCK`, `isStopped()`, слияние при параллельном редактировании и защита новой сессии от устаревшего `401`.
- `tests/android_main_activity_hardening.test.ts` — сброс токена при смене сервера, `onSaveInstanceState`, `ClipData` и непустой файл камеры, `sanitizeFileName()`, защита от перевода часов назад в биометрии, восстановление `alpha`, `shutdown()` и `SecurityException` в уведомлениях.
- `tests/android_fcm_and_security.test.ts` — строгая проверка FCM-токена (включая `\n`/`\r`/`\0` и лимит длины), санитизация payload и `targetUrl`, `setPublicVersion()`, `isValidAuthToken()`, `isValidPositiveChatId()` (включая переполнение `long`), проверки `MainActivity`, `BiometricLockHelper`, `AndroidManifest.xml` и `network_security_config.xml`.

## 5. Результаты проверок

Выполнено локально (см. фактический прогон текущей сессии):
- Лексический разбор 4 Java-файлов (`MainActivity.java`, `DraftSyncWorker.java`, `BiometricLockHelper.java`, `KrugFcmHelper.java`): `0` неиспользуемых импортов, баланс `{}` и `()` равен `0`.
- `node --test tests/android_fcm_and_security.test.ts tests/android_main_activity_hardening.test.ts tests/android_draft_sync_redirect.test.ts tests/stage2_android_fcm_offline.test.ts tests/block12.test.ts tests/stage2_ux_drafts_ws_media.test.ts`.
- `compile_applet` (`vite build`) и `lint_applet` (`tsc --noEmit && eslint frontend && node scripts/lint-frontend.mjs`).

НЕ выполнялось в этой среде (нет установленных инструментов):
- Сборка Android Gradle / APK (`assembleDebug`, `assembleRelease`) — нет JDK, Gradle и Android SDK.
- Android JUnit (`testDebugUnitTest`) — в `android/app/build.gradle` нет зависимости `junit`, а `.github/workflows/release-apk.yml` не запускает JUnit.
- Ручная или автоматическая проверка APK на физическом устройстве или эмуляторе (нет `adb` / эмулятора).
- Создание ветки, коммита и PR в GitHub напрямую (нет `.git`, `gh` и токена пуша).

## 6. Известные ограничения и осознанные решения

1. `lint { checkReleaseBuilds false }` в `android/app/build.gradle` сохранено для совместимости с утверждением в `tests/block12.test.ts`.
2. `android:windowSoftInputMode="adjustResize"` сохранено для корректного backport `WindowInsetsCompat.Type.ime()` на Android 7–10 (API 24–29).
3. Поддержка Firebase Messaging остаётся опциональной (`if (file('google-services.json').exists())`). Отдельные улучшения по `FirebaseMessagingService` и привязке регистрации/удаления токена к backend требуют согласования с конфигурацией Firebase.
4. При сбросе ключа Android Keystore (например, после сброса блокировки экрана) повреждённый `sync_token_enc` безопасно не расшифровывается и не отправляется на сервер; повторный вход перезаписывает его.
5. `DownloadListener` передаёт `Cookie`/`Authorization` только на доверенный origin без `userInfo`; backend отдаёт `/files/` напрямую без кросс-доменного редиректа.
6. Проверка прав доступа при открытии чата из push выполняется на сервере (клиентский `targetUrl` не считается доказательством доступа).

## 7. Ручные сценарии тестирования на реальном устройстве / эмуляторе

1. **Первый запуск:** отображается экран входа без перекрытия системными панелями и вырезом (cutout).
2. **Авторизация:** вход в аккаунт, запрос `POST_NOTIFICATIONS` после входа (Android 13+), сохранение сессии.
3. **Выход из аккаунта:** очистка `authToken` и очереди черновиков, отсутствие фоновых запросов от старого пользователя.
4. **Истечение сессии:** ответ `401` в `DraftSyncWorker` и WebView очищает старый токен и возвращает на вход.
5. **Биометрическая блокировка:** включение, сворачивание >15 с, проверка `FLAG_SECURE` в Recents, успешная разблокировка, отказ/lockout, перевод часов назад в фоне, отключение биометрии в системных настройках (экран не остаётся чёрным/пустым).
6. **Получение push:** показ уведомления с иконкой `ic_stat_krug`, каналом `krug_messages`, без падений при отзыве разрешения.
7. **Открытие чата из push:** переход на нужный чат при свёрнутом и завершённом приложении, игнорирование недоверенного/битого URL.
8. **Отправка сообщения:** текст, камера (включая отмену съёмки и пустой файл), выбор из галереи, проверка `adjustResize` и прокрутки.
9. **Работа без интернета:** сохранение загруженного SPA при потере сети, отсутствие белого экрана ошибки.
10. **Восстановление соединения:** автоматическое снятие экрана ошибки сети при возврате интернета, переключение на зеркало при `5xx`.
11. **Синхронизация черновиков:** сохранение в очереди при `301`/`302`/`307`/`308`/`503`, сохранение правок во время синхронизации, очистка при `401`, отсутствие редиректа с `Authorization`.
12. **Перезапуск приложения:** корректное восстановление сессии и выбранного зеркала.
13. **Восстановление после уничтожения процесса:** возвращение на последний доверенный URL без повторного открытия устаревшего уведомления.
14. **Уведомления на экране блокировки:** отображается только нейтральная версия «Круг / Новое сообщение» (`VISIBILITY_PRIVATE` + `publicVersion`).

## 8. Комплект файлов для переноса в GitHub

Полный список отличий от `main` (`d9f74956`):
- `MOD`: `android/app/src/main/java/com/krug/chat/DraftSyncWorker.java`
- `MOD`: `android/app/src/main/java/com/krug/chat/MainActivity.java`
- `MOD`: `android/app/src/main/java/com/krug/chat/BiometricLockHelper.java`
- `MOD`: `android/app/src/main/java/com/krug/chat/KrugFcmHelper.java`
- `NEW`: `tests/android_draft_sync_redirect.test.ts`
- `NEW`: `tests/android_main_activity_hardening.test.ts`
- `NEW`: `tests/android_fcm_and_security.test.ts`
- `NEW`: `android/ANDROID_AUDIT.md`

Удалённых файлов нет.

### Рекомендуемый перенос в GitHub

```bash
# 1. Скопировать файлы из подготовленного ZIP-архива (или применить unified patch) поверх ветки от main d9f74956
git checkout -b fix/android-audit-hardening d9f74956
unzip -o krug-android-audit-bundle.zip -d .

# 2. Убедиться, что изменены только 8 файлов из списка выше (без tests/db_files_fail_closed.integration.test.ts)
git status

# 3. Запустить проверки и запушить
npm test
git add android/ANDROID_AUDIT.md \
  android/app/src/main/java/com/krug/chat/DraftSyncWorker.java \
  android/app/src/main/java/com/krug/chat/MainActivity.java \
  android/app/src/main/java/com/krug/chat/BiometricLockHelper.java \
  android/app/src/main/java/com/krug/chat/KrugFcmHelper.java \
  tests/android_draft_sync_redirect.test.ts \
  tests/android_main_activity_hardening.test.ts \
  tests/android_fcm_and_security.test.ts
git commit -m "fix(android): harden DraftSyncWorker, MainActivity, biometrics, and FCM"
git push -u origin fix/android-audit-hardening
```
