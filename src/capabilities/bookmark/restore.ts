import type Database from 'better-sqlite3';
import { rebuildBookmarksFts } from '../../db/fts.js';
import type { NiaDatabase } from '../../db/index.js';

export interface BookmarkRestoreVerification {
  readonly bookmarkCount: number;
  readonly tagCount: number;
  readonly ftsRebuilt: boolean;
}

/**
 * Bookmark-Capability-owned post-restore hook (ADR-0003):
 * Verifies Bookmark & Tag counts and rebuilds `bookmarks_fts` on the staged SQLite handle
 * before the Assistant Shell atomically swaps the restored database into place.
 */
export function verifyAndRebuildBookmarksAfterRestore(context: {
  readonly db: NiaDatabase;
  readonly sqlite: Database.Database;
}): BookmarkRestoreVerification {
  const { db, sqlite } = context;

  const hasBookmarks = Boolean(
    sqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bookmarks'")
      .get(),
  );
  const hasTags = Boolean(
    sqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tags'")
      .get(),
  );
  const hasFts = Boolean(
    sqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bookmarks_fts'")
      .get(),
  );

  let ftsRebuilt = false;
  let bookmarkCount = 0;
  let tagCount = 0;

  if (hasBookmarks && hasFts) {
    rebuildBookmarksFts(db);
    ftsRebuilt = true;
  }

  if (hasBookmarks) {
    const row = sqlite
      .prepare('SELECT COUNT(*) AS count FROM bookmarks')
      .get() as { count: number };
    bookmarkCount = Number(row.count);
  }

  if (hasTags) {
    const row = sqlite
      .prepare('SELECT COUNT(*) AS count FROM tags')
      .get() as { count: number };
    tagCount = Number(row.count);
  }

  return {
    bookmarkCount,
    tagCount,
    ftsRebuilt,
  };
}
