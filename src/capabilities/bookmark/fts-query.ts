const MAX_FTS5_TOKENS = 20;

/**
 * Compiles a raw user search string into a safe SQLite FTS5 query consisting of
 * implicit-AND quoted prefix tokens (`"token"*`).
 *
 * Extracts Unicode letter/digit tokens so FTS5 operators (`-`, `:`, `"`, `*`, `^`,
 * parentheses, AND/OR/NOT/NEAR) can never trigger FTS5 syntax errors (ADR-0007).
 * Returns `null` when no searchable tokens remain.
 */
export function compileFts5Query(raw: string): string | null {
  const matches = raw.match(/[\p{L}\p{N}]+/gu);
  if (!matches || matches.length === 0) {
    return null;
  }

  return matches
    .slice(0, MAX_FTS5_TOKENS)
    .map((token) => `"${token}"*`)
    .join(' ');
}
