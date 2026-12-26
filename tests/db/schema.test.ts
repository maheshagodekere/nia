import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDatabase, runMigrations, type DatabaseHandle } from '../../src/db/index.js';
import {
  bookmarks,
  bookmarkTags,
  captures,
  shellState,
  tags,
} from '../../src/db/schema.js';

function createTempDbPath(): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nia-db-test-'));
  return { dir, dbPath: path.join(dir, 'nia.db') };
}

describe('SQLite connection pragmas, Drizzle migrations, and relational constraints', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupFreshDb(): DatabaseHandle {
    const { dir, dbPath } = createTempDbPath();
    const handle = openDatabase(dbPath);
    cleanups.push(() => {
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    runMigrations(handle.db);
    return handle;
  }

  it('configures WAL, foreign_keys, busy_timeout, synchronous, and temp_store pragmas on a fresh temp DB', () => {
    const { sqlite } = setupFreshDb();

    expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);
    // SQLite PRAGMA synchronous: 1 === NORMAL
    expect(sqlite.pragma('synchronous', { simple: true })).toBe(1);
    // SQLite PRAGMA temp_store: 2 === MEMORY
    expect(sqlite.pragma('temp_store', { simple: true })).toBe(2);
  });

  it('creates all 5 core tables and bookmarks_fts via Drizzle migrations and is idempotent', () => {
    const { db, sqlite } = setupFreshDb();

    // Running migrations a second time must be a safe no-op
    expect(() => runMigrations(db)).not.toThrow();

    const objects = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle_%'",
      )
      .all() as Array<{ name: string }>;
    const names = new Set(objects.map((o) => o.name));

    expect(names.has('shell_state')).toBe(true);
    expect(names.has('bookmarks')).toBe(true);
    expect(names.has('tags')).toBe(true);
    expect(names.has('bookmark_tags')).toBe(true);
    expect(names.has('captures')).toBe(true);
    expect(names.has('bookmarks_fts')).toBe(true);

    // Smoke-write shell_state
    const now = Date.now();
    db.insert(shellState)
      .values({ key: 'telegram.last_update_id', value: '100', updatedAt: now })
      .run();
    const row = db
      .select()
      .from(shellState)
      .where(eq(shellState.key, 'telegram.last_update_id'))
      .get();
    expect(row?.value).toBe('100');
  });

  it('enforces foreign-key CASCADE on bookmark_tags and SET NULL on captures.target_bookmark_id', () => {
    const { db } = setupFreshDb();
    const now = Date.now();

    const bookmark = db
      .insert(bookmarks)
      .values({
        canonicalUrl: 'https://example.com/article',
        rawUrl: 'https://example.com/article?utm_source=test',
        resolvedUrl: 'https://example.com/article',
        domain: 'example.com',
        platform: 'web',
        title: 'Example Article',
        summary: 'Concise summary.',
        userNote: 'Check this out',
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'defuddle',
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();

    const tag = db
      .insert(tags)
      .values({ name: 'sqlite', createdAt: now })
      .returning()
      .get();

    db.insert(bookmarkTags)
      .values({ bookmarkId: bookmark.id, tagId: tag.id, createdAt: now })
      .run();

    const capture = db
      .insert(captures)
      .values({
        kind: 'capture',
        targetBookmarkId: bookmark.id,
        rawUrl: bookmark.rawUrl,
        canonicalUrl: bookmark.canonicalUrl,
        status: 'completed',
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      })
      .returning()
      .get();

    // Deleting Bookmark cascades bookmark_tags and sets captures.target_bookmark_id = NULL
    db.delete(bookmarks).where(eq(bookmarks.id, bookmark.id)).run();

    const remainingLinks = db.select().from(bookmarkTags).all();
    expect(remainingLinks).toHaveLength(0);

    const updatedCapture = db
      .select()
      .from(captures)
      .where(eq(captures.id, capture.id))
      .get();
    expect(updatedCapture?.targetBookmarkId).toBeNull();

    // Inserting bookmark_tags for a nonexistent bookmark must fail FK constraint
    expect(() =>
      db
        .insert(bookmarkTags)
        .values({ bookmarkId: 999999, tagId: tag.id, createdAt: now })
        .run(),
    ).toThrow();
  });

  it('enforces the partial unique index for active in-flight canonical_url deduplication on captures', () => {
    const { db } = setupFreshDb();
    const now = Date.now();
    const url = 'https://x.com/alice/status/12345';

    const first = db
      .insert(captures)
      .values({
        kind: 'capture',
        rawUrl: url,
        canonicalUrl: url,
        status: 'queued',
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();

    // Second active in-flight capture for the same canonical_url must fail
    expect(() =>
      db
        .insert(captures)
        .values({
          kind: 'capture',
          rawUrl: url,
          canonicalUrl: url,
          status: 'extracting',
          createdAt: now + 1,
          updatedAt: now + 1,
        })
        .run(),
    ).toThrow();

    // Once the first capture finishes, a new active capture (e.g., reextract) is permitted
    db.update(captures)
      .set({ status: 'completed', completedAt: now + 2, updatedAt: now + 2 })
      .where(eq(captures.id, first.id))
      .run();

    const second = db
      .insert(captures)
      .values({
        kind: 'reextract',
        rawUrl: url,
        canonicalUrl: url,
        status: 'queued',
        createdAt: now + 3,
        updatedAt: now + 3,
      })
      .returning()
      .get();

    expect(second.id).toBeGreaterThan(first.id);
  });

  it('enforces the partial unique index for Telegram replay idempotency while allowing null Telegram IDs', () => {
    const { db } = setupFreshDb();
    const now = Date.now();
    const url = 'https://github.com/org/repo';

    // First Telegram capture (completed)
    db.insert(captures)
      .values({
        kind: 'capture',
        telegramChatId: 10001,
        telegramMessageId: 55,
        rawUrl: url,
        canonicalUrl: url,
        status: 'completed',
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      })
      .run();

    // Replay of the exact same (chat_id, message_id, canonical_url) must fail even after completion
    expect(() =>
      db
        .insert(captures)
        .values({
          kind: 'capture',
          telegramChatId: 10001,
          telegramMessageId: 55,
          rawUrl: url,
          canonicalUrl: url,
          status: 'queued',
          createdAt: now + 1,
          updatedAt: now + 1,
        })
        .run(),
    ).toThrow();

    // Non-Telegram (NULL chat_id/message_id) captures for the same URL (completed) do not collide
    db.insert(captures)
      .values({
        kind: 'reextract',
        telegramChatId: null,
        telegramMessageId: null,
        rawUrl: url,
        canonicalUrl: url,
        status: 'completed',
        createdAt: now + 2,
        updatedAt: now + 2,
        completedAt: now + 2,
      })
      .run();

    expect(() =>
      db
        .insert(captures)
        .values({
          kind: 'reextract',
          telegramChatId: null,
          telegramMessageId: null,
          rawUrl: url,
          canonicalUrl: url,
          status: 'completed',
          createdAt: now + 3,
          updatedAt: now + 3,
          completedAt: now + 3,
        })
        .run(),
    ).not.toThrow();
  });
});
