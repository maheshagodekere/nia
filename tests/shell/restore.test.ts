import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyAndRebuildBookmarksAfterRestore } from '../../src/capabilities/bookmark/restore.js';
import { bookmarks, bookmarkTags, tags } from '../../src/db/schema.js';
import { runOnlineBackup } from '../../src/shell/backup.js';
import { restoreDatabaseFromSnapshot } from '../../src/shell/restore.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

const tempDirs: string[] = [];
const openDbs: TestDatabase[] = [];

function makeTempDir(prefix = 'nia-restore-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.cleanup();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Verified SQLite restore (restoreDatabaseFromSnapshot)', () => {
  it('quarantines old DB/-wal/-shm files, verifies integrity_check, rebuilds FTS5, sets 0600, and recovers exact Bookmark & Tag counts', async () => {
    const srcDb = createTestDatabase('nia-restore-src-');
    openDbs.push(srcDb);
    const backupDir = makeTempDir('nia-restore-backups-');
    const targetDir = makeTempDir('nia-restore-target-');
    const nowMs = Date.UTC(2026, 5, 14, 10, 0, 0);

    // Seed 2 Bookmarks and 3 Tags into source DB
    const bm1 = srcDb.db
      .insert(bookmarks)
      .values({
        canonicalUrl: 'https://example.com/alpha',
        rawUrl: 'https://example.com/alpha',
        resolvedUrl: 'https://example.com/alpha',
        domain: 'example.com',
        platform: 'web',
        title: 'Alpha Architecture Guide',
        summary: 'Deep dive into resilient backups.',
        userNote: 'Key reference',
        author: 'Author A',
        publishedAt: null,
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'defuddle',
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      .returning()
      .get();

    const bm2 = srcDb.db
      .insert(bookmarks)
      .values({
        canonicalUrl: 'https://example.com/beta',
        rawUrl: 'https://example.com/beta',
        resolvedUrl: 'https://example.com/beta',
        domain: 'example.com',
        platform: 'web',
        title: 'Beta Recovery Runbook',
        summary: 'Step-by-step SQLite verification.',
        userNote: null,
        author: 'Author B',
        publishedAt: null,
        completeness: 'partial',
        completenessReason: 'paywalled',
        extractorUsed: 'defuddle',
        createdAt: nowMs + 1000,
        updatedAt: nowMs + 1000,
      })
      .returning()
      .get();

    const t1 = srcDb.db.insert(tags).values({ name: 'sqlite', createdAt: nowMs }).returning().get();
    const t2 = srcDb.db.insert(tags).values({ name: 'ops', createdAt: nowMs }).returning().get();
    const t3 = srcDb.db.insert(tags).values({ name: 'backup', createdAt: nowMs }).returning().get();

    srcDb.db
      .insert(bookmarkTags)
      .values([
        { bookmarkId: bm1.id, tagId: t1.id, createdAt: nowMs },
        { bookmarkId: bm1.id, tagId: t2.id, createdAt: nowMs },
        { bookmarkId: bm2.id, tagId: t3.id, createdAt: nowMs },
      ])
      .run();

    // Intentionally leave bookmarks_fts empty before backup to prove restore runs rebuildBookmarksFts()
    srcDb.sqlite.exec('DELETE FROM bookmarks_fts');

    const backup = await runOnlineBackup({
      dbPath: srcDb.dbPath,
      backupDir,
      now: () => new Date(nowMs),
    });
    expect(backup.status).toBe('ok');
    expect(backup.archivePath).not.toBeNull();

    // Populate target directory with an old DB + stale -wal and -shm files
    const targetDbPath = path.join(targetDir, 'nia.db');
    fs.writeFileSync(targetDbPath, 'OLD_DB_CONTENTS');
    fs.writeFileSync(`${targetDbPath}-wal`, 'STALE_WAL_CONTENTS');
    fs.writeFileSync(`${targetDbPath}-shm`, 'STALE_SHM_CONTENTS');

    const restored = await restoreDatabaseFromSnapshot({
      snapshotPath: backup.archivePath!,
      targetDbPath,
      now: () => new Date(nowMs + 60_000),
      afterRestore: verifyAndRebuildBookmarksAfterRestore,
    });

    expect(restored.integrityOk).toBe(true);
    expect(restored.postRestore.bookmarkCount).toBe(2);
    expect(restored.postRestore.tagCount).toBe(3);
    expect(restored.postRestore.ftsRebuilt).toBe(true);
    expect(restored.quarantineDir).not.toBeNull();
    expect([...restored.quarantinedFiles].sort()).toEqual(['nia.db', 'nia.db-shm', 'nia.db-wal']);

    // Verify quarantined originals exist untouched in quarantine dir
    expect(fs.readFileSync(path.join(restored.quarantineDir!, 'nia.db'), 'utf-8')).toBe(
      'OLD_DB_CONTENTS',
    );
    expect(fs.readFileSync(path.join(restored.quarantineDir!, 'nia.db-wal'), 'utf-8')).toBe(
      'STALE_WAL_CONTENTS',
    );
    expect(fs.readFileSync(path.join(restored.quarantineDir!, 'nia.db-shm'), 'utf-8')).toBe(
      'STALE_SHM_CONTENTS',
    );

    // Stale -wal / -shm are cleared at target location; restored DB is 0600
    expect(fs.existsSync(`${targetDbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${targetDbPath}-shm`)).toBe(false);
    expect(fs.statSync(targetDbPath).mode & 0o777).toBe(0o600);

    // Verify restored DB contents + FTS5 search
    const verifyDb = new Database(targetDbPath, { readonly: true });
    try {
      expect(verifyDb.pragma('integrity_check', { simple: true })).toBe('ok');
      const ftsHits = verifyDb
        .prepare("SELECT rowid FROM bookmarks_fts WHERE bookmarks_fts MATCH '\"alpha\"*'")
        .all() as Array<{ rowid: number }>;
      expect(ftsHits).toHaveLength(1);
    } finally {
      verifyDb.close();
    }
  });

  it('rejects a corrupt .db.gz archive without quarantining or modifying the existing target DB', async () => {
    const workDir = makeTempDir('nia-restore-corrupt-');
    const targetDbPath = path.join(workDir, 'nia.db');
    fs.writeFileSync(targetDbPath, 'EXISTING_LIVE_DB');

    const corruptArchivePath = path.join(workDir, 'corrupt.db.gz');
    fs.writeFileSync(corruptArchivePath, zlib.gzipSync(Buffer.from('definitely not a sqlite file')));

    await expect(
      restoreDatabaseFromSnapshot({
        snapshotPath: corruptArchivePath,
        targetDbPath,
      }),
    ).rejects.toThrow();

    expect(fs.readFileSync(targetDbPath, 'utf-8')).toBe('EXISTING_LIVE_DB');
    expect(fs.readdirSync(workDir).filter((f) => f.startsWith('quarantine-'))).toEqual([]);
    expect(fs.readdirSync(workDir).filter((f) => f.includes('.restore-tmp'))).toEqual([]);
  });

  it('restores a generic SQLite database without Bookmark tables or afterRestore hook (ADR-0003 isolation)', async () => {
    const workDir = makeTempDir('nia-restore-generic-');
    const srcPath = path.join(workDir, 'generic-src.db');
    const targetPath = path.join(workDir, 'generic-target.db');

    const src = new Database(srcPath);
    try {
      src.exec('CREATE TABLE shell_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)');
      src.exec("INSERT INTO shell_state VALUES ('k', 'v', 1)");
    } finally {
      src.close();
    }

    const restored = await restoreDatabaseFromSnapshot({
      snapshotPath: srcPath,
      targetDbPath: targetPath,
    });

    expect(restored.integrityOk).toBe(true);
    expect(restored.postRestore).toBeUndefined();

    const verify = new Database(targetPath, { readonly: true });
    try {
      const row = verify.prepare("SELECT value FROM shell_state WHERE key = 'k'").get() as {
        value: string;
      };
      expect(row.value).toBe('v');
    } finally {
      verify.close();
    }
  });
});
