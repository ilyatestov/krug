# GPT ↔ AI Studio Handoff

**Canonical repository:** `ilyatestov/krug`  
**AI Studio workspace:** `ilyatestov/krug-ai-studio`  
**Last compacted:** 2026-12-28 UTC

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
| [PR #121 — transactional file-download ACL](https://github.com/ilyatestov/krug/pull/121) | Open, not merged. Latest head `2a34fdd188bacdd780f43fd8a49871e0ba447734`. PRs #117/#120 closed as superseded; this branch is based on current main. | Obtain fresh exact-head CI including the new expiry-metadata race test; inspect all lock paths and merge only after 4/4 checks. |
| [Issue #113 — transactional file read authorization](https://github.com/ilyatestov/krug/issues/113) | Open. | Upload ACL (#115) and chat list/quota ACL (#116) are complete. Finish download/reference snapshot and stream boundary, then close only when all acceptance criteria are met. |
| [PR #119 — AI Studio Stage 8/9 UI integration](https://github.com/ilyatestov/krug/pull/119) | Merged as `cf12469` after exact-head CI run #502 passed 4/4. | Continue reviewing Stages 4–7 individually; do not copy wholesale. |
| [Documentation cleanup inventory](docs/DOCUMENTATION_AUDIT.md) | Inventory created; no speculative deletions. | Verify schema/migration facts and doc references, then split cleanup into small PRs. |

### PR #117 — technical notes

- Transactional helper: `authorizeFileDownloadFromDb(fileId, userId)`.
- Intended lock order: active actor row `FOR SHARE` → per-file avatar advisory key → file row `FOR UPDATE` → associated membership rows `FOR SHARE` in sorted chat order.
- Snapshot includes direct chat association, non-deleted message attachments and chat-avatar references. Preserve existing access semantics: system admin; membership in at least one associated chat; active user-avatar access only when no chat association exists; uploader access only for an unattached personal file.
- Transaction commits before storage I/O, decryption, caching or streaming.
- Avatar writers serialize old and new avatar file IDs in ascending order.
- Drizzle wraps errors thrown inside transactions; helper now unwraps `cause` to preserve intentional 400/403 ACL errors while real DB errors fail closed.
- Expiry is evaluated after transactional authorization using returned metadata, not the preliminary existence read.
- CI #495 tested earlier head `5858e955...`; it is not valid for the current PR #120 head. PR #121 was opened on current main to trigger fresh exact-head CI. Codex review could not run because its usage limit was reached; this is neither approval nor a code finding.

## 3. AI Studio review and promotion queue

Latest AI Studio commits:
- `0095b54`: Stage 8/9 card-title and mobile polish.
- `6d5d9ff`: documentation/audit cleanup; handoff reduced from 1043 lines / 166 KB to about 10 KB; obsolete screenshots, temporary script and completed task briefs removed in that workspace.

AI Studio reports 235/235 tests, build/lint success and 12/12 viewport overflow checks. These are upstream-reported results, not canonical validation.

**Promotion already prepared:** PR #119 selectively integrates Stage 8/9 improvements into canonical `krug`: reusable card-title classes, extraction of three static inline styles, mobile notification label, reaction sizing, chat-header spacing, symmetric auth footer and a canonical regression test. It intentionally does not replace whole files or copy the service worker.

**Remaining promotion work:** review Stages 4–7 individually. Prioritize user-visible/accessibility fixes and error-state handling only when they still apply to canonical code. Check dependencies on API/backend changes and preserve canonical features. Do not blindly transfer the workspace switcher, Kanban, Wiki behavior, Android or offline changes without a separate functional/security review.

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
- Known discrepancies to resolve from source of truth: PostgreSQL table count (README says 22; other docs say 27); migration range (some docs stop at 0013 while current docs/roadmap mention 0016); stale architecture claim about organization ownership transfer. Verify schema/migrations/PRs before changing counts or status.
- AI Studio has separately retained `krug-android-audit-bundle.zip` and `krug-android-audit.patch` pending confirmation that the Android patch has been promoted to canonical `krug`. Do not delete these until that transfer is verified.
- Root `1.png` and `2.png` have been removed from canonical `krug` at the user's request (commits `fc37c1a`, `5bd3f43`).
- Completed historical task briefs `tasks/task_22`–`task_29` were removed after confirming every checklist was complete, no repository references remained, and `tasks/REPORT.md` preserves the implementation summary. Git history retains the originals.

## 6. Next execution order

1. Finish PR #117 safely; exact-head CI and full manual review before merge.
2. Finish PR #119 exact-head CI and canonical visual QA; merge if clean.
3. Continue the file-read issue #113 only for remaining stream/reference edge cases, then close with evidence.
4. Review AI Studio Stages 4–7 by focused diff and promote useful changes in separate PRs.
5. Continue canonical documentation cleanup from `docs/DOCUMENTATION_AUDIT.md`; do not combine it with security or UI PRs.
6. Resume broader ACL/IDOR and cross-organization tenant-isolation audit after active file work is closed.
