# Coding Standards

Judgement-call rules enforced during code review (mechanical rules live in `npm run check` / `scripts/check.mjs`). Always use canonical domain terms from `GLOSSARY.md`.

## External SDK & Mock Fidelity

- Verify mocked third-party SDK request shapes against installed `.d.ts` definitions and per-model-family API contracts (for example, Gemini 2.5 `thinkingBudget` vs. Gemini 3 `thinkingLevel`).
- Derive test expectations from independent sources of truth (SDK types, `DEFAULT_LLM_MODEL`, recorded fixtures) rather than restating the implementation's assumptions inside mocks.

## Async State & Concurrency Reconciliation

- Re-read mutable SQLite columns (`telegram_status_message_id`, `user_note`) inside `BEGIN IMMEDIATE` before finalizing writes or edits instead of trusting pre-`await` snapshots across async I/O or paced queues.
- Reconcile external message IDs immediately after async opens complete (e.g., `reconcileStatusReplyAfterOpen`), and update Telegram status bubbles before requeueing work so a fast worker's completion card is never overwritten by a stale `Queued` edit.
- Cover concurrent-worker behavior with at least one test running real overlapping work rather than relying solely on `autoStartWorkers: false`.

## Fail-Closed Mutating APIs

- Validate mutating HTTP request bodies with Zod schemas.
- Default destructive confirmation flags (such as `confirmMerge` on `PATCH /api/bookmarks/tags/:tagId`) to `false` (`confirmMerge === true`, never `!== false`).

## Secret Redaction Across All Boundaries

- Route all runtime logging through `ShellLogger` and wrap every `catch` block around credential-bearing URLs—including `src/cli/` setup and ops scripts—with `createSecretRedactor` so tokens in error messages or URLs never reach stdout/stderr.

## Module-Seam Tests & Single Persistence Owner

- Arrange tests through composition-root and injected port seams (`tests/helpers/shell-harness.ts`, `extractionPorts`, `FakeLlmClient`) instead of reaching into raw `db`/`sqlite` internals.
- Maintain a single authoritative module per shared query concern (such as `src/capabilities/bookmark/fts-query.ts` across Telegram and **Tag Dashboard**) and decompose modules once mixed responsibilities push them past ~600 lines.

## Privilege Drops in `sudo` Ops Scripts

- In scripts invoked via `sudo` against `nia:nia`-owned `/opt/nia`, run `git`, `npm`, build, and Playwright install steps as `sudo -u "$NIA_USER"`; reserve `root` strictly for `systemctl` and ownership changes.

## Capability-Owned Formatting & Hooks

- Keep `src/shell/` agnostic to **Capability** internals: **Capabilities** provide their own `CapabilityStatus.detailLines`, `CapabilityOpsAlert.title`, `usageHint`, and `afterRestore` hooks rather than shell code casting `metrics` or querying domain tables.

## Same-PR ADR Amendments

- Whenever an implementation intentionally diverges from an ADR (for example, `DEFAULT_LLM_MODEL` or the zero-dependency JSON `ShellLogger`), amend the ADR in the same PR so architectural records stay accurate.
