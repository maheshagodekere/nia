import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { bookmarks, bookmarkTags, shellState, tags } from '../../src/db/schema.js';
import { runOnlineBackup } from '../../src/shell/backup.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

const tempDirs: string[] = [];
const openDbs: TestDatabase[] = [];

function makeTempDir(prefix = 'nia-backup-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.cleanup();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Online SQLite backup (runOnlineBackup)', () => {
  it('runs VACUUM INTO against a live WAL DB with active writes, verifies integrity, writes 0600 .db.gz, last-backup.json, and shell_state', async () => {
    const testDb = createTestDatabase('nia-backup-src-');
    openDbs.push(testDb);
    const backupDir = makeTempDir('nia-backup-out-');

    const nowMs = Date.UTC(2026, 5, 10, 3, 30, 0);

    // Seed Bookmark + Tag while DB stays open in WAL mode with an uncommitted WAL frame
    const insertedBookmark = testDb.db
      .insert(bookmarks)
      .values({
        canonicalUrl: 'https://example.com/post-1',
        rawUrl: 'https://example.com/post-1',
        resolvedUrl: 'https://example.com/post-1',
        domain: 'example.com',
        platform: 'web',
        title: 'Backup Integrity Article',
        summary: 'Verifies live WAL VACUUM INTO backup.',
        userNote: 'Must survive backup',
        author: 'Nia',
        publishedAt: null,
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'defuddle',
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      .returning()
      .get();

    const insertedTag = testDb.db
      .insert(tags)
      .values({ name: 'sqlite', createdAt: nowMs })
      .returning()
      .get();

    testDb.db
      .insert(bookmarkTags)
      .values({ bookmarkId: insertedBookmark.id, tagId: insertedTag.id, createdAt: nowMs })
      .run();

    // Perform an active concurrent write on another connection to ensure WAL file is active
    const writerConn = new Database(testDb.dbPath);
    writerConn.pragma('journal_mode = WAL');
    writerConn.pragma('busy_timeout = 5000');
    writerConn
      .prepare(
        `INSERT INTO shell_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run('test.active_write', 'in-wal', nowMs);

    try {
      const result = await runOnlineBackup({
        dbPath: testDb.dbPath,
        backupDir,
        now: () => new Date(nowMs),
      });

      expect(result.status).toBe('ok');
      expect(result.filename).toMatch(/^nia-2026-06-10-\d{6}\.db\.gz$/);
      expect(result.sizeBytes).toBeGreaterThan(0);
      expect(result.remoteSyncStatus).toBe('skipped');

      const archivePath = path.join(backupDir, result.filename!);
      expect(fs.existsSync(archivePath)).toBe(true);
      const stat = fs.statSync(archivePath);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(stat.size).toBe(result.sizeBytes);

      // Decompress archive and inspect restored SQLite DB
      const decompressedPath = path.join(backupDir, 'verify-unpack.db');
      fs.writeFileSync(decompressedPath, zlib.gunzipSync(fs.readFileSync(archivePath)));
      const verifySqlite = new Database(decompressedPath, { readonly: true });
      try {
        const integrity = verifySqlite.pragma('integrity_check', { simple: true });
        expect(integrity).toBe('ok');

        const bmCount = verifySqlite.prepare('SELECT COUNT(*) AS c FROM bookmarks').get() as {
          c: number;
        };
        const tagCount = verifySqlite.prepare('SELECT COUNT(*) AS c FROM tags').get() as {
          c: number;
        };
        const walRow = verifySqlite
          .prepare('SELECT value FROM shell_state WHERE key = ?')
          .get('test.active_write') as { value: string } | undefined;

        expect(bmCount.c).toBe(1);
        expect(tagCount.c).toBe(1);
        expect(walRow?.value).toBe('in-wal');
      } finally {
        verifySqlite.close();
      }

      // Check atomic last-backup.json
      const metaPath = path.join(backupDir, 'last-backup.json');
      expect(fs.existsSync(metaPath)).toBe(true);
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as Record<string, unknown>;
      expect(meta).toEqual({
        timestamp: new Date(nowMs).toISOString(),
        status: 'ok',
        sizeBytes: result.sizeBytes,
        filename: result.filename,
        remoteSyncStatus: 'skipped',
      });

      // Check shell_state telemetry recorded on source DB
      const stateRows = testDb.db.select().from(shellState).all();
      const stateMap = new Map(stateRows.map((r) => [r.key, r.value]));
      expect(stateMap.get('backup.last_success_at')).toBe(String(nowMs));
      expect(stateMap.get('backup.last_size_bytes')).toBe(String(result.sizeBytes));
    } finally {
      writerConn.close();
    }
  });

  it('prunes local snapshots to retain exactly 7 daily + 4 weekly (Sunday) snapshots without touching non-managed files', async () => {
    const testDb = createTestDatabase('nia-backup-retention-');
    openDbs.push(testDb);
    const backupDir = makeTempDir('nia-backup-retention-out-');

    // Seed 44 prior daily snapshots from 2026-04-27 through 2026-06-09 (UTC)
    const startUtc = Date.UTC(2026, 3, 27, 3, 30, 0);
    for (let i = 0; i < 44; i++) {
      const d = new Date(startUtc + i * 86_400_000);
      const yyyy = d.getUTCFullYear();
      const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(d.getUTCDate()).padStart(2, '0');
      fs.writeFileSync(path.join(backupDir, `nia-${yyyy}-${mm}-${dd}-033000.db.gz`), 'synthetic');
    }

    // Add an extra intraday older snapshot on 2026-06-09 and a pre-migration snapshot
    fs.writeFileSync(path.join(backupDir, 'nia-2026-06-09-010000.db.gz'), 'older-same-day');
    fs.writeFileSync(path.join(backupDir, 'pre-migration-2026-05-01-000000.db'), 'keep-me');

    // Run today's backup on Wednesday 2026-06-10
    const nowMs = Date.UTC(2026, 5, 10, 3, 30, 0);
    const result = await runOnlineBackup({
      dbPath: testDb.dbPath,
      backupDir,
      now: () => new Date(nowMs),
    });

    expect(result.status).toBe('ok');

    const remainingManaged = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith('nia-') && f.endsWith('.db.gz'))
      .sort();

    expect(remainingManaged).toEqual([
      // 4 weekly (Sunday) snapshots
      'nia-2026-05-10-033000.db.gz',
      'nia-2026-05-17-033000.db.gz',
      'nia-2026-05-24-033000.db.gz',
      'nia-2026-05-31-033000.db.gz',
      // 7 daily snapshots
      'nia-2026-06-04-033000.db.gz',
      'nia-2026-06-05-033000.db.gz',
      'nia-2026-06-06-033000.db.gz',
      'nia-2026-06-07-033000.db.gz',
      'nia-2026-06-08-033000.db.gz',
      'nia-2026-06-09-033000.db.gz',
      'nia-2026-06-10-033000.db.gz',
    ]);
    expect(result.prunedFiles.length).toBe(35);
    expect(fs.existsSync(path.join(backupDir, 'pre-migration-2026-05-01-000000.db'))).toBe(true);
  });

  it('syncs verified archive via rclone when BACKUP_REMOTE_TARGET is set and records remoteSyncStatus', async () => {
    const testDb = createTestDatabase('nia-backup-remote-');
    openDbs.push(testDb);
    const backupDir = makeTempDir('nia-backup-remote-out-');
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const nowMs = Date.UTC(2026, 5, 11, 3, 30, 0);

    const result = await runOnlineBackup({
      dbPath: testDb.dbPath,
      backupDir,
      remoteTarget: 'b2:nia-backups/prod',
      now: () => new Date(nowMs),
      syncRunner: async (command, args) => {
        calls.push({ command, args });
        return { exitCode: 0 };
      },
    });

    expect(result.status).toBe('ok');
    expect(result.remoteSyncStatus).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe('rclone');
    expect(calls[0]!.args).toEqual(['copy', result.archivePath!, 'b2:nia-backups/prod']);

    const meta = JSON.parse(
      fs.readFileSync(path.join(backupDir, 'last-backup.json'), 'utf-8'),
    ) as Record<string, unknown>;
    expect(meta.remoteSyncStatus).toBe('ok');
    expect(meta.status).toBe('ok');
  });

  it('records backup.last_failure_at and backup.last_error in shell_state and last-backup.json on remote sync failure', async () => {
    const testDb = createTestDatabase('nia-backup-fail-');
    openDbs.push(testDb);
    const backupDir = makeTempDir('nia-backup-fail-out-');
    const nowMs = Date.UTC(2026, 5, 12, 3, 30, 0);

    const result = await runOnlineBackup({
      dbPath: testDb.dbPath,
      backupDir,
      remoteTarget: 'user@nas.local:/backups/nia',
      now: () => new Date(nowMs),
      syncRunner: async (command, args) => {
        expect(command).toBe('rsync');
        expect(args[args.length - 1]).toBe('user@nas.local:/backups/nia');
        return { exitCode: 23, stderr: 'connection refused' };
      },
    });

    expect(result.status).toBe('failed');
    expect(result.remoteSyncStatus).toBe('failed');
    expect(result.error).toContain('connection refused');

    const meta = JSON.parse(
      fs.readFileSync(path.join(backupDir, 'last-backup.json'), 'utf-8'),
    ) as Record<string, unknown>;
    expect(meta.status).toBe('failed');
    expect(meta.remoteSyncStatus).toBe('failed');

    const stateRows = testDb.db.select().from(shellState).all();
    const stateMap = new Map(stateRows.map((r) => [r.key, r.value]));
    expect(stateMap.get('backup.last_failure_at')).toBe(String(nowMs));
    expect(stateMap.get('backup.last_error')).toContain('connection refused');
  });

  it('writes failed last-backup.json and leaves no temp files when source DB is missing', async () => {
    const backupDir = makeTempDir('nia-backup-missing-out-');
    const nowMs = Date.UTC(2026, 5, 13, 3, 30, 0);

    const result = await runOnlineBackup({
      dbPath: path.join(backupDir, 'does-not-exist.db'),
      backupDir,
      now: () => new Date(nowMs),
    });

    expect(result.status).toBe('failed');
    expect(result.filename).toBeNull();
    expect(result.sizeBytes).toBeNull();
    expect(result.error).toContain('does not exist');

    const meta = JSON.parse(
      fs.readFileSync(path.join(backupDir, 'last-backup.json'), 'utf-8'),
    ) as Record<string, unknown>;
    expect(meta.status).toBe('failed');
    expect(fs.readdirSync(backupDir).filter((f) => f.includes('.tmp'))).toEqual([]);
  });
});
