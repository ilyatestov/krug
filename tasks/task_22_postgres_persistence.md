# PostgreSQL persistence for chat tasks and workspaces

Status: implemented (CI PostgreSQL verification pending push). Chat tasks, workspace CRUD, and scheduled messages all use PostgreSQL repositories and DB-backed routes (`0008_chat_tasks`, `0009_workspaces`, `0010_scheduled_messages`), with one-time imports of legacy snapshots when tables are empty and `FOR UPDATE SKIP LOCKED` single-delivery claiming for scheduled message dispatchers. Async backup export reads current PostgreSQL records, and `POST /admin/backup/restore` performs atomic, parameterized transactional restore (`BEGIN` / `TRUNCATE` / FK-ordered inserts / `setval` / `COMMIT` with rollback on error) across all 22 persisted PostgreSQL tables.

## Current behavior

- Before this PR, `src/tasks.ts` read and wrote `db.chatTasks` and `db.tasksByChat` in the process. The task routes now use `public.chat_tasks` as the source of truth whenever PostgreSQL persistence is enabled; the maps remain the no-DB fallback.
- Before this stage, `src/workspaces.ts` read and wrote the workspace maps in-process. The workspace routes now use PostgreSQL as the source of truth when configured; the maps remain the no-DB fallback.
- Snapshot persistence is a recovery/export mechanism, not a transactional multi-instance database. Two app instances can diverge and overwrite each other's in-memory state.

## Target data model

### Chat tasks

Create `chat_tasks` with:
- generated primary key;
- `chat_id` FK to chats with ON DELETE CASCADE;
- `created_by` FK to users;
- nullable `assignee_id` and `completed_by` FKs to users with ON DELETE SET NULL;
- title, completion flag, nullable ISO calendar due-date string;
- created/updated/completed timestamps.

Indexes: `(chat_id, is_done, id)` for the current ordered list and `(assignee_id, due_date)` for future personal task views. Add a check constraint for the completion flag; validate due dates in the application and tests.

### Workspaces

Create:
- `workspaces`: owner FK, unique invite code, name/description/color and timestamps;
- `workspace_members`: workspace/user FKs, role constrained to owner/admin/member, joined timestamp, unique (workspace_id, user_id);
- `workspace_chats`: workspace/chat FKs, added_by FK and timestamp, unique (workspace_id, chat_id).

Use cascading deletes for workspace-owned memberships and chat links. Do not cascade-delete chats when a workspace is removed.

## Implementation sequence

1. [x] Add the Drizzle task schema and an idempotent `0008_chat_tasks` migration. It verifies the table, indexes, and expected constraints before recording the migration.
2. [x] Add PostgreSQL task repository operations. [x] Add typed workspace repository operations and transactions around workspace creation + owner membership, invite joining, member/role changes, and workspace/chat linking.
3. [x] Refactor task routes to await PostgreSQL reads/writes. Keep current authorization checks and response JSON stable. Use PostgreSQL-generated IDs; never allocate IDs from process-local counters when DB persistence is active. The task repository is the source of truth when PostgreSQL is enabled; memory remains the no-DB fallback.
4. [x] Refactor workspace routes and serialization to load membership/chat relationships from the repository. Access-control decisions in DB mode use PostgreSQL membership and user-role records.
5. Keep in-memory behavior only as an explicit no-PostgreSQL development/test fallback. Do not silently fall back to memory after a PostgreSQL write failure.
6. [x] Import legacy task and workspace snapshot records once when the corresponding PostgreSQL tables are empty, without overwriting an existing DB dataset. [x] Async backup export reads current DB-backed tasks and workspaces instead of stale in-memory maps. [x] Restore snapshots into PostgreSQL transactionally (`src/db/backupRestore.ts`, `restoreStoreSnapshotAsync`, `POST /admin/backup/restore`); PostgreSQL remains the source of truth when enabled, and `memDb` + cache are updated only after `COMMIT`.
7. [x] Add PostgreSQL integration tests for concurrent task creation, list/stat aggregation, updates, deletes, chat-delete cascade, workspace transactions, invite joins, member roles, chat links, rollback, snapshot export, and transactional backup restore + restart visibility (`tests/db_backup_restore.integration.test.ts`). Unit/HTTP tests with a transactional fake `PoolClient` (`tests/p3_8_postgres_backup_restore.test.ts`) verify FK ordering, parameterized inserts, sequence resets, fail-closed validation, and rollback without touching populated dev Cloud SQL data. CI provisions a disposable PostgreSQL service and runs all three suites.

## Acceptance criteria

- Existing HTTP response shapes and access-control behavior remain compatible.
- With PostgreSQL enabled, tasks and workspaces survive process restart and are immediately visible across two app instances.
- Failed multi-step writes roll back completely.
- DB outages return a service error; they never report a successful write to memory only.
- With PostgreSQL disabled, current in-memory tests and local development continue to work.
- Migrations are idempotent and safe to rerun.
- [x] Unit tests (`tests/p3_8_postgres_backup_restore.test.ts`) verify transactional restore SQL ordering, parameterization, sequence resets, fail-closed decryption, and rollback; disposable PostgreSQL integration tests (`tests/db_backup_restore.integration.test.ts`) cover restoring into an already populated database and restart visibility (executed in CI, skipped locally when `KRUG_RUN_POSTGRES_INTEGRATION_TESTS` is not enabled to protect the populated dev database).
- CI runs build, lint, unit/integration, E2E, and Docker checks successfully.

## Explicit non-goals

- Do not rewrite the Express/TypeScript modular monolith.
- Do not remove the in-memory fallback in the same change.
- Do not treat Redis as the source of truth for these records.
- Do not change public API payloads unless a separate compatibility plan and tests justify it.
