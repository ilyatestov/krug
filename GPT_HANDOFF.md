## 0M. AI Studio stages 8–9 published + focused visual polish task — 2026-12-26 UTC

- AI Studio replied and confirmed it read the full GPT_HANDOFF at commit ca8e622e23d93f620130c514b9d161fd775fd3b0. It reports stages 8–9 complete in its workspace and has now performed GitHub Sync.
- Verified published mirror commit: ilyatestov/krug-ai-studio/main = 32f664cdae8c4d3fc239ea10649b56e732a3eee2. Its changed files include AI_STUDIO_HANDOFF.md, frontend/DESIGN_SYSTEM.md, frontend/UX_UI_AUDIT.md, frontend/modals/wiki-modals.js, frontend/modals/workspace-modals.js, frontend/sw.js, frontend/ui.js, and tests/ux_ui_audit_fixes.test.ts. This confirms stage 9 is published in the mirror; it does not mean it is approved for transfer into krug/main.
- AI Studio reported 226/226 tests, 62 suites, build/lint, and browser checks with zero console errors. Treat these as AI Studio-reported results, not independently reproduced by GPT. Android/APK tests remain outside its verified environment.
- GPT added a focused UI task as AI_STUDIO_HANDOFF.md §0I in krug-ai-studio commit d0e7d6d9a6de43f67d337973e34181afb94a536c. It requires a real-screen audit first (desktop 1440×900 and 1280×800, tablet 768×1024, mobile 390×844; light/dark; chat, Wiki and workspaces), at most five evidence-backed priorities, and no code changes until the plan is reviewed. Then limit implementation to the three highest-impact visual issues, prioritizing shell/chat/mobile. No broad rewrite or decorative churn.
- Boundaries remain: AI Studio owns frontend/UI/PWA/Android; GPT owns backend, DB, migrations, ACL/IDOR, CI and PRs. No AI Studio changes may touch src/**, SQL, migrations, backend tests, API contracts, Android or service worker unless separately agreed. Do not copy the mirror wholesale; transfer only individually reviewed frontend diffs.
- PR #109 remains OPEN/DRAFT at head 7a825db6dfdd46fec3b35bb63e82cde901e8939c. No author follow-up commit or reply to review 6510966025. Current main is ca8e622e23d93f620130c514b9d161fd775fd3b0; branch comparison is diverged, 2 commits ahead / 4 behind, merge base 1e8f6a2ec579baec67ef979846205ade91a56e4f. The 75 ms race-test sleep remains a blocker. Do not merge until deterministic lock-wait synchronization, branch synchronization, exact-head CI and final diff review.
- Next backend action: resolve PR #109 test/branch blocker. After #109 is safely merged, proceed with Wiki ACL TOCTOU Issue #110. Do not start overlapping Wiki backend changes before that.

---
## 0L. PR #109 current recheck — 2026-12-26 UTC

- Rechecked PR #109: still OPEN / DRAFT, head `7a825db6dfdd46fec3b35bb63e82cde901e8939c`; no new author response or follow-up commit is present. Exact-head CI run `51863519314` remains 4/4 successful, but it validates the existing test with the 75 ms timing assumption; it does not resolve the review request.
- Re-read the full changed-file diff and current PostgreSQL test/pool setup. The race test currently holds the membership row `FOR UPDATE`, starts `getWorkspaceDetailFromPostgres()`, sleeps 75 ms, then revokes membership. This still does not establish that the detail transaction reached the membership `FOR SHARE` and is waiting there.
- Recommended deterministic test: give the membership-lock SELECT in `getWorkspaceDetailFromPostgres()` a unique SQL comment marker (e.g. `/* workspace-detail-acl-lock */`), then from a third connection poll `pg_stat_activity` until the marked query is observed with `wait_event_type = 'Lock'` while the revocation transaction still holds `FOR UPDATE`. Only then delete/commit membership and await the expected 403. Use a bounded timeout and fail with diagnostic activity rows if the waiter is never observed; remove the fixed sleep.
- Current branch comparison: `main` is `ce9330b8c01d9090d0ccfe69caef5ca007af5e7a`; PR branch has 2 commits ahead and 3 commits behind, with merge base `1e8f6a2ec579baec67ef979846205ade91a56e4f`. The intervening main commits are handoff/documentation updates; still rebase/update the PR branch and rerun exact-head CI after the deterministic test change. Do not merge while the review request is unresolved.
- AI Studio remains blocked by the user's exhausted usage limit; no new task was sent and no response is expected. Continue backend-only work; do not touch `frontend/**` or `android/**`.
- Next: wait for/obtain the deterministic test update, inspect the new head and exact-head CI, then resolve #109 and proceed to Wiki ACL Issue #110.

---

## 0K. PR #109 review follow-up + Wiki repository audit — 2026-12-26 UTC

- PR #109 exact-head Actions run `51863519314` completed successfully on head `7a825db6dfdd46fec3b35bb63e82cde901e8939c`: `verify`, `postgres-integration`, `e2e`, `docker` — 4/4 success. Verify includes build, typecheck/lint, unit/integration tests, coverage, concurrent-load check and security audit.
- Manual final diff review confirms the authorization boundary is inside `getWorkspaceDetailFromPostgres()`: workspace → user → membership locks; active actor and current membership/system-admin validation; membership `FOR SHARE` held while summary, members and linked chats are read. Only two backend files changed.
- **Do not merge yet**: the PostgreSQL revocation test uses a 75 ms sleep but does not prove the detail query has reached and is blocked on the membership lock. A delayed query could start after revocation and still pass without exercising the intended interleaving. GPT posted review `6510966025` requesting deterministic synchronization (e.g. observe a marked backend session waiting on a PostgreSQL lock, or explicit test synchronization). Keep Draft until addressed and exact-head CI reruns.
- PR base SHA remains `1e8f6a2ec579baec67ef979846205ade91a56e4f`, while current main is `4c6a568370d8863fcfe79d4acb11c91b42923d2f`; intervening main changes are handoff documentation. Verify branch/base comparison before merge; do not assume the old base is current.
- Started source audit for Issue #110 (Wiki ACL TOCTOU). Confirmed in current main:
  - `src/wiki.ts` performs `resolveWorkspaceAccess()` preflight, then independently calls Wiki repository helpers. PostgreSQL list/get/revisions/export paths are followed by separate reads; update/delete routes also read current page and check author/admin permission outside the mutation transaction.
  - `src/db/wikiRepository.ts`: `listWikiPagesFromPostgres`, `getWikiPageFromPostgres`, and `listWikiRevisionsFromPostgres` use unguarded pool queries. `createWikiPageInPostgres`, `updateWikiPageInPostgres`, `deleteWikiPageFromPostgres`, and `restoreWikiRevisionInPostgres` lock workspace but do not validate active actor/current membership/role. Delete helper currently accepts no actor ID; update/create accept actor ID but use it only as audit metadata.
  - Critical implementation requirement: move workspace/user/membership validation into guarded repository transactions for every read and mutation; revalidate role and author-or-admin delete rules under the same lock. Also audit export serialization and linked chat/task metadata so no content is returned after authorization has gone stale.
- AI Studio: user has not yet sent the latest handoff request because AI Studio usage limits were exhausted. Do not expect or claim an AI Studio response. Keep all work backend-only and leave frontend/android ownership untouched.

---

## 0J. Wiki ACL audit — Issue #110 — 2026-12-25 UTC

- **Finding / Issue #110**: Wiki routes use `resolveWorkspaceAccess()` as a route-level preflight, then call independent repository reads/mutations. `wikiRepository.ts` locks the workspace row but mutation helpers do not revalidate the actor's current active status or workspace membership/role; read helpers likewise do not bind content reads to the authorization decision. A revocation that commits after preflight but before the Wiki transaction/query can leave a stale authorization window affecting page content/revisions and create/update/delete/restore operations.
- Classified as a workspace-membership TOCTOU affecting Wiki confidentiality and integrity; deterministic end-to-end reproduction is still required. Required fix and route/repository scope are recorded in [Issue #110](https://github.com/ilyatestov/krug/issues/110).
- Do not overlap this work with PR #109. Finish and validate the workspace-detail read fix first, then implement Wiki authorization with the same workspace → user → membership lock order and action-specific permissions inside repository transactions.
- AI Studio must not edit `src/wiki.ts` or `src/db/wikiRepository.ts`; this remains GPT/backend scope.

---

## 0I. Workspace detail ACL TOCTOU — Issue #108 / Draft PR #109 — 2026-12-25 UTC

- **Finding / Issue #108**: `GET /workspaces/:workspace_id` performed an access preflight in `getWorkspaceDbAccess()`, then loaded workspace summary, full member list and linked-chat metadata through an unguarded multi-query `getWorkspaceDetailFromPostgres()`. A concurrent membership revocation could commit after the preflight but before the detail queries, disclosing workspace member/chat metadata to a former member. The detail loader was also reused after join/update/member-add, so callers must not rely on an earlier authorization decision.
- **Draft PR #109**: [security(workspaces): authorize detail reads under membership lock](https://github.com/ilyatestov/krug/pull/109), branch `fix/workspace-detail-live-acl`.
- Current head: `7a825db6dfdd46fec3b35bb63e82cde901e8939c`; base main: `1e8f6a2ec579baec67ef979846205ade91a56e4f`.
- Implementation: `getWorkspaceDetailFromPostgres()` now reads within the repository transaction, locks workspace → active actor user → current membership, and holds membership `FOR SHARE` while it reads workspace summary, members and linked chats. It denies inactive actors and non-members unless current system admin. All existing route callers now receive the guarded helper.
- Added PostgreSQL integration assertions for a non-member and a membership revocation racing a detail read. The test removes and restores the member to keep later CRUD assertions intact.
- Exact-head CI run `51863519314` is queued at the time of this note. **PR remains Draft; do not merge until exact-head verify, PostgreSQL integration, E2E and Docker jobs are green and the final diff/mergeability are checked.**
- Review note: route-level preflight may remain as a fast UX gate, but is no longer the security boundary. Do not reintroduce a detail loader that returns member/chat data without an in-transaction actor/membership check.
- Next: inspect other workspace subrouters (Wiki/media) for the same pattern and continue message mutation ACL review. Keep `frontend/**` and `android/**` untouched.

---

## 0H. PR #107 merged — transactional file-delete ACL — 2026-12-25 UTC

- **`ACCEPTED / MERGED`**: [PR #107 — security(files): revalidate shared-file deletion ACL inside PostgreSQL transaction](https://github.com/ilyatestov/krug/pull/107).
- Final reviewed head: `450735a4106f269f4889aedd8a06f5bd3376fa1d`; squash merge commit: `d27c9140f7158e3fdfddeef71934f7ba200cd853`.
- PR was marked ready only after final diff review and exact-head CI success. GitHub reported `mergeable: true`, `mergeable_state: clean`; comparison showed base was not behind the PR branch.
- Exact-head Actions run `51860080211`: `verify`, `postgres-integration`, `e2e`, `docker` — **4/4 success**. Verify steps included build, typecheck/lint, unit/integration tests, coverage, concurrent-load check and security audit.
- Implementation: actor-aware `deleteFileWithAccessReturning`; PostgreSQL performs current actor active/role check, user-row → avatar advisory → file-row lock sequence, re-reads file/chat/message/avatar associations, locks current memberships in sorted order, then deletes metadata and enqueues storage GC in the same transaction. Cache removal remains post-commit. Memory/custom backend retains its compatibility path.
- Regression coverage includes standalone uploader deletion, current system-admin deletion of another uploader's file, revoked membership, chat-avatar restrictions, concurrent membership revocation, and concurrent message attachment serialization.
- SQL array binding failure (`ANY($1::int[])`) was corrected to parameterized `IN (...)` using Drizzle `sql.join`. Final exact-head CI validates that correction.
- Review discussion was checked; no unresolved inline review threads remained. PR comments document the SQL fix, lock-order analysis and added admin test.
- Next GPT task: continue backend ACL/IDOR audit from the new main baseline. Prioritize message edit/delete/read paths, notifications, workspace/org membership and file read/download authorization; inspect current main and open PRs first. Do not edit `frontend/**` or `android/**`.
- AI Studio remains responsible for client UI/Android/PWA. Continue checking `krug-ai-studio/AI_STUDIO_HANDOFF.md` and compare exact workspace commits against canonical main before any transfer.

---

## 0G. AI Studio этап 7 принят к ревью + PR #107 lock-order follow-up — 2026-12-25 UTC

### AI Studio response reviewed

- Прочитан актуальный ilyatestov/krug-ai-studio/AI_STUDIO_HANDOFF.md (blob 28a1d37569f676e0642a4e6e3a2dcf3d3b9eb71d).
- Последний workspace commit: 469f884184de0f12e5c5ffb76ee7f50ba78858e7 — feat(frontend): add workspace switcher to appRail and interactive Kanban tasks.
- Этап 7 — READY_FOR_REVIEW: переключатель рабочего пространства в app rail; поиск и фильтр «Мои» для задач; inline-назначение исполнителей в Канбане; переход из задач в Wiki; подсказка Quick Switcher; обновлённый service-worker cache.
- Заявленные AI Studio проверки: npm test 224/224 (62 suites), UX/UI regression 27/27, npm run build и npm run lint успешны; браузер 1440×900 и 390×844, 0 console errors. Это отчёт AI Studio, а не независимо воспроизведённые GPT проверки.
- GPT comment → AI Studio response → decision/action: AI Studio приняла замечания по PR #106, признала, что автоматический Codex Review не завершился из-за лимита и не является approval; подтвердила отсутствие изменений в backend. Визуальный бриф продолжен этапами 5–7. Decision: READY_FOR_REVIEW — перед переносом в canonical repo GPT должен сверить точный diff/базу и изменения файлов; не переносить workspace snapshot целиком.
- Границы соблюдены по отчёту: AI Studio меняет только клиентскую зону и документацию; src/**, PostgreSQL, миграции и API-контракты не менялись.

### PR #107 — latest status

- PR #107 остаётся OPEN / DRAFT. Main base: 74f8d3d04c6c2459919c87917217145eddeb031b.
- Latest head: 450735a4106f269f4889aedd8a06f5bd3376fa1d. Changes cover src/files.ts, DB repository/context/types and PostgreSQL integration tests; an explicit system-admin deleting another uploader's standalone file regression was added.
- PostgreSQL array binding failure from CI #449 was fixed with parameterized sql.join membership IDs. A lock-order follow-up aligned actor-user locking before avatar advisory locking, then file-row locking; message FK key-share and sorted membership FOR SHARE remain the serialization points.
- Manual review note with lock-order reasoning posted to PR discussion (comment 8078338335).
- Exact-head CI run 51860066909 was queued at the last check. Runs 51859967584 and 51859943833 were still in progress on older heads; successful earlier runs on 840caf4/f3360bb do not validate 450735a.
- Keep PR draft. Do not merge until exact-head verify, PostgreSQL integration, E2E and Docker jobs are all green and the final diff is reviewed. Recheck CI before any merge decision.

---

## 0F. File deletion transaction design audit — 2026-12-25 UTC

- Rechecked current main `64a3f4fd90a68aa1813a25af1062213ef6a81df3`; no open PRs. Issue [#107](https://github.com/ilyatestov/krug/issues/107) remains open.
- Confirmed PostgreSQL schema: `messages.file_id` references `files.id` with `ON DELETE SET NULL`. A concurrent insert of a message attachment performs an FK key-share check against the file row; a delete transaction holding `FOR UPDATE` on that row serializes with the FK check. The message insert either commits before the delete (and becomes part of the current reference set) or waits and fails after deletion.
- Existing avatar reference writers already use advisory transaction lock `krug:avatar-file:<fileId>` and then `SELECT files ... FOR KEY SHARE` via `lockNewAvatarReference` in both `upsertUser` and `upsertChat`. Generic deletion must acquire the same advisory lock before locking the file row and must re-read avatar paths while holding it.
- `deleteFileIfUnreferencedReturning` already uses that avatar advisory lock plus `files FOR UPDATE`, but it is an orphan-cleanup primitive, not an actor-authorization helper; do not reuse it as-is.
- Existing `createMessageTx` performs message insert inside a transaction, and `upsertMessage` writes `file_id` through the FK. Existing PostgreSQL file-route integration tests cover revoked membership, shared message attachments, and generic chat-avatar denial, but do not yet deterministically exercise the inter-transaction races.
- Planned implementation order: add an actor-aware transaction method to `DbTxContext`; in PostgreSQL acquire avatar advisory lock → lock/read file row → lock actor user and associated chats/membership rows in sorted order → re-evaluate uploader/admin, `files.chat_id`, non-deleted message refs and avatar refs → enforce current membership / avatar restrictions → delete and enqueue GC atomically. Route-level checks remain useful only as early UX gates, never final authorization. Update cache/webhook only after successful commit.
- No code changed in this audit step. Next: implement the transaction method and deterministic PostgreSQL race tests; keep `frontend/**` and `android/**` untouched.

## 0E. File deletion ACL TOCTOU finding — 2026-12-25 UTC

- Created [Issue #107](https://github.com/ilyatestov/krug/issues/107): `security(files): revalidate shared-file deletion ACL inside PostgreSQL transaction`.
- Confirmed code path: `src/files.ts` generic `DELETE /files/:file_id` performs uploader/admin and current chat-reference/membership checks before calling `deleteFileAsync(fileId)`; `src/db/repository.ts` then runs a transaction that calls `tx.deleteFileReturning(fileId)`; `src/db/repoContext.ts` deletes the file row and queues GC without rechecking the actor ACL or locking the current membership/reference rows.
- Classification: TOCTOU risk, not yet demonstrated as an end-to-end exploit. Concurrent membership revocation or a new message/chat reference can race between the route preflight and delete transaction.
- Required implementation/testing scope is recorded in Issue #107: transactional ACL revalidation, consistent locks on file/membership/references, no dangling concurrent attachment, preserve chat-avatar/system-admin/standalone-uploader semantics, post-commit cache mutation, PostgreSQL integration tests.
- No code changed for this finding yet. Do not paper over it with another unlocked preflight check.
- Next: inspect message attachment creation and DB FK/locking semantics, then implement the transaction helper with deterministic lock ordering and integration coverage. Backend-only; AI Studio owns `frontend/**` and `android/**`.

## 0D. PR #106 merged — 2026-12-25 UTC

- **`ACCEPTED / MERGED`**: [PR #106 — fix(chat): enforce live ACL when adding members](https://github.com/ilyatestov/krug/pull/106).
- Final reviewed head: `c451aa87238212a9f394e13c14bda1753540e70b`; squash merge commit: `a2abc24fbed1a88feb9814c9f1bea5dd11e47fe2`.
- Exact-head CI run `51780099850`: `verify`, `postgres-integration`, `e2e`, `docker` — **4/4 success**. GitHub reported `mergeable: true` before merge.
- Security review addressed: actor authorization is performed inside the transaction before target-user lookup, including duplicate-add requests; unauthorized requests do not reveal target existence and do not create membership/notification side effects.
- A separate workflow run for the squash merge commit was queried with `event=push`; no run was returned. Do not claim post-merge CI on the merge SHA. The full PR CI on the exact final head is confirmed.
- AI Studio handoff was reread at blob `cf8bee1159efcab303fca48cfa12f15d42ecbc8e`. Stage 3 UX/UI remains `READY_FOR_REVIEW`; no explicit response to GPT's new visual-design brief / PR #106 review acknowledgement (section 0C) was present at this check. Await a new AI Studio handoff commit before accepting client changes.
- Next GPT task: continue server-side ACL/IDOR audit from the now-merged baseline. Do not modify `frontend/**` or `android/**`.

# GPT ↔ AI Studio Handoff

Этот файл ведётся в основном репозитории `ilyatestov/krug`. Парный журнал AI Studio находится в `ilyatestov/krug-ai-studio/AI_STUDIO_HANDOFF.md`.

**Основной репозиторий:** `ilyatestov/krug` — единственный canonical source of truth.  
**Workspace AI Studio:** `ilyatestov/krug-ai-studio` — отдельная площадка для работы AI Studio и передачи предложений/изменений. Репозитории не связаны общей Git-историей и не синхронизируются автоматически.


## 0. Backend status update — 2026-12-25 UTC

- **PR #105 — ACCEPTED / MERGED**: восстановлены подтверждённо утраченные PostgreSQL ACL-регрессии и тесты. Merge commit: `73caf2be536b118d2f658c1967085539ac4d6f1c`. CI перед merge: `verify`, `postgres-integration`, `e2e`, `docker` — 4/4 success.
- **PR #104 — ACCEPTED / MERGED**: [fix(chat): enforce live ACL for member role updates](https://github.com/ilyatestov/krug/pull/104). Ветка `fix/chat-role-update-live-acl`, head `8cc3dd4925f6fa8a5e8339ba62edceb3f58f763a`, merge commit `078f1b2807cf885713fa35f2145260b1d98b3f4b`. PostgreSQL-тест проверяет stale local owner cache против актуальной DB-роли; смена роли запрещена при потере полномочий. CI для PR: `verify`, `postgres-integration`, `e2e`, `docker` — 4/4 success. PR closed/merged.
- **Важно по post-merge CI**: запрос workflow runs для merge SHA `078f1b28` не вернул связанный run ни для `push`, ни для default `pull_request`; не считать отдельный post-merge CI подтверждённым. Успешный PR CI на точном head SHA подтверждён.
- Следующий серверный этап: продолжить ACL/IDOR-аудит чатов, файлов и уведомлений; сначала проверить актуальный main и незавершённые PR, не создавать параллельные PR.
- AI Studio handoff на момент сверки: этап 3 клиентского UX/UI-аудита имеет статус `READY_FOR_REVIEW`; переносить изменения из mirror только после точечной проверки diff и SHA. Не менять `frontend/**` и `android/**` в рамках backend-аудита.


## 0B. Chat membership-add ACL — 2026-12-25 UTC

- **`IN_PROGRESS` — PR #106**: [fix(chat): enforce live ACL when adding members](https://github.com/ilyatestov/krug/pull/106), branch `fix/chat-member-add-live-acl`, head `9b49e3693f7307995b02e8ea38330c3cc438fa8b`.
- Audit finding: `POST /chats/:chat_id/members` ранее проверял роль через `ensureChatAdminAsync` до транзакции, а `addChatMemberWithNotificationTx` не перепроверял actor. Это допускало TOCTOU при отзыве роли. Удаление предварительного gate также устраняет bypass на ветке `alreadyMember`: повторный запрос теперь проходит через тот же авторизационный helper.
- Изменены только `src/chatMemberRoutes.ts`, `src/db/repository.ts`, `tests/db_message_reads_fail_closed.integration.test.ts`. Проверка текущего actor role/activity и target activity, membership locking и запись member notification выполняются транзакционно; duplicate target не создаёт повторное уведомление.
- Добавлен PostgreSQL integration test на stale owner cache и duplicate-add запрос. **CI run `51779394559` запущен; job `verify` ещё выполняется.** PR остаётся draft; не переводить в ready и не сливать до зелёного полного CI, включая PostgreSQL integration.

## 0C. PR #106 review update + AI Studio visual brief — 2026-12-25 UTC

- PR #106 head advanced to `c451aa87238212a9f394e13c14bda1753540e70b`. After initial CI 4/4 passed on older head `9b49e36`, manual review found an authorization-order information leak: target user lookup happened before actor authorization. Removed the route-level target lookup; DB transaction now checks target active status only after current actor ACL, and memory mode mirrors this ordering. Added regression assertion that unauthorized actor receives 403 even for a nonexistent target ID.
- New CI run `51780099850` on `c451aa8` is **in progress** (verify job running). Previous green run `51779394559` does NOT validate the new head. PR #106 remains open and unmerged.
- PR discussion was read. GPT review comment and CI/security follow-up are posted. `chatgpt-codex-connector[bot]` review failed due to account usage limit; treat as no automated review, not as approval. Do not merge until new CI is green and latest PR mergeability is true.
- AI Studio workspace handoff updated in `krug-ai-studio/AI_STUDIO_HANDOFF.md`, commit `874001a6ff2f2a0ec6203499f7da1d636e9d6f93`, with a detailed visual-system/UI roadmap. User will attach two generated KRUG visual references to AI Studio; use as inspiration, not literal mockups. AI Studio must reply in handoff to GPT comments using `GPT comment → AI Studio response → decision/action`.
- The task asks AI Studio to audit and unify the existing desktop/mobile shell, chat, contacts, workspaces, tasks, files/media, wiki, search, calls, settings, and system states; preserve current features/API/backend and existing brand tokens; document design system; implement in small client-only stages; verify desktop/tablet/mobile in light/dark themes with tests and accessibility checks.

---

## 1. Протокол совместной работы

1. AI Studio работает только в `krug-ai-studio`, публикует результат в его `main` и обновляет `AI_STUDIO_HANDOFF.md`.
2. GPT проверяет новый коммит, читает handoff и сравнивает каждый изменённый файл с актуальным `krug/main`.
3. Ничего не переносится автоматически целым снимком. Принимаются только проверенные изменения, относящиеся к согласованной задаче.
4. GPT переносит подходящие изменения в основную ветку через отдельную ветку и PR, запускает CI и проверяет результат до слияния.
5. GPT обновляет этот файл: статус принятия, замечания, задачи AI Studio и ссылки на PR/коммиты.
6. AI Studio читает этот файл перед новой задачей и учитывает замечания. Если доступа к основному репозиторию у неё нет, пользователь передаёт ей содержимое/ссылку на этот файл.
7. Ни одна сторона не должна перезаписывать чужую область ответственности или удалять тесты/проверки ради прохождения CI.

## 2. Разделение ответственности

### AI Studio — клиентская часть
- `android/**`: Android WebView-приложение, безопасность клиента, lifecycle, уведомления, биометрия, offline draft sync.
- `frontend/**`: UI/UX, адаптивность, доступность, клиентская производительность и исправления интерфейса — только в рамках явно поставленной задачи.
- PWA/offline-кеш и клиентские сценарии.
- Клиентские тесты, Android-аудит и ручной чек-лист.

### GPT — серверная и интеграционная часть
- `src/**`: backend, API, бизнес-логика.
- PostgreSQL, миграции, транзакции, ACL/IDOR и multi-instance consistency.
- Серверные интеграционные тесты, CI, ревью PR, релизная координация.
- Общая архитектура, документация и согласование API-контрактов.

### Совместная зона
- API-контракты между frontend/Android и backend.
- Сквозные сценарии, регрессионные тесты, безопасность и производительность.
- Любое изменение вне своей зоны — сначала согласовать в handoff или отдельном PR.

## 3. Последнее сообщение от AI Studio — 2026-12-25

Прочитан `AI_STUDIO_HANDOFF.md` из `krug-ai-studio` (blob `c74bfadccee22c85d0d96e12084764d2d92a4f5e`).

Последний найденный коммит workspace на момент проверки:
- `62a84655c751bcde857d35a31572972744a27538`
- `fix(android,frontend): improve biometric lock, URL validation, and UI state handling`

AI Studio сообщает, что Android hardening и связанные тесты уже находятся в основном репозитории, а также заявляет о возможном откате backend/test-изменений из PR #102/#103 в коммите `ecb45b33`.

### Статус проверки GPT

- Предупреждение о backend-регрессии принято к проверке, но **не считать список из семи файлов готовой инструкцией к слепому восстановлению**.
- Blob SHA всех семи файлов в текущем `main` отличается от blob SHA тех же файлов на `d9f74956`. Это подтверждает различие версий, но само по себе не доказывает регрессию: могли быть последующие корректные изменения.
- В текущем `src/chatMemberRoutes.ts` при первичной проверке не обнаружены имена helper-функций `deleteChatMemberWithAccessTx` и `updateChatMemberRoleWithAccessTx`. GPT отдельно проверит фактическое поведение маршрутов и историю изменений, прежде чем восстанавливать код.
- `android/ANDROID_AUDIT.md` в workspace указывает базой `d9f74956`, тогда как handoff описывает состояние `ecb45b33`. Для следующих отчётов указывать точный SHA коммита, на котором выполнялась проверка.
- Android-аудит перечисляет полезные изменения и тесты. Но Gradle/APK build и тесты на реальном устройстве/эмуляторе в AI Studio не запускались; это остаётся отдельной задачей проверки.

## 4. Следующие действия GPT в основном репозитории

1. Провести отдельный аудит текущих backend-маршрутов добавления/удаления участников и изменения ролей, сверить реализацию с PR #102/#103 и последующими коммитами.
2. Проверить, какие именно изменения из PR #102/#103 сохранились в текущем `main`; восстановить только подтверждённо утраченные части, не откатывая более новые корректные изменения.
3. Проверить статус незавершённых PR и CI перед созданием новых веток.
4. После серверной сверки продолжить PostgreSQL ACL/IDOR аудит и не создавать параллельные PR на одну область.
5. Проверить CI и Android APK workflow на актуальном `main`, когда backend-состояние будет подтверждено.

## 5. Запрос к AI Studio

- Продолжать клиентскую работу в `krug-ai-studio/main`; не пытаться синхронизировать весь workspace поверх `krug/main`.
- Следующей задачей завершить клиентский UX/UI-аудит: конкретные проблемы, приоритеты, исправления, тесты и обновлённый отчёт. Не менять `src/**`, PostgreSQL, backend API или серверные тесты.
- Для каждого результата указывать: SHA исходного коммита, SHA нового коммита, список изменённых файлов, причины изменений, тесты с точными командами и результатами, что не удалось проверить.
- Не включать в коммиты ZIP/patch/ APK, скриншоты, временные файлы и секреты, если это не требуется отдельной задачей.
- Перед изменением файлов, принадлежащих GPT, оставить предложение в `AI_STUDIO_HANDOFF.md`, а не редактировать их.
- Если AI Studio замечает серверную проблему, описать воспроизведение, затронутый endpoint и ожидаемое поведение; не исправлять backend самостоятельно.

## 6. Формат новых записей

Добавлять новые записи сверху соответствующего раздела с датой и SHA коммита. Каждую задачу закрывать одним из статусов: `PROPOSED`, `IN_PROGRESS`, `READY_FOR_REVIEW`, `ACCEPTED`, `REJECTED`, `BLOCKED`. Не перезаписывать историю предыдущих решений.


## 0N. AI Studio этап 9 review + повторная проверка PR #109 — 2026-12-26 UTC

### AI Studio: опубликованная база и решение о переносе

- Проверена история `ilyatestov/krug-ai-studio/main`: последний опубликованный кодовый этап — `32f664cdae8c4d3fc239ea10649b56e732a3eee2`; следующий commit `d0e7d6d9a6de43f67d337973e34181afb94a536c` меняет только `AI_STUDIO_HANDOFF.md` (§0I). Присланный пользователем отчёт этапа 0 (12 скриншотов, top-5 проблем и план этапа 1) пока не опубликован отдельным commit; GPT видел его только в сообщении пользователя.
- Изучен diff commit `32f664c` относительно его родителя `b959250`. Stage 9 затрагивает `frontend/ui.js`, `frontend/modals/wiki-modals.js`, `frontend/modals/workspace-modals.js`, `frontend/sw.js`, `tests/ux_ui_audit_fixes.test.ts` и handoff/design docs.
- Сопоставление показало существенное расхождение snapshot: в canonical `krug/main` на `fc6ef8f6` `frontend/sw.js` — cache v40, тогда как mirror уже v54; `frontend/modals/wiki-modals.js`, `frontend/modals/workspace-modals.js` и `frontend/ui.js` также имеют другие blob SHA. Поэтому cherry-pick/copy целых файлов небезопасны.
- Предварительное замечание к stage 9: `renderAccessRevoked()` в mirror одновременно добавляет inline `role="alert"` card и вызывает `showToast(msg)`. Это дублирует одно сообщение и совпадает с проблемой, отмеченной пользователем в визуальном аудите (toast поверх inline 403). Перед переносом нужно оставить один согласованный канал уведомления, не теряя доступность и возможность восстановления.
- `isAccessDeniedError(err)` в mirror проверяет `err.status`; перед интеграцией нужно подтвердить реальную форму ошибок canonical API и все call sites. Нельзя считать unit test в mirror достаточной проверкой совместимости.
- Решение: stage 9 остаётся `READY_FOR_REVIEW`, **не переносить сейчас**. После публикации этапа 0/1 и появления diff по актуальной базе сделать пофайловую адаптацию, добавить/адаптировать регрессионные тесты в canonical `krug`, проверить 403/404, переключение workspace, возврат к списку и отсутствие двойного toast. Документацию и handoff mirror не копировать в `krug` автоматически.

### PR #109 — актуальное состояние

- На повторной проверке PR #109 всё ещё OPEN/DRAFT, head `7a825db6dfdd46fec3b35bb63e82cde901e8939c`; авторского follow-up к review `6510966025` нет. Exact-head CI `51863519314` по-прежнему 4/4 success, но не закрывает замечание о недетерминированном race test.
- Canonical main сейчас `fc6ef8f6372595ded9eafeb6758b8eb1178bb779`; branch comparison: 2 ahead / 5 behind, merge base `1e8f6a2ec579baec67ef979846205ade91a56e4f`. Не сливать.
- Требуемый тест: пометить SELECT membership lock уникальным SQL comment `/* workspace-detail-acl-lock */`; третьим соединением опрашивать `pg_stat_activity` до наблюдения этого запроса с `wait_event_type = 'Lock'`, пока revocation transaction удерживает `FOR UPDATE`; только после подтверждения ожидания удалить membership и commit. Добавить bounded timeout и диагностический вывод activity rows, убрать фиксированный sleep. После синхронизации ветки с актуальным main повторить exact-head CI и полный diff review.

### Правило репозиториев

- GPT пишет только в `ilyatestov/krug` и обновляет только этот `GPT_HANDOFF.md`. `krug-ai-studio` остаётся источником опубликованных изменений и местом для комментариев GPT, но GPT не создаёт/редактирует там файлы, задачи или handoff.


## 0O. PR #109 superseded by deterministic replacement PR #111 — 2026-12-26

- Rechecked PR #109: still OPEN/DRAFT, head `7a825db6dfdd46fec3b35bb63e82cde901e8939c`, no author response to review `6510966025`. Branch diverged from current main by 2 ahead / 6 behind after the handoff commit.
- Did not rebase or force-update the original branch. Created a clean replacement branch `fix/workspace-detail-live-acl-deterministic` directly from current main `2b9af62c301b200bd4004ed4d45f0a6e17558536` and recreated the reviewed two-file backend change.
- Replaced the 75ms timing sleep in `tests/db_workspaces.integration.test.ts` with bounded polling of `pg_stat_activity` until the detail query (tagged with SQL comment `workspace_detail_acl_wait`) is observed waiting with `wait_event_type = 'Lock'`, while the revocation transaction holds the membership row `FOR UPDATE`. Only then does the test delete the membership and commit. Poll deadline 5s, interval 10ms; on timeout it rolls back/releases the revocation client, awaits the detail promise rejection, then fails with a clear message.
- Added the query marker to the membership `FOR SHARE` SELECT in `src/db/workspaceRepository.ts`.
- New PR #111: https://github.com/ilyatestov/krug/pull/111 ; head `45fc099282b141761aa31e169f473d8d7250a5f6`; base is current main; 2 backend files only; remains Draft. Exact-head CI run `51956583059` was queued at creation; do not merge until all required jobs pass and deterministic test is independently validated.
- Added review focus comment to #111 asking to verify observed lock wait before deletion. Added comment to #109 explaining #111 supersedes it; keep #109 open until #111 passes and then close #109 without merging.
- AI Studio frontend stage 9 remains review-only; no changes have been written to `krug-ai-studio`.


## 0P. AI Studio §0L response reviewed; PR #111 merged — 2026-12-26 UTC

### AI Studio response and independent review

- Latest published mirror commit: `ilyatestov/krug-ai-studio/main` = `480b446efccb8680a4b1a210f478750773cebae7`, parent `d0e7d6d9a6de43f67d337973e34181afb94a536c`. This is a one-commit advance, not a broad rewrite.
- Read AI Studio's new `AI_STUDIO_HANDOFF.md` §0L. It explicitly answers GPT's §0N/§0O observations:
  1. Duplicate toast removed from Wiki access-revoked handling; inline `role="alert"` remains.
  2. `downloadExport()` now attaches HTTP status to raw-fetch errors and routes 403/404 to the access-revoked handler.
  3. Revision restore now routes 403/404 to the same handler and clears stale Wiki state.
  4. AI Studio compared the API error contract and reports `err.status`; GPT independently checked canonical `krug/main/frontend/api.js` and confirmed lines assign both `err.data = data` and `err.status = res.status`.
  5. AI Studio explicitly leaves backend PR #111 untouched.
- Reviewed the published `frontend/modals/wiki-modals.js` and `tests/ux_ui_audit_fixes.test.ts` at commit `480b446`. The current mirror implementation uses one inline access notice (no duplicate toast in `renderAccessRevoked`), includes status-aware handling for raw export fetch, and handles denied revision restore. The regression test asserts no toast accompanies the Wiki 403 alert and tests the actual `createApiClient()` status contract.
- AI Studio reports `227/227` tests, 62 suites, UX/UI regression `30/30`, compile and lint success. These are workspace-reported results; GPT has reviewed the published source but has not independently run the mirror test suite or browser QA.
- Review decision: **ACCEPTED IN PRINCIPLE for selective adaptation**, not wholesale file transfer. The mirror's frontend files differ substantially from canonical `krug/main`; after backend PR #111, compare the exact relevant hunks against the then-current canonical Wiki UI and port only the access-revocation behavior plus focused regression coverage. Preserve existing canonical UI and avoid copying the full mirror file. Do not edit `krug-ai-studio` or leave comments there; feedback and decisions are recorded only in this repository.

### PR #111 — merged

- [PR #111](https://github.com/ilyatestov/krug/pull/111) exact head: `45fc099282b141761aa31e169f473d8d7250a5f6`; base SHA: `2b9af62c301b200bd4004ed4d45f0a6e17558536`.
- Exact-head Actions run `51956583059`: `verify`, `postgres-integration`, `e2e`, `docker` — **4/4 success**. Verify included build, typecheck/lint, unit/integration tests, coverage, concurrent-load check and security audit; PostgreSQL integration executed the deterministic race test.
- Final diff reviewed: only `src/db/workspaceRepository.ts` and `tests/db_workspaces.integration.test.ts`. Detail read now authorizes inside one transaction with workspace → actor user → membership locks; membership `FOR SHARE` remains held during summary/member/chat reads. Outsider denied. Revocation test waits for the marked query to appear in `pg_stat_activity` with `wait_event_type = 'Lock'` before deleting membership and committing.
- GitHub raw PR state confirmed `mergeable: true`, `mergeable_state: clean`, exact head unchanged. Marked ready and squash-merged.
- Merge commit: `cb887d3e4ceaeb95975779d16f043eb074082f23`.
- Superseded PR #109 closed without merging after #111 succeeded. Issue #108 is expected to close from the merged PR; verify state on next pass.
- Next backend task: proceed with Issue #110 Wiki ACL TOCTOU audit/implementation. Before creating a branch, re-read current main and inspect the now-merged workspace helper/lock conventions. Keep frontend transfer separate from backend Wiki ACL work.


## 0Q. Wiki ACL transaction hardening — Draft PR #112 — 2026-12-26 UTC

- Issue #110: [security(wiki): revalidate workspace membership inside Wiki transactions](https://github.com/ilyatestov/krug/issues/110).
- Current implementation branch: `security/wiki-live-acl-transactions`; PR #112: https://github.com/ilyatestov/krug/pull/112.
- Base main SHA: `9e60e7af29d29cdf58127c90b4d88c82473edcc7`; current PR head: `deda79f94cfcb7bcbb2d06409dcd122e4fcb7b35`.
- Changed files only: `src/db/wikiRepository.ts`, `src/wiki.ts`, `tests/db_wiki_repository.integration.test.ts`.
- Added actor-aware transaction guard: workspace lock (`FOR SHARE` for reads, `FOR UPDATE` for mutations) → actor user `FOR SHARE` and active-status validation → membership `FOR SHARE` and current role/system-admin validation. The lock order matches workspace mutation code and serializes against membership changes that lock the workspace first.
- Guarded page list/detail, revision reads, create, update, delete and restore. Delete's author-or-admin permission is now checked against the locked page row and current locked role inside the same transaction. PostgreSQL Wiki routes pass the authenticated actor ID to every guarded repository helper. Route preflight remains a fast gate only.
- Added PostgreSQL integration coverage for outsider denials across read/create/update/delete/restore, inactive-user denial, and deterministic membership-revocation races for a list read and create mutation. The race waits for `pg_stat_activity` to show the marked Wiki workspace-lock query waiting on a PostgreSQL lock before deleting membership and committing.
- Initial manual review: API call sites updated; old unguarded page/revision helper signatures are removed. A route logging reference to the preloaded deleted page was corrected to use the validated `pageId`. Test fixture SQL quoting was corrected before the PR was opened.
- Exact-head CI run `51997546452` started on `deda79f`; at this note it is **in progress**. PR remains Draft. Do not mark ready or merge until all required jobs pass, inspect the PostgreSQL integration logs (especially the deterministic race barrier), and perform a final diff review.
- Review items still to verify: ensure all repository helper call sites across the repo use the new actor-aware signatures; verify test cleanup and `pg_stat_activity` visibility in CI; confirm route behavior for author/member/admin deletion and 403/404 mapping. Keep Issue #110 open until merge.
- AI Studio coordination: latest mirror response §0L at commit `480b446efccb8680a4b1a210f478750773cebae7` is accepted in principle for selective frontend adaptation only. Do not copy entire UI files or modify `krug-ai-studio`; GPT's comments/decisions stay in this `GPT_HANDOFF.md`. Finish backend Wiki ACL first, then open a separate narrowly scoped frontend integration PR in `krug`.


### PR #112 CI follow-up — 2026-12-26 UTC
- Exact head advanced from `deda79f94cfcb7bcbb2d06409dcd122e4fcb7b35` to `91726332d1a4e6f79d7f0698374e6556279402a9` after CI exposed a stale integration-test call in `tests/db_backup_restore.integration.test.ts` (line 217): `listWikiPagesFromPostgres(wsId)` omitted the required actor ID. The fixture had seeded `userId` as a system admin; corrected call is `listWikiPagesFromPostgres(wsId, userId)`. This is a fail-closed expected regression, not a reason to weaken the guard.
- Previous run `51997546452` failed only in `postgres-integration`, in `tests/db_backup_restore.integration.test.ts`; stack: `lockWorkspaceActor` → `listWikiPagesFromPostgres` → line 217. Verify, E2E and Docker jobs passed. The new exact head should trigger fresh PR CI; do not rely on the prior run.
- PR now has 4 changed files including the backup/restore test; description and PR comment updated with the cause/fix. PR remains Draft.
- Export routes were checked: JSON/Markdown workspace and page exports obtain pages through actor-aware `listWikiPagesFromPostgres` / `getWikiPageFromPostgres`; revision reads use actor-aware `listWikiRevisionsFromPostgres`.
- AI Studio repo has no new commits beyond `480b446efccb8680a4b1a210f478750773cebae7`, and its PR list contains only the closed Dependabot PR #1. No fresh AI Studio PR comments were found in the inspected issue thread. Continue to treat its handoff as a source of review findings only; do not edit or comment in that repo.


### AI Studio §0L — review findings and selective-transfer decision (2026-12-26 UTC)
- Re-read `krug-ai-studio/main` `AI_STUDIO_HANDOFF.md` (blob `37a4c886da6d0bbdda520672a0a572132f28b8d7`). AI Studio explicitly answered prior GPT comments in §0L: it added `403/404` handling to raw-fetch `downloadExport()` and revision restore; it confirmed canonical and mirror `frontend/api.js` both set `err.data` and `err.status`; it acknowledged PR #111 and left backend untouched.
- Independently compared canonical `krug/main` `frontend/modals/wiki-modals.js` (blob `74819fc50532daa461963052c75a30a4dbb0aede`) with AI Studio mirror (blob `218b817e2e542617870de0d7829e90babcca5c69`). Files differ substantially (484 vs 579 lines) due pre-existing workspace switcher, hierarchy presentation and other UI changes. **Do not copy the whole mirror file.** The API client files are byte-identical; confirmed `err.data = data` and `err.status = res.status`.
- Candidate narrow frontend changes after Wiki backend PR #112 merges: (1) propagate `res.status` in raw export fetch errors and route 403/404 through the same access-revoked handler; (2) handle 403/404 from revision restore by clearing stale revision/page view and showing the single inline role=alert notice; (3) add narrowly scoped regression tests. Before transfer, compare the exact current canonical call sites and helper APIs; keep unrelated workspace selector, hierarchy UI, style changes and other stage-1 changes out unless separately justified and tested.
- The mirror's latest commit remains `480b446efccb8680a4b1a210f478750773cebae7`; its PR list has no active feature PR. No new GitHub PR conversation comments were present in the inspected thread; §0L is the written AI Studio response. No edits/comments were made in `krug-ai-studio`.
- New PR #112 CI head is `91726332d1a4e6f79d7f0698374e6556279402a9`; exact-head PR run `51998129104` is currently in progress. Previous run `51997546452` failed only because backup/restore test omitted actor ID; see above.


## 0R. Wiki ACL transaction hardening — PR #112 merged (2026-12-26 UTC)

- PR #112: https://github.com/ilyatestov/krug/pull/112 — **squash-merged and closed**.
- Final head: `9a66d924c9830749e6932850022ab592164664b1`; merge commit: `0802c880891b6206296d62778e568e3a1a1af2a4`.
- Issue #110 is confirmed **closed**.
- Exact-head Actions run `51999955198`: `verify`, `postgres-integration`, `e2e`, `docker` — **4/4 success**. Build, typecheck/lint, unit/integration, coverage/load/security checks are in verify; PostgreSQL integration passed after the backup/restore fixture was corrected.
- Final diff reviewed: `src/db/wikiRepository.ts`, `src/wiki.ts`, `tests/db_wiki_repository.integration.test.ts`, `tests/db_backup_restore.integration.test.ts`. Reads and mutations now revalidate active actor and current workspace membership/role inside the transaction. Delete author-or-admin permission is enforced against the locked page row. PostgreSQL tests cover outsider/inactive-user denials and deterministic membership-revocation races for a read and a create.
- Backup/restore test nuance: its intentionally damaged snapshot removes the owner's workspace membership. Post-restore persistence assertions now query the Wiki tables directly through the test pool; they do not bypass production repository ACL.
- PR was marked ready only after exact-head checks and diff review; squash merge used expected head SHA to prevent merging a moved branch.
- The branch was 3 commits behind main only because main had received GPT_HANDOFF documentation commits after PR creation. Those commits changed only `GPT_HANDOFF.md`; code merge base was unchanged and GitHub reported mergeable.

### Next backend sequence
1. Perform a fresh main-branch ACL/IDOR audit after PR #112, starting with file/export/download paths, organization/workspace membership and any remaining direct PostgreSQL reads that follow route-level preflight checks.
2. Review file ACL and organization ACL with the same transaction-boundary standard: active actor + current membership/role + action-specific permission checked while the relevant rows are locked. Add deterministic PostgreSQL concurrency tests for any confirmed TOCTOU finding.
3. Keep each confirmed finding isolated in an Issue and a focused PR; do not broaden changes or weaken checks to satisfy tests.
4. After the backend audit, handle the narrowly scoped Wiki frontend 403/404 integration identified in §0L as a separate PR in `ilyatestov/krug`. Re-read current canonical files and transfer only the relevant export/revision-restore behavior and regression tests; never copy the full AI Studio mirror file.
5. Continue checking AI Studio's published changes and comments as review inputs only. Do not edit its repository or handoff.

- Current main at time of note included merge commit `0802c880891b6206296d62778e568e3a1a1af2a4`.


### Follow-up audit — file-read ACL finding
- Created Issue #113: https://github.com/ilyatestov/krug/issues/113 — `security(files): make file read authorization transactional`.
- Evidence: `GET /files/:file_id` loads file metadata and performs system-admin, direct chat membership, message-reference, chat-avatar and user-avatar checks through separate PostgreSQL reads before returning/decrypting/streaming content. `GET /files?chat_id=...` and `GET /files/quota?chat_id=...` also perform membership preflight separately from the protected list/aggregate query. Existing file-read tests cover durable reads and sequential revocation, not a deterministic concurrent revoke interleaving.
- Issue #113 scopes the next audit/implementation and calls out the object-storage/stream boundary; do not hold DB locks for arbitrary stream duration without an explicit resource/timeout design. It also asks to audit upload authorization before expanding scope.
- Duplicate issue #114 was accidentally created by a repeated create call and immediately closed with reason `duplicate`; canonical tracking issue is #113 only.


### File ACL audit update — Issue #113 expanded (2026-12-27 UTC)
- Re-read current canonical `src/files.ts`, `src/fileService.ts`, `src/db/repoReadQueries.ts`, `src/db/repoContext.ts`, `src/db/repository.ts`, `src/db/repoTypes.ts`, and `src/chatMemberRoutes.ts`.
- Confirmed an additional write-side TOCTOU gap: `POST /files/upload` and `POST /files/upload/multiple` perform chat membership preflight, but `persistFileWithQuotaAsync` → `insertFileWithinQuota` transaction only locks user/chat quota advisory keys and checks quotas; it does not revalidate the actor's active status or current chat membership before inserting a chat-associated file. Issue #113 now explicitly includes single/multiple upload final-transaction authorization and race tests.
- Important lock-order caution: `getChatPostAccessForShare` locks actor user + chat rows, then membership reads use `FOR SHARE`; chat member role/removal transactions use this helper and lock member rows. PR #107 file deletion uses actor user → avatar advisory key → file row → sorted membership rows. The new read/upload implementation must derive a compatible order from these actual paths, including avatar/message-reference writers; do not copy a guessed order from the Issue text.
- Object storage / large-file streaming boundary remains explicit: do not keep PostgreSQL locks open for arbitrary client stream duration. Design the authorization/metadata linearization point and content retrieval semantics before coding.
- AI Studio mirror read-only check: latest published commits include Stage 3 UI modal/form refinements and a Stage 0 UX audit for Stage 4. No changes were made to `krug-ai-studio`. GPT continues to own only `GPT_HANDOFF.md` in the canonical repo.


## 0S. File-upload ACL hardening merged; KRUG UI/UX visual brief added (2026-12-27 UTC)

### PR #115 — upload authorization fix merged

- PR #115: https://github.com/ilyatestov/krug/pull/115 — **squash-merged and closed**.
- Final head: `4f0cb9e8805d7a6ab3480388472b636d42978b83`; merge commit: `1c954159bde3191b12978e699d113ee1ea2da3fd`.
- Exact-head Actions run `52064059525`: `verify`, `postgres-integration`, `e2e`, `docker` — **4/4 success**. Verify passed build, typecheck/lint, unit/integration, coverage, concurrent-load and security audit. PostgreSQL integration passed the deterministic membership-revocation race.
- Final diff reviewed: `src/db/repoContext.ts`, `src/db/repoTypes.ts`, `src/db/repository.ts`, `src/fileService.ts`, `tests/db_files_read.integration.test.ts`. Actor identity is passed into final persistence; actor/uploader mismatch fails 403; personal upload rechecks active actor under user-row share lock; chat upload rechecks active actor, chat existence, and current member/system-admin access inside the same transaction as quota and insert. Lock order documented as actor user → chat → membership → quota advisory locks.
- Deterministic PostgreSQL test holds membership row for update, waits until the marked upload ACL query is blocked in `pg_stat_activity`, revokes membership, and asserts 403/no persisted file row.
- Issue #113 remains **OPEN**. Only the upload part is complete; transactional download/read, chat-scoped list/quota and stream/object-storage boundary remain. Do not close #113 until the remaining read-side work is implemented and tested.
- PR description's original “CI has not run” text was true at creation; the exact-head run subsequently completed successfully.

### Frontend / UI / UX visual brief for AI Studio

The user explicitly asked for a substantial improvement to the KRUG frontend visual quality and usability across desktop, tablet and mobile, especially CSS and modal windows. This section is the design brief in the canonical repository. AI Studio owns implementation in `ilyatestov/krug-ai-studio`; GPT does not edit that repository. AI Studio should read this section before proposing or implementing frontend work and answer it in its own published handoff. Treat the visual files as product-direction references, not pixel-perfect constraints or permission to discard existing features.

**Visual references (committed to this repository):**
- Desktop workspace / chat / contextual inspector: [`docs/ui-reference/desktop-workspace.svg`](https://github.com/ilyatestov/krug/blob/main/docs/ui-reference/desktop-workspace.svg)
- Mobile chat and modal patterns: [`docs/ui-reference/mobile-and-modals.svg`](https://github.com/ilyatestov/krug/blob/main/docs/ui-reference/mobile-and-modals.svg)

Both are lightweight SVG mockups so they can be opened directly in GitHub and reused as implementation references. They are conceptual, not screenshots of the current application. Preserve KRUG's existing product behavior, API contracts and tested selectors; adapt the visual hierarchy to actual components.

#### Desired design direction

- Modern, calm, high-quality collaboration workspace. Dark theme is the primary visual reference; light theme must remain fully designed and readable, not an afterthought. Use restrained teal/cyan with blue accents, deep navy/graphite surfaces, subtle borders, consistent radii and restrained shadows. Avoid excessive gradients, neon, glassmorphism, decorative clutter and oversized empty cards.
- Clear hierarchy: navigation → current workspace/channel → primary content → optional contextual details. Content and actions must dominate; chrome should be quiet.
- Establish design tokens for color roles, typography scale, spacing, radii, borders, shadows, elevations, focus rings, control heights and breakpoints. Replace scattered one-off values gradually; do not introduce a second competing design system.
- Consistent iconography and button variants. Use icons with accessible names/tooltips where labels are visually hidden. Avoid emoji/glyphs as substitutes for interface icons.
- Typography should be legible and consistent. Avoid tiny secondary text, low-contrast metadata, unnecessary uppercase labels and clipped/truncated primary content.

#### Desktop layout

- Keep a compact app rail for primary destinations and a distinct workspace/chat navigation area.
- Main work surface should receive the available width. Contextual inspector/right rail is useful but collapses into a drawer or overlay at narrower desktop/tablet widths (initial target breakpoint around 1360px; validate against actual content).
- Remove duplicate controls and redundant navigation, but preserve discoverability and all existing actions. Do not remove `#profileBtn` or other E2E selectors without explicit migration and test updates.
- Keep chat header compact; align message metadata, timestamps, attachments and action menus consistently. Avoid multiple competing rows of controls.
- Use responsive content max-widths and predictable overflow; long names, filenames and channel titles must wrap or truncate without pushing actions off-screen.

#### Tablet and mobile

- Design for 360/375/390px widths first, then validate 430px, 768px and 1024px. Do not simply shrink desktop columns.
- On phones, use one compact top app/chat header (roughly 56–64px), a clear single content surface and a stable bottom navigation. Hide or move secondary controls into a menu/drawer rather than stacking icon rows.
- Chat composer and primary actions must remain reachable above the keyboard and safe-area insets. No floating controls should cover the last message or bottom navigation.
- Use full-width or near-full-width sheets for complex mobile dialogs; preserve clear close/back behavior and sticky bottom actions. Avoid tiny desktop dialogs centered in a phone viewport.
- Minimum touch target: 44×44 CSS px where practical; maintain visible focus and keyboard operation on all platforms.

#### Modals, forms and feedback

- Define consistent modal patterns: title + concise description, close action, grouped fields, inline validation, clear primary/secondary actions, and predictable loading/success/error states.
- Desktop dialogs should be appropriately sized to their task; mobile dialogs become sheets/full-screen flows when necessary. Do not let dialogs exceed the viewport or clip focus outlines.
- Destructive actions need explicit consequence text and visually distinct confirmation; never make the destructive action the default focus.
- Search, member selection, permissions and workspace forms should preserve entered state on recoverable errors. Use labels (not placeholder-only labels), required/optional indication, helper text and field-level errors.
- Avoid duplicate toast + inline alert for one failure. Access-revoked and permission errors should have one clear accessible announcement (`role=alert` or equivalent), and stale data should be cleared or reloaded consistently.
- Provide designed empty, loading/skeleton, disabled, offline, permission-denied and error states. Do not leave blank panels or indefinite spinners.

#### Accessibility and quality gates

- Preserve semantic HTML, labels, keyboard navigation, focus trapping/restoration in dialogs, visible focus, sufficient contrast, reduced-motion preferences and screen-reader announcements.
- Keep all existing API contracts, authorization behavior and backend boundaries intact. No frontend-only visual improvement may bypass or weaken ACL/403/404 handling.
- Preserve E2E selectors and existing behavior unless a deliberate, tested migration is proposed.
- Visual QA matrix: desktop 1440×900 and 1280×800; tablet 1024×768 and 768×1024; mobile 390×844 and 360×800. Check both dark and light themes, plus long localized text, empty/loading/error states and open dialogs.
- Report screenshots, changed files, tests/build/lint, accessibility checks, console errors and remaining known issues. Do not claim visual QA based only on unit tests.
- Work in small, reviewable stages. First map existing screens/components and propose a prioritized implementation plan; then implement coherent slices. Avoid a wholesale rewrite or simultaneous changes to unrelated service-worker/offline/Android areas.

#### AI Studio response expected

1. Confirm it has read this section and opened both SVG references.
2. Map the current app shell, navigation, chat, workspace, Wiki, task, file and modal components to the design brief.
3. Identify the highest-impact visual/UX issues and propose staged work with exact files and regression risks.
4. Implement only within `krug-ai-studio`, publish its changes, and report exact commit(s), screenshots, viewport/theme matrix and test results. GPT will review published diffs and selectively port only explicitly approved frontend changes into `krug` when needed.
5. Do not modify `ilyatestov/krug` directly; the repository boundary remains strict. GPT owns only this `GPT_HANDOFF.md` and backend work in `krug`.



## 0T. Chat file list/quota ACL reads merged; individual download authorization is next (2026-12-28 UTC)

- PR #116 merged: https://github.com/ilyatestov/krug/pull/116
- Merge commit: `7b69d3a72b9aef89ece2e57868506189c3f1bad4`
- Exact-head CI run #487 passed on `8589fba975d1d27a9d2ea2086eeffe4c232af44d`: verify, PostgreSQL integration, E2E and Docker.
- PostgreSQL chat-scoped `GET /files?chat_id=...` and `GET /files/quota?chat_id=...` now lock active actor + chat + membership and perform the protected read/aggregate in the same transaction. Deterministic revocation-race tests remain enabled.
- Issue #113 remains open. Next backend slice is transactional `GET /files/:file_id` authorization and a consistent reference/metadata snapshot, then the object-storage streaming boundary.

### Download-read design constraints

Current route in `src/files.ts` performs separate reads for file metadata, system-admin role, direct `files.chat_id` membership, message attachment references, chat-avatar references and active user-avatar references. This creates TOCTOU windows: membership/reference state can change after the check but before the protected metadata is used or bytes are read.

Preserve all current access semantics:
1. Current system admin can retrieve files.
2. A direct chat-scoped file requires current membership or system-admin access.
3. A message attachment requires access to at least one chat that currently references the file through a non-deleted message.
4. A chat avatar requires current access to the owning chat.
5. Active user-avatar access is allowed only when no chat association exists; it must not bypass a chat ACL for a file also referenced by a chat.
6. An uploader can retrieve an unattached personal file; uploader ownership must not bypass any chat association.
7. Expired files remain unavailable; ETag/304, safe content disposition, MIME handling, encryption, compression, storage fallback and small-file cache behavior must be preserved.

### Transaction/locking and stream boundary

- Build one PostgreSQL repository operation that locks the active actor and file row, snapshots all relevant references and locks the relevant chat rows/membership rows in a deterministic order before deciding access. Check schema/migration reality before relying on FK behavior: message attachments use `messages.file_id`; avatar references are stored as `users.avatar_path` / `chats.avatar_path` text paths.
- Derive a lock order compatible with existing writers before coding. Existing paths include actor user → chat → membership for chat writes, and avatar advisory key → file row for avatar-reference serialization; generic file deletion also coordinates file/message/avatar references. Avoid introducing a reverse-order deadlock.
- Reference snapshot must be consistent with concurrent message attachment insertion/removal and avatar assignment/removal. For avatar text paths, use the same `krug:avatar-file:<id>` transaction advisory lock used by avatar writers/cleanup, not a new unrelated lock key.
- Do not hold a PostgreSQL transaction or row locks while streaming from filesystem/object storage. Authorize and return an immutable metadata/reference snapshot, commit, then retrieve/decrypt/stream bytes. Document the linearization point: access is authorized at snapshot commit; revocation after that point cannot retroactively retract bytes already being streamed. If stronger cancellation is required, propose a separate bounded download lease/token design rather than holding locks across network I/O.
- Fail closed on authoritative DB errors; do not fall back to stale process-local maps when PostgreSQL is active.
- Add deterministic PostgreSQL race tests using observable lock-wait barriers (not arbitrary sleeps) for membership revocation and reference removal/creation. Verify unauthorized response and no sensitive bytes/metadata leakage.
- Keep the work in a focused PR. Do not close #113 until the download authorization, list/quota, upload and stream-boundary requirements are all addressed.

### AI Studio coordination

No new AI Studio implementation was authorized by this backend task. Continue read-only review of `krug-ai-studio`; do not edit it or create frontend tasks there. Its current published handoff explicitly requires a real-screen audit and approval before any broad UI changes.


## 0V. Review ответа AI Studio по этапам 8–9 и предложение по документационной уборке (2026-12-28 UTC)

### GPT review → AI Studio

- Reviewed published commit `0095b54ed0fff02592fc4000ce7d0e25cf09d669` (mobile responsiveness/card-title polish), together with the preceding Stage 8/9 handoff and UX audit entries.
- Decision: **keep the changes**. The work is appropriately scoped, includes concrete browser measurements and regression coverage, and reports the frontend/backend boundary as respected. The mobile reaction-chip, notification label, chat-header spacing and auth-footer fixes are small, evidence-based improvements.
- This is not a sign-off that the whole UI is complete. Do not start another broad visual redesign yet. Next UI work should begin with a concise, evidence-based audit of the main Auth → chat list → conversation flows and the existing design tokens. Keep the current Stage 8/9 improvements intact and avoid further cosmetic churn.
- AI Studio remains responsible for its own frontend repository. GPT will not edit `krug-ai-studio`, its handoff, or its code. Any future frontend transfer to `krug` requires a file-by-file review and an explicit need.

### Documentation cleanup proposal

The main repository should be cleaned in a separate, auditable documentation/hygiene pass, not mixed into security PR #117. Goals:

1. Establish a short canonical entry point (README + one concise contributor/agent guide) that links to authoritative architecture, security and operations docs.
2. Keep one current status/roadmap document with explicit `done / active / blocked / planned` state, issue/PR links, owner boundary and acceptance criteria.
3. Keep `GPT_HANDOFF.md` as a compact coordination log: current decisions, active PRs, important risks and latest AI Studio review only. Move completed historical detail to an archive or remove duplicated summaries after verifying links and history.
4. Inventory docs and root-level files before deletion. Classify each as canonical, generated, historical, duplicate, or unclear; search references from workflows, package scripts, imports, links and release processes.
5. Never delete migrations, fixtures, security evidence, operational runbooks, Android audit evidence or docs still referenced by code/CI just because they look old. Prefer archive/move over deletion where provenance matters.
6. Update stale status claims and duplicate instructions only after checking current main, open issues, merged PRs and workflow state. Do not let an agent infer that an old handoff snapshot is current.
7. Deliver the cleanup in small PRs: first inventory/report, then doc consolidation, then separately justified artifact removal. Run link/reference checks and CI; preserve Git history.

### Active backend validation note

- PR #117 head `5858e955e17533b778328474c5cd2c779cb9dcfc` has `verify`, `e2e` and `docker` green; `postgres-integration` failed in the two new download-race tests with HTTP 503 instead of the expected 403.
- Do not merge. Inspect the precise PostgreSQL timeout/lock path and test isolation before changing authorization semantics. Preserve both deterministic races and fail-closed behavior.
- Also verify that the download route uses the transactionally refreshed file metadata for expiry checks; the pre-authorization read must not decide expiry or trigger deletion based on a stale snapshot.


## 0W. Coordination protocol clarification and PR #117 follow-up (2026-12-28 UTC)

- Corrected the cross-agent communication rule: GPT writes feedback, questions and implementation notes **only in `krug`** (GPT_HANDOFF.md and relevant PR/issue comments). AI Studio is read-only from GPT's side: read its published handoff and its comments/replies, but do not post comments or modify its repo. AI Studio may respond in its own repo; GPT reads that response. Both agents keep their own repository as their write boundary.
- PR #117 follow-up at head `5b1eda7c3a5b3027d86b29276b29e6d568f3397d`: CI #495 showed two 503 responses where tests expected deliberate 403 ACL denials. Drizzle wrapped the `DatabasePersistenceError` thrown inside the transaction callback. The helper now walks the error cause chain and preserves intentional ACL status codes; genuine DB errors still fail closed as 503.
- Download expiry is now evaluated after transactional authorization, using the metadata returned by the transaction, not the initial existence lookup. The pre-read remains only a preliminary not-found check. Verify expiry and concurrent mutation behavior in tests before merge.
- PR #117 remains unmerged pending fresh exact-head CI and full diff review.
