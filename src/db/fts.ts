import { sql, type SQL } from 'drizzle-orm';
import type { NiaDatabase } from './index.js';

/**
 * Minimal Drizzle SQL executor accepted by FTS5 helpers so callers can pass either
 * a Drizzle `tx` inside `db.transaction((tx) => ...)` or the top-level `db`.
 */
export interface DrizzleSqlExecutor {
  run(query: SQL): unknown;
}

/**
 * Atomically synchronizes standalone `bookmarks_fts` rows for the given Bookmark IDs
 * inside the caller's active SQLite transaction (ADR-0007).
 */
export function syncBookmarksFts(
  tx: DrizzleSqlExecutor,
  bookmarkIds: readonly number[],
): void {
  const uniqueIds = [...new Set(bookmarkIds)];
  for (const id of uniqueIds) {
    tx.run(sql`DELETE FROM bookmarks_fts WHERE rowid = ${id}`);
    tx.run(sql`
      INSERT INTO bookmarks_fts (
        rowid,
        title,
        summary,
        user_note,
        domain,
        canonical_url,
        tags_text
      )
      SELECT
        b.id,
        b.title,
        b.summary,
        COALESCE(b.user_note, ''),
        b.domain,
        b.canonical_url,
        COALESCE(GROUP_CONCAT(t.name, ' '), '')
      FROM bookmarks b
      LEFT JOIN bookmark_tags bt ON bt.bookmark_id = b.id
      LEFT JOIN tags t ON t.id = bt.tag_id
      WHERE b.id = ${id}
      GROUP BY b.id
    `);
  }
}

/**
 * Atomically rebuilds the entire standalone `bookmarks_fts` virtual table from
 * `bookmarks`, `bookmark_tags`, and `tags` (recovery / maintenance helper, ADR-0007).
 */
export function rebuildBookmarksFts(db: NiaDatabase): void {
  db.transaction((tx) => {
    tx.run(sql`DELETE FROM bookmarks_fts`);
    tx.run(sql`
      INSERT INTO bookmarks_fts (
        rowid,
        title,
        summary,
        user_note,
        domain,
        canonical_url,
        tags_text
      )
      SELECT
        b.id,
        b.title,
        b.summary,
        COALESCE(b.user_note, ''),
        b.domain,
        b.canonical_url,
        COALESCE(GROUP_CONCAT(t.name, ' '), '')
      FROM bookmarks b
      LEFT JOIN bookmark_tags bt ON bt.bookmark_id = b.id
      LEFT JOIN tags t ON t.id = bt.tag_id
      GROUP BY b.id
    `);
  });
}
