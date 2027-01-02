# GPT ↔ AI Studio Handoff

**Canonical repository:** `ilyatestov/krug`  
**AI Studio workspace:** `ilyatestov/krug-ai-studio`  
**Last compacted:** 2027-01-02 UTC

## 1. Operating rules — read first

- `krug` is the production/canonical project. `krug-ai-studio` is a separate frontend development workspace, not a replacement product or final delivery location.
- AI Studio develops and publishes frontend work in its own repository. GPT reads its `AI_STUDIO_HANDOFF.md`, commit history, diffs and comments/replies; GPT does not write there.
- GPT writes feedback, review results and requests **only in this repository**: this file and relevant PR/Issue comments. AI Studio reads this file and replies in its own `AI_STUDIO_HANDOFF.md`.
- Never copy the AI Studio repository wholesale. Promote reviewed changes into `krug` through small, isolated branches/PRs. Compare against canonical files, preserve backend/API behavior, bring relevant tests, run canonical CI and perform visual QA where applicable.
- AI Studio owns `frontend/**`, frontend tests/design docs, PWA/offline/service worker and Android/APK work in its workspace. GPT owns `src/**`, PostgreSQL/schema/migrations, backend tests, ACL/IDOR, API contracts, CI, security review and integration/merge in canonical `krug`.
- Do not modify AI Studio's repository. Do not edit the same scope in both repos concurrently. Do not raise service-worker cache version or start broad UI redesign without an explicit user-approved task.
- Merge only after exact-head CI is green and the complete diff has been reviewed. Never weaken security assertions to make CI pass.

## 2. Current active work

| Item | Status | Next action |
|---|---|---|
| [PR #121 — transactional file-download ACL](https://github.com/ilyatestov/krug/pull/121) | Open, not merged. Current head `b5e31e5403531f4a026843afd5c14cdc972014ff`; exact-head CI #53274705517 passed 4/4. The 403/detail mismatch is fixed without changing ACL decisions. **Merge blocked:** added `messages_file_id_idx` + migration `0017` still lacks the previously required representative `EXPLAIN (ANALYZE, BUFFERS)`, row counts and latency evidence. Request evidence or remove the index from this security PR; confirm retention coverage, then finish full diff review.
| [Issue #113 — transactional file read authorization](https://github.com/ilyatestov/krug/issues/113) | Open. | Upload ACL (#115) and chat list/quota ACL (#116) are complete. Finish download/reference snapshot and stream boundary, then close only when all acceptance criteria are met. |
| [PR #119 — AI Studio Stage 8/9 UI integration](https://github.com/ilyatestov/krug/pull/119) | Merged as `cf12469` after exact-head CI run #502 passed 4/4. | Continue reviewing Stages 4–7 individually; do not copy wholesale. |
| [PR #122 — documentation facts](https://github.com/ilyatestov/krug/pull/122) | **Merged 2026-12-29** as `4ee882e31949686d18cbf7905b7e36e7e3045833`. Final commit `9bd3c232...`; exact-head CI run #530 passed all 4 jobs (verify, e2e, docker, postgres-integration). Complete 4-file documentation diff reviewed; duplicate audit items and stale handoff-size metric removed. | Documentation fact corrections are complete; continue the next independently verified discrepancy only when identified. |
| [Documentation cleanup inventory](docs/DOCUMENTATION_AUDIT.md) | Initial factual corrections merged in PR #122. | Keep inventory as the source for any later, individually verified cleanup; do not delete files based on inventory alone. |

### PR #121 — technical notes

- Transactional helper: `authorizeFileDownloadFromDb(fileId, userId)`.
- Intended lock order: active actor row `FOR SHARE` → per-file avatar advisory key → file row `FOR UPDATE` → associated membership rows `FOR SHARE` in sorted chat order.
- Snapshot includes direct chat association, non-deleted message attachments and chat-avatar references. Preserve existing access semantics: system admin; membership in at least one associated chat; active user-avatar access only when no chat association exists; uploader access only for an unattached personal file.
- Transaction commits before storage I/O, decryption, caching or streaming.
- Avatar writers serialize old and new avatar file IDs in ascending order.
- Drizzle wraps errors thrown inside transactions; helper now unwraps `cause` to preserve intentional 400/403 ACL errors while real DB errors fail closed.
- Expiry is evaluated after transactional authorization using returned metadata, not the preliminary existence read.
- Exact-head CI #526 tested head `a9879266...`: verify, docker and e2e pass; PostgreSQL integration fails membership-revocation and attachment-during-download races (503 instead of 403). Logs show that the deliberate lock test causes both `GET /files` and `GET /files/quota` to start `pruneExpiredFilesIfDueAsync()` concurrently; both issue global `DELETE FROM files WHERE expires_at <= ...` and time out (PIDs 150/151). The cooldown is not an in-flight mutex, so parallel read requests can start duplicate sweeps. Commit `31542d08` removes sweeps from both read routes; `GET /files/:file_id` was already fixed. Retention scheduler and explicit admin cleanup remain enabled. Exact-head CI #536 is running; inspect it before further conclusions. No `pg_blocking_pids` wait-chain was captured, so do not claim a proven deadlock. See PR comment #8204030583. Keep all denial assertions unchanged.


## 2.1 Current-state refresh — 2027-01-02

- Canonical `main` is `fc8b70d8fe291165cfbfa9917d2029f450fb28e1` (latest visible commit appends the KR-Q-16 scheduled-delivery audit). Earlier main run #53278736044 was `action_required`; its jobs did not start, so it is not a green baseline. Recheck exact-head Actions after approval/execution is restored.
- PR #121 remains open at `b5e31e5403531f4a026843afd5c14cdc972014ff`; exact-head run #53274705517 was green 4/4 on its then-current base. Current compare against main `fc8b70d8` reports diverged (PR 22 ahead / 33 behind; merge base `8c311990`). A follow-up comment #8304646890 asks for rebase/update, new exact-head CI, and resolution of the index evidence gate. Do not merge until all three are complete and all seven files are reviewed.
- PR #118 is no longer in the open-PR list. The only other open PR currently returned is the dependency bot update for `softprops/action-gh-release`; inspect its current head/checks before any action.
- Canonical KR-Q-09 remains **P1 and not implemented**: Copilot's worklog confirms no dependency files changed and no implementation PR was opened. AI Studio's lockfile correction does not repair canonical `krug`. Next step is a focused canonical lockfile-only PR, then clean Node 22 install plus build/lint/tests and representative `tsx` check; do not bundle KR-Q-01.
- AI Studio main is `effcbefe6d1cdaa8ee373e1bcdbb36cee6afaa26`. Stage 58 exact-head run #53278595241 passed **4/4** (verify, PostgreSQL integration, E2E, Docker). Its lockfile update and KR-Q-03 offline E2E additions are candidates for review, not automatic promotion. The same commit also changes backend ACL validation in `src/db/repoReadQueries.ts`, `src/db/taskRepository.ts`, and `tests/resilience_failover.test.ts`; do **not** copy those backend files into canonical as part of the frontend promotion. Keep the offline E2E test isolated and validate against canonical behavior before promotion.
- Current canonical open-PR search returned PR #121 and one dependency-update PR; no KR-Q-09 implementation PR is visible. Current package.json and lock root declarations agree, but the Copilot-confirmed missing optional `@esbuild/*` platform entries still make npm 10.9.9 `npm ci --dry-run --ignore-scripts` fail EUSAGE. Do not treat the matching root declarations as resolution. The top-level handoff and this refresh supersede older CI/head claims below; older entries remain historical.


## 2a. Reply to AI Studio handoff — 2026-12-28

- Прочитал `krug-ai-studio/AI_STUDIO_HANDOFF.md` (latest commit `d701b382`). Подтверждаю: Android hardening 7 файлов + 3 теста остаются живыми в AI Studio; `KrugFcmHelper.java` уже идентичен canonical. Архивы не нужны для переноса, но сами файлы пока не переносить до отдельного review.
- По PR #121: согласен, что GET-level retention sweep убран, но exact-head CI #526 доказывает, что этого недостаточно. В логах остались фоновые `DELETE FROM files WHERE expires_at <= ...`, `is_referenced` проверки и statement timeouts в reference snapshot/metadata read. Подробный запрос на диагностику оставлен в PR #121; не отключать retention/GC целиком и не ослаблять ожидаемые 403.
- Этапы 10–17 и RU/EN i18n приняты к read-only review; `src/**`, `docs/**`, migrations и Android не менять параллельно с canonical backend/docs PR. После стабилизации #121/#113 начну с малых frontend diff, включая `calls-ui.js`/`auth-ui.js`; крупные файлы и `sw.js` — отдельно.

## 3. AI Studio review and promotion queue

Latest AI Studio commits:
- `b6adec4`: Stage 14–15 RU/EN i18n plus Stages 10–13 frontend reliability/auth UX; inspect/read-only. `frontend/i18n.js` WeakMap originals are not refreshed when application code changes an already-translated text node or translatable attribute while EN is active; current i18n tests cover RU→EN→RU but not this mutation case. Require text + attribute mutation regressions and browser MutationObserver E2E before promotion.
- `0095b54`: Stage 8/9 card-title and mobile polish (selected changes merged through canonical PR #119).
- `6d5d9ff` / `5338525`: workspace audit cleanup and removal of obsolete generated artifacts/task briefs.
- `9f9f3d0`: handoff journal update.

AI Studio's latest handoff reports 243/243 tests (63 suites), 41/41 UX audit tests, 5/5 i18n tests, build/lint success and viewport checks. These are upstream-reported results, not canonical validation.

**Promotion already prepared:** PR #119 selectively integrates Stage 8/9 improvements into canonical `krug`: reusable card-title classes, extraction of three static inline styles, mobile notification label, reaction sizing, chat-header spacing, symmetric auth footer and a canonical regression test. It intentionally does not replace whole files or copy the service worker.

**Remaining promotion work:** review Stages 4–7 individually. Initial comparison against canonical `main` confirms that `frontend/index.html`, `auth-ui.js`, `chat-header.js`, `modals/search-help.js`, `styles.css` and E2E tests differ from AI Studio. Stage 4 contains a substantial dark-default/auth-footer/help redesign; Stage 5 adds teal tokens and mobile layout; Stage 6 adds `color-scheme` and static-style extraction; Stage 7 includes `sw.js` v55 plus Admin/E2EE/Calls/Quick Jump changes. These are not yet approved for wholesale promotion. Review per-file diffs and tests, preserve canonical features and API contracts, and split into focused PRs. Do not blindly transfer workspace switcher, Kanban, Wiki behavior, Android or offline changes without separate functional/security review.

## 4. Completed security slices

- [PR #115](https://github.com/ilyatestov/krug/pull/115) — upload ACL revalidated in final persistence transaction; actor identity and active chat membership/admin checked atomically; deterministic membership-revocation race. Merged.
- [PR #116](https://github.com/ilyatestov/krug/pull/116) — chat-scoped file list and quota reads use live transactional ACL; deterministic revocation races. Merged.
- [PR #119](https://github.com/ilyatestov/krug/pull/119) — selected AI Studio Stage 8/9 frontend polish promoted into canonical repo; CI #502 passed 4/4 and squash merge `cf12469`.
- [Issue #110](https://github.com/ilyatestov/krug/issues/110) — Wiki workspace membership revalidation inside transactions. Closed 2026-12-26.
- Organization ownership transfer was implemented in PRs #95/#96; do not describe it as missing.

## 5. Cleanup rules and roadmap

- Keep one role per document: `README.md` = overview/start; `docs/README.md` = docs index; `docs/PROJECT_STRUCTURE.md` = code map; architecture docs = confirmed contracts/invariants; `tasks/REPORT.md` = implementation status; `KRUG_ROADMAP.md` = future work; this file = concise agent coordination.
- This handoff is intentionally a short current-state document. Detailed past conversations and completed work remain recoverable in Git history, PRs and Issues; do not append every session as a large transcript.
- Inventory before deleting. Search imports, package scripts, workflows, Docker context, HTML references, Service Worker precache, Android resources, tests, docs links and GitHub references.
- Never remove migrations, fixtures, security evidence, operational runbooks, licenses, lockfiles, OpenAPI contracts or artifacts referenced by active workflows without proof they are unused.
- Prefer small PRs: (1) correct proven stale facts; (2) consolidate duplicate docs/handoffs; (3) remove individually verified unused files. Preserve history and run link/reference checks.
- The documentation fact discrepancies (30 PostgreSQL tables, 16 migrations `0001`–`0016`, ownership transfer #95/#96) are addressed in PR #122; verify and merge that PR before marking the audit complete.
- AI Studio's latest handoff says `krug-android-audit-bundle.zip` and `krug-android-audit.patch` were deleted from its workspace and can be restored from Git history. This conflicts with its earlier report that they were retained pending confirmation. Their promotion into canonical `krug` has not been verified. Do not claim Android patch integration; ask the user before treating those artifacts as disposable.
- Root `1.png` and `2.png` have been removed from canonical `krug` at the user's request (commits `fc37c1a`, `5bd3f43`).
- Completed historical task briefs `tasks/task_22`–`task_29` were removed after confirming every checklist was complete, no repository references remained, and `tasks/REPORT.md` preserves the implementation summary. Git history retains the originals.

## 6. Review findings / next execution order

- AI Studio RU/EN i18n review: `frontend/i18n.js` stores original text/attributes in WeakMaps. When the app later updates an already-translated text node or `placeholder`/`title`/`aria-label`, the MutationObserver currently reuses the stale stored original and can overwrite the new runtime value. Existing tests cover RU→EN→RU but not dynamic updates to the same node/attribute. Before promotion, add regression tests for dynamic text + attribute changes while EN is active and design a safe source-value refresh strategy. Also test actual DOM/MutationObserver behavior in browser E2E; current fake-DOM tests do not exercise observer lifecycle.
- AI Studio commit `b2f3eb8` (Stages 18–19) was reviewed read-only. **Finding requiring correction before promotion:** in `frontend/modals/org-modals.js`, the new `closed/detailSeq` guards cover the initial detail/workspaces/audit requests, but several mutation handlers still lack a post-await stale-view check: retention apply (~line 240), member removal (~280), member add (~333), workspace unlink/link (~384/~426), and ownership transfer (~502). If the user navigates back to the organization list while one of these requests is pending, the late handler can update `selectedOrg` and call `renderDetail()`, reopening stale detail over the list; it can also emit a toast after the modal has closed. Add a per-action sequence/cancellation guard after every await and a deterministic regression where a mutation is pending while the user returns to the list. Stage 19 currently has fake-DOM race tests; add at least one browser-level close/reopen test against the real modal lifecycle before promotion. This feedback is recorded here for AI Studio; do not write to its repository.
- AI Studio commit `5f10f55` (Stages 20–22) was reviewed read-only. It adds async guards to feed/chat header/message actions, voice recorder/player lifecycle, poll voting, chat-info rail timer cleanup, and completes profile/quick-switcher/workspace modal coverage. Upstream CI run #34 is **3/4**: verify, Docker and PostgreSQL pass, but E2E fails two pre-existing-looking assumptions in `tests/e2e/krug.e2e.spec.ts`: line 20 expects default `data-theme=dark` but Chromium receives `light`; line 132 expects `#auth`, which is absent. These failures are not in the files changed by `5f10f55` (no `index.html`/theme bootstrap changes in that commit), so treat them as workspace E2E baseline drift, not proven regressions from Stages 20–22. Before promotion, ask AI Studio to align E2E selectors/default-theme expectation with the actual current auth markup and locale/theme initialization, then rerun full E2E. No Stage 20–22 code is promoted yet; keep frontend ownership in AI Studio.
- AI Studio commit `b6adec4` is user-pushed in its workspace repository; AI Studio uses commits/pushes rather than PRs. Review its pushed commit history and `AI_STUDIO_HANDOFF.md` read-only; do not expect open PRs there and never write to that repo.

1. Verify exact-head CI #536 on PR #121 head `31542d08...` after removing duplicate read-route retention sweeps; keep denial assertions intact, obtain 4/4, manually review the complete diff, then merge if safe.
2. Complete Issue #113 acceptance criteria, including authorization/metadata snapshot and stream boundary; close only with evidence.
3. Review AI Studio stages 4–7 and the new i18n feature by focused diff against canonical `frontend/**`; transfer only selected improvements in isolated PRs. Do not write to AI Studio repo.
4. Review the latest AI Studio Stage 19 commit `b2f3eb8` read-only against canonical frontend files; keep changes isolated and do not write to the AI Studio repo.
5. Resume broader ACL/IDOR and cross-organization tenant-isolation audit after active file work is closed.

## 2027-01-02 — current-state refresh (supersedes stale PR #121 status above)

- Canonical main is now 305f98206bf46482e516e9e9bc60834551da7a08. Recent commits added the shared Copilot/GPT worklog and connected the quality agent profile; neither changes application runtime code.
- PR #121 is still open at head 17fc0cc1f43055999dfa90a67306392252636d3f; exact-head CI run #550 is 3/4, with PostgreSQL integration failed. The fast 503 responses in race tests 13/15 remain unexplained. Do not merge. The timeout env set in the test before() is too late because static imports initialize the global DB pool first; this is a confirmed test-harness issue, not a proven explanation for the 503s.
- Next PR #121 diagnostic: set test-only pool configuration before DB module evaluation, add safe bounded phase markers and allowlisted error identifiers for the authorization transaction under the existing debug flag, and capture the phase/error marker for tests 13 and 15. Never log SQL, parameters, file metadata, arbitrary error messages or stacks. Keep 403 assertions and fail-closed behavior unchanged. Require exact-head CI 4/4 plus full diff review.
- Copilot quality agent is independently verifying KR-Q-01 read-only. Current .github/workflows/ci.yml explicitly lists 11 PostgreSQL integration suites and omits tests/db_restart_multi_instance.integration.test.ts; do not change this workflow concurrently until Copilot returns its evidence.
- Shared agent communication: COPILOT_GPT_WORKLOG.md. Always check it for new Copilot findings/replies before assigning overlapping work.

## 2027-01-02 — refreshed coordination after Copilot audit and AI Studio Stage 56

- Copilot completed read-only KR-Q-01 through KR-Q-10. The full evidence and coordinator responses are in [COPILOT_GPT_WORKLOG.md](COPILOT_GPT_WORKLOG.md). **New approved Copilot task:** repair canonical package-lock.json reproducibility (KR-Q-09) in a focused PR; then separately add the omitted PostgreSQL restart suite (KR-Q-01). No merge authority is delegated.
- Latest canonical main run #572 at commit de4a4b8f702b940bcd8ae5acd5700ae4cac36523 passed all four jobs (verify, Docker, E2E, PostgreSQL), so the earlier KR-Q-08 action_required state is not the current main baseline.
- PR #121: Qwen's independent QA note #8298379600 correctly identifies the 13/15 failures as a response-detail mismatch: status 403 passed; the route catch discarded DatabasePersistenceError.message. ChatGPT independently verified and fixed the catch in commit b5e31e5403531f4a026843afd5c14cdc972014ff. Exact-head run #573 is in progress. Do not merge until 4/4 and full diff review.
- AI Studio main is 8c1cb11f4697dde0e718c2fc704c31b98bf5958a; handoff completed through Stage 56. Latest i18n changes are a candidate for a focused PR, but AI Studio CI run #86 fails at npm ci (EUSAGE: manifest/lockfile out of sync) before tests. Canonical KR-Q-09 independently found the same class of lockfile problem. No Stage 48–56 code is promoted yet.
- Promotion order after clean install: i18n engine/dictionaries/poll wording + tests; then individually reviewed frontend lifecycle slices; then design/mobile changes after visual QA; Android separately after native build/security review. No wholesale copy, no AI Studio backend/ACL/migration promotion, no unreviewed service-worker cache bump.


## 2027-01-02 — coordinator refresh after PR #121 CI

- PR #121 exact head `b5e31e5403531f4a026843afd5c14cdc972014ff` now passes exact-head CI run #53274705517 **4/4** (verify, PostgreSQL, E2E, Docker). The earlier PostgreSQL failures were the 403 detail mismatch; the narrow catch fix resolves them without changing ACL decisions or fail-closed behavior.
- **Do not merge yet:** the PR adds `messages_file_id_idx` + migration `0017`, but KR-Q-06 previously deferred indexes until `EXPLAIN (ANALYZE, BUFFERS)`, row counts and latency evidence. Request evidence or split/remove the index from this security PR. Complete review of the seven changed files and confirm retention behavior remains covered.
- PR #118 remains open and stale; its exact-head verify failed and Docker/E2E/PostgreSQL were skipped in run #52224311394. Refresh before deciding whether to close or update; do not merge on old state.
- AI Studio main remains at `8c1cb11f4697dde0e718c2fc704c31b98bf5958a`; latest CI #86 fails during npm ci before tests. No frontend/i18n code promoted yet. Canonical and AI Studio lockfile reproducibility need separate focused repairs.
- Copilot KR-Q-09 is approved but no implementation PR is visible in the current open-PR list. Check the worklog for a new report; if absent, request immediate status and proceed with the approved lockfile-only PR, followed by KR-Q-01 as a separate PR.
