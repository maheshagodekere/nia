# Repository Map

Non-obvious architectural seams, build entrypoints, and ADR filenames (consult before editing `src/`, `web/`, `scripts/`, or `deploy/`).

## ADR Index (`docs/adr/`)

- `0001-typescript-single-process-sqlite-stack.md` — Node LTS, SQLite WAL, Drizzle, Hono, React/Vite
- `0002-multi-stage-url-extraction-and-no-denial-policy.md` — 4-stage extraction waterfall, 3-state **Extraction Completeness**, lazy Playwright
- `0003-assistant-shell-and-capability-boundaries.md` — Static **Capability** registry in `src/main.ts`, zero `src/shell/` → `src/capabilities/` imports
- `0004-telegram-transport-capture-ux-and-recall.md` — `getUpdates` commit-before-ack, 4-tier coalesced pacer, recall commands & `bm:` callbacks
- `0005-tag-dashboard-remote-access-and-auth.md` — Loopback bind, `Tailscale-User-Login`, `Host`/CSRF checks, Variant A **Tag Dashboard**
- `0006-llm-abstraction-summarization-and-tagging.md` — `LlmClient` seam, `DEFAULT_LLM_MODEL`, Gemini 2.5 `thinkingBudget` vs. Gemini 3 `thinkingLevel`, **Tag** taxonomy
- `0007-sql-data-model-url-canonicalization-and-capture-queue.md` — 5 SQLite tables, standalone FTS5, Stage 0 canonicalizer, 6-state **Capture** queue
- `0008-ubuntu-deployment-supervision-secrets-backups-and-observability.md` — `systemd`, `setup`/`deploy`/`restore`, backups, JSON `ShellLogger`, ops alerts

## Build & TypeScript Boundaries

- `tsconfig.json` — Typechecks `src/**/*.ts`, `tests/**/*.ts` (Node types), `scripts/**/*.ts`.
- `tsconfig.web.json` — Typechecks `web/src/**/*.{ts,tsx}` and `tests/web/**/*.tsx` (DOM + React JSX).
- `tsconfig.server.json` → `dist/main.js`, `dist/cli/{setup,backup,restore}.js` (invoked by `deploy/systemd/*.service` and `scripts/restore.sh`).
- `vite.config.ts` → `dist/web/` (served by `src/shell/http.ts` when `staticDir` is set).

## Key Cross-File Seams

- **Typed SSE contract (`src/shell/events.ts` + `src/capabilities/bookmark/events.ts`):** Capabilities augment `ShellEventMap` via declaration merging; `web/src/lib/types.ts` consumes `BookmarkEventMap` via `onBookmarkSseEvent` so server and SPA stay compile-time aligned without `src/shell/` importing `src/capabilities/*`.
- **Single FTS5 compiler (`src/capabilities/bookmark/fts-query.ts`):** Shared by **Tag Dashboard** (`queries.ts`) and Telegram `/find` (`telegram-recall.ts`).
- **Dual shutdown signals (`src/shell/shutdown.ts`):** `worker.stop()` uses an immediate sleep-abort signal during the 35 s drain window and only aborts in-flight extraction/LLM work on `forceAbortSignal` timeout.
- **Telegram status reconciliation (`src/capabilities/bookmark/status-sync.ts`):** `reconcileStatusReplyAfterOpen` prevents `Queued` bubbles from freezing if a worker claims and advances a **Capture** before `openStatusReply()` resolves.
- **Capability-agnostic restore (`src/shell/restore.ts` + `src/capabilities/bookmark/restore.ts`):** `restoreDatabaseFromSnapshot` stays domain-free; `src/cli/restore.ts` injects the Bookmark `afterRestore` FTS5 rebuild hook.
- **Pre-migration snapshots (`src/db/pre-migration-backup.ts`):** Compares `__drizzle_migrations.created_at` against `drizzle/meta/_journal.json` `entry.when`, taking a `verifySqliteIntegrity`-checked `VACUUM INTO` snapshot before pending migrations.
- **Composition-root test harness (`tests/helpers/shell-harness.ts`):** Wires `createAssistantShell` + `createBookmarkCapability` against temp SQLite with injectable ports (`autoStartWorkers` defaults `false` for deterministic tests; enable explicitly for concurrency tests).
