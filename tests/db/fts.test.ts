import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { bookmarks, bookmarkTags, tags } from '../../src/db/schema.js';
import { rebuildBookmarksFts, syncBookmarksFts } from '../../src/db/fts.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

describe('Standalone bookmarks_fts sync, delete trigger, and rebuild', () => {
  const dbs: TestDatabase[] = [];

  afterEach(() => {
    while (dbs.length > 0) {
      dbs.pop()?.cleanup();
    }
  });

  function setupDb(): TestDatabase {
    const testDb = createTestDatabase('nia-fts-');
    dbs.push(testDb);
    return testDb;
  }

  function ftsMatchRowIds(testDb: TestDatabase, matchQuery: string): number[] {
    const rows = testDb.sqlite
      .prepare('SELECT rowid FROM bookmarks_fts WHERE bookmarks_fts MATCH ? ORDER BY rowid ASC')
      .all(matchQuery) as Array<{ rowid: number }>;
    return rows.map((r) => r.rowid);
  }

  function assertFtsIntegrity(testDb: TestDatabase): void {
    expect(() =>
      testDb.sqlite.exec("INSERT INTO bookmarks_fts(bookmarks_fts) VALUES('integrity-check')"),
    ).not.toThrow();
  }

  it('atomically syncs Bookmark fields and joined Tags into bookmarks_fts with diacritic removal and prefix search', () => {
    const testDb = setupDb();
    const now = Date.now();

    const bookmarkId = testDb.db.transaction((tx) => {
      const bm = tx
        .insert(bookmarks)
        .values({
          canonicalUrl: 'https://sqlite.org/wal',
          rawUrl: 'https://sqlite.org/wal',
          resolvedUrl: 'https://sqlite.org/wal',
          domain: 'sqlite.org',
          platform: 'web',
          title: 'Résumé of SQLite WAL Concurrency',
          summary: 'Deep dive into write-ahead logging and Café benchmarks.',
          userNote: 'Must revisit for Nia storage layer',
          completeness: 'full',
          completenessReason: null,
          extractorUsed: 'defuddle',
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();

      const t1 = tx.insert(tags).values({ name: 'sqlite', createdAt: now }).returning().get();
      const t2 = tx.insert(tags).values({ name: 'databases', createdAt: now }).returning().get();

      tx.insert(bookmarkTags)
        .values([
          { bookmarkId: bm.id, tagId: t1.id, createdAt: now },
          { bookmarkId: bm.id, tagId: t2.id, createdAt: now },
        ])
        .run();

      syncBookmarksFts(tx, [bm.id]);
      return bm.id;
    });

    // Diacritic removal (unicode61 remove_diacritics 2)
    expect(ftsMatchRowIds(testDb, '"resume"')).toEqual([bookmarkId]);
    expect(ftsMatchRowIds(testDb, '"cafe"')).toEqual([bookmarkId]);
    // 2-3 char prefix index
    expect(ftsMatchRowIds(testDb, '"sq"*')).toEqual([bookmarkId]);
    // user_note, domain, tags_text searchable
    expect(ftsMatchRowIds(testDb, '"revisit"')).toEqual([bookmarkId]);
    expect(ftsMatchRowIds(testDb, '"databases"')).toEqual([bookmarkId]);
    assertFtsIntegrity(testDb);
  });

  it('updates bookmarks_fts when Tags change and rolls back atomically on transaction abort', () => {
    const testDb = setupDb();
    const now = Date.now();

    const { bookmarkId, oldTagId, newTagId } = testDb.db.transaction((tx) => {
      const bm = tx
        .insert(bookmarks)
        .values({
          canonicalUrl: 'https://example.com/ts',
          rawUrl: 'https://example.com/ts',
          domain: 'example.com',
          platform: 'web',
          title: 'TypeScript Patterns',
          summary: 'Modular monolith guide.',
          completeness: 'full',
          completenessReason: null,
          extractorUsed: 'defuddle',
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();

      const oldTag = tx.insert(tags).values({ name: 'legacy-tag', createdAt: now }).returning().get();
      const newTag = tx.insert(tags).values({ name: 'typescript', createdAt: now }).returning().get();
      tx.insert(bookmarkTags)
        .values({ bookmarkId: bm.id, tagId: oldTag.id, createdAt: now })
        .run();
      syncBookmarksFts(tx, [bm.id]);

      return { bookmarkId: bm.id, oldTagId: oldTag.id, newTagId: newTag.id };
    });

    // Replace tag inside transaction and sync FTS
    testDb.db.transaction((tx) => {
      tx.delete(bookmarkTags).where(eq(bookmarkTags.tagId, oldTagId)).run();
      tx.insert(bookmarkTags)
        .values({ bookmarkId, tagId: newTagId, createdAt: now + 1 })
        .run();
      syncBookmarksFts(tx, [bookmarkId]);
    });

    expect(ftsMatchRowIds(testDb, '"typescript"')).toEqual([bookmarkId]);
    expect(ftsMatchRowIds(testDb, '"legacy"')).toEqual([]);

    // Aborted transaction must NOT mutate bookmarks_fts
    expect(() =>
      testDb.db.transaction((tx) => {
        tx.update(bookmarks)
          .set({ title: 'Aborted Title' })
          .where(eq(bookmarks.id, bookmarkId))
          .run();
        syncBookmarksFts(tx, [bookmarkId]);
        throw new Error('force rollback');
      }),
    ).toThrow('force rollback');

    expect(ftsMatchRowIds(testDb, '"aborted"')).toEqual([]);
    expect(ftsMatchRowIds(testDb, '"typescript"')).toEqual([bookmarkId]);
    assertFtsIntegrity(testDb);
  });

  it('removes the FTS5 entry via AFTER DELETE trigger without index corruption when a Bookmark is deleted', () => {
    const testDb = setupDb();
    const now = Date.now();

    const bookmarkId = testDb.db.transaction((tx) => {
      const bm = tx
        .insert(bookmarks)
        .values({
          canonicalUrl: 'https://example.com/delete-me',
          rawUrl: 'https://example.com/delete-me',
          domain: 'example.com',
          platform: 'web',
          title: 'Ephemeral Quantum Article',
          summary: 'Unique xylophone token.',
          completeness: 'full',
          completenessReason: null,
          extractorUsed: 'defuddle',
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      syncBookmarksFts(tx, [bm.id]);
      return bm.id;
    });

    expect(ftsMatchRowIds(testDb, '"xylophone"')).toEqual([bookmarkId]);

    // Delete Bookmark directly without calling syncBookmarksFts
    testDb.db.delete(bookmarks).where(eq(bookmarks.id, bookmarkId)).run();

    expect(ftsMatchRowIds(testDb, '"xylophone"')).toEqual([]);
    const countRow = testDb.sqlite
      .prepare('SELECT COUNT(*) as count FROM bookmarks_fts')
      .get() as { count: number };
    expect(countRow.count).toBe(0);
    assertFtsIntegrity(testDb);
  });

  it('rebuilds the entire bookmarks_fts index cleanly via rebuildBookmarksFts', () => {
    const testDb = setupDb();
    const now = Date.now();

    const bm1 = testDb.db
      .insert(bookmarks)
      .values({
        canonicalUrl: 'https://example.com/one',
        rawUrl: 'https://example.com/one',
        domain: 'example.com',
        platform: 'web',
        title: 'First Bookmark',
        summary: 'Alpha content.',
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'defuddle',
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();

    const bm2 = testDb.db
      .insert(bookmarks)
      .values({
        canonicalUrl: 'https://example.com/two',
        rawUrl: 'https://example.com/two',
        domain: 'example.com',
        platform: 'web',
        title: 'Second Bookmark',
        summary: 'Beta content.',
        completeness: 'partial',
        completenessReason: 'paywalled',
        extractorUsed: 'medium',
        createdAt: now + 1,
        updatedAt: now + 1,
      })
      .returning()
      .get();

    const tag = testDb.db
      .insert(tags)
      .values({ name: 'engineering', createdAt: now })
      .returning()
      .get();
    testDb.db
      .insert(bookmarkTags)
      .values({ bookmarkId: bm2.id, tagId: tag.id, createdAt: now })
      .run();

    // Simulate out-of-sync FTS5 table (empty before rebuild)
    expect(ftsMatchRowIds(testDb, '"alpha"')).toEqual([]);
    expect(ftsMatchRowIds(testDb, '"engineering"')).toEqual([]);

    rebuildBookmarksFts(testDb.db);

    expect(ftsMatchRowIds(testDb, '"alpha"')).toEqual([bm1.id]);
    expect(ftsMatchRowIds(testDb, '"engineering"')).toEqual([bm2.id]);
    assertFtsIntegrity(testDb);
  });
});
