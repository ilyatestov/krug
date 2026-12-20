# PostgreSQL persistence for chat tasks and workspaces

Status: in progress. The first vertical slice persists chat tasks in PostgreSQL and performs a one-time import of legacy snapshot tasks when the new table is empty; workspace persistence, DB-aware backup export, and cross-instance workspace tests remain outstanding.

## Current behavior

- Before this PR, `src/tasks.ts` read and wrote `db.chatTasks` and `db.tasksByChat` in the process. The task routes now use `public.chat_tasks` as the source of truth whenever PostgreSQL persistence is enabled; the maps remain the no-DB fallback.
- `src/workspaces.ts` reads and writes `db.workspaces`, `db.workspaceMembers`, `db.workspaceChats`, and their indexes in the process.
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
2. [x] Add PostgreSQL task repository operations. [ ] Add typed workspace repository operations and transactions around workspace creation + owner membership, invite joining, member/role changes, and workspace/chat linking.
3. [x] Refactor task routes to await PostgreSQL reads/writes. Keep current authorization checks and response JSON stable. Use PostgreSQL-generated IDs; never allocate IDs from process-local counters when DB persistence is active. The task repository is the source of truth when PostgreSQL is enabled; memory remains the no-DB fallback.
4. [ ] Refactor workspace routes and serialization to load membership/chat relationships from the repository. Avoid relying on process-local maps for access-control decisions in DB mode.
5. Keep in-memory behavior only as an explicit no-PostgreSQL development/test fallback. Do not silently fall back to memory after a PostgreSQL write failure.
6. [x] Import legacy snapshot tasks once when the new PostgreSQL task table is empty, without overwriting an existing DB task set. [ ] Extend backup export so snapshots include current DB-backed tasks; PostgreSQL remains the source of truth when enabled.
7. [x] Add an opt-in PostgreSQL integration test for concurrent task creation, list/stat aggregation, updates, deletes, and chat-delete cascade. [ ] Extend it to rollback, restart recovery, and two application instances observing each other's changes.

## Acceptance criteria

- Existing HTTP response shapes and access-control behavior remain compatible.
- With PostgreSQL enabled, tasks and workspaces survive process restart and are immediately visible across two app instances.
- Failed multi-step writes roll back completely.
- DB outages return a service error; they never report a successful write to memory only.
- With PostgreSQL disabled, current in-memory tests and local development continue to work.
- Migrations are idempotent and safe to rerun.
- Tests cover legacy backup restore and export after DB hydration.
- CI runs build, lint, unit/integration, E2E, and Docker checks successfully.

## Explicit non-goals

- Do not rewrite the Express/TypeScript modular monolith.
- Do not remove the in-memory fallback in the same change.
- Do not treat Redis as the source of truth for these records.
- Do not change public API payloads unless a separate compatibility plan and tests justify it.
