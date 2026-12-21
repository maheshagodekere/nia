# TypeScript Single-Process Modular Monolith with SQLite and Hono/React

Nia runs on a single-user, CPU-only Ubuntu PC as a multi-**Capability** assistant shell whose v1 ships the **Bookmark** **Capability** (Telegram intake, durable **Capture** queue, multi-stage URL extraction, LLM summarization/tagging, and the **Tag Dashboard**). We chose **TypeScript on Node.js (LTS)** running as a **single modular-monolith process** backed by **SQLite (WAL mode + FTS5)** via **`better-sqlite3` + Drizzle ORM**, with **Hono** serving a compiled **React + Vite SPA** for the **Tag Dashboard**, offloading heavy extractors (`yt-dlp`, lazy-launched Playwright Chromium) to bounded child processes.

## Considered Options

- **Python (`trafilatura` + native `yt-dlp` + FastAPI):** Strongest zero-subprocess extraction stack and native path to local ML libraries, but splits the codebase across two languages/toolchains for an interactive **Tag Dashboard** (or limits the UI to server-rendered HTMX) and provides weaker static type enforcement across **Capability** boundaries. Invoking `yt-dlp` as a CLI subprocess from Node.js also brings operational benefits (independent `yt-dlp -U` upgrades and hard timeout kills).
- **Go (`go-trafilatura` + `chromedp`/`rod`):** Lowest idle RAM and single static binary, but lacks first-party Playwright support and Defuddle-grade Markdown clipping; Chromium dominates peak RAM during Stage 3 **Captures** regardless of host language.
- **PostgreSQL + split Web / Bot-Worker services (or Next.js metaframework):** Adds a separate database daemon, major-version upgrade overhead, cross-process coordination, and SSR/framework lifecycle friction with a long-lived Telegram `getUpdates` poller, with no real single-user throughput benefit over SQLite WAL.
- **Hono JSX SSR + HTMX / Raw SQL or Kysely:** Fewer moving parts upfront, but less ergonomic for stateful multi-**Tag** curation and growing **Capability** schemas than React + Drizzle ORM (which still allows raw SQL for FTS5 and `BEGIN IMMEDIATE` queue transactions).

## Consequences

- All SQLite writes serialize cleanly through one Node.js process (`better-sqlite3` synchronous transactions), eliminating cross-process `SQLITE_BUSY` contention and enabling zero-lag in-process worker wakeups and SSE updates to the **Tag Dashboard**.
- Any future CPU-heavy **Capability** (e.g., local audio transcription or OCR) must run in a bounded child process, Node worker thread, or dedicated sidecar rather than on the main event loop.
- Database backups are atomic single-file operations (`VACUUM INTO` / `.backup()`), and full-text search uses SQLite's built-in FTS5 with zero extra services.
