import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { rebuildBookmarksFts } from '../db/fts.js';
import { openDatabase } from '../db/index.js';
import { verifySqliteIntegrity } from './backup.js';

export interface RestoreOptions {
  readonly snapshotPath: string;
  readonly targetDbPath: string;
  readonly now?: () => Date;
}

export interface RestoreResult {
  readonly restoredPath: string;
  readonly quarantineDir: string | null;
  readonly quarantinedFiles: readonly string[];
  readonly integrityOk: boolean;
  readonly bookmarkCount: number;
  readonly tagCount: number;
  readonly ftsRebuilt: boolean;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatUtcSlug(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}-${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}`;
}

async function stageSnapshotToTempFile(snapshotPath: string, tempDbPath: string): Promise<void> {
  if (snapshotPath.endsWith('.gz')) {
    await pipeline(
      fs.createReadStream(snapshotPath),
      zlib.createGunzip(),
      fs.createWriteStream(tempDbPath, { mode: 0o600 }),
    );
  } else {
    fs.copyFileSync(snapshotPath, tempDbPath);
    fs.chmodSync(tempDbPath, 0o600);
  }
}

export async function restoreDatabaseFromSnapshot(options: RestoreOptions): Promise<RestoreResult> {
  const resolvedSnapshot = path.resolve(options.snapshotPath);
  const resolvedTarget = path.resolve(options.targetDbPath);
  const targetDir = path.dirname(resolvedTarget);
  const nowDate = (options.now ?? (() => new Date()))();

  if (!fs.existsSync(resolvedSnapshot)) {
    throw new Error(`Backup snapshot does not exist: ${resolvedSnapshot}`);
  }

  fs.mkdirSync(targetDir, { recursive: true });

  const suffix = crypto.randomBytes(6).toString('hex');
  const tempDbPath = path.join(targetDir, `.nia.restore-tmp-${process.pid}-${suffix}.db`);

  try {
    await stageSnapshotToTempFile(resolvedSnapshot, tempDbPath);

    const integrity = verifySqliteIntegrity(tempDbPath);
    if (!integrity.ok) {
      throw new Error(`Snapshot integrity_check failed: ${integrity.details.join('; ')}`);
    }

    let ftsRebuilt = false;
    let bookmarkCount = 0;
    let tagCount = 0;

    const stagedHandle = openDatabase(tempDbPath);
    try {
      const hasBookmarks = Boolean(
        stagedHandle.sqlite
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bookmarks'")
          .get(),
      );
      const hasTags = Boolean(
        stagedHandle.sqlite
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tags'")
          .get(),
      );
      const hasFts = Boolean(
        stagedHandle.sqlite
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bookmarks_fts'")
          .get(),
      );

      if (hasBookmarks && hasFts) {
        rebuildBookmarksFts(stagedHandle.db);
        ftsRebuilt = true;
      }

      if (hasBookmarks) {
        const row = stagedHandle.sqlite
          .prepare('SELECT COUNT(*) AS count FROM bookmarks')
          .get() as { count: number };
        bookmarkCount = Number(row.count);
      }

      if (hasTags) {
        const row = stagedHandle.sqlite
          .prepare('SELECT COUNT(*) AS count FROM tags')
          .get() as { count: number };
        tagCount = Number(row.count);
      }

      stagedHandle.sqlite.pragma('wal_checkpoint(TRUNCATE)');
      stagedHandle.sqlite.pragma('journal_mode = DELETE');
    } finally {
      stagedHandle.close();
    }

    // Remove any temp sidecar files if present
    fs.rmSync(`${tempDbPath}-wal`, { force: true });
    fs.rmSync(`${tempDbPath}-shm`, { force: true });

    // Re-verify integrity after FTS rebuild before touching live DB
    const postRebuildIntegrity = verifySqliteIntegrity(tempDbPath);
    if (!postRebuildIntegrity.ok) {
      throw new Error(
        `Restored DB failed post-rebuild integrity_check: ${postRebuildIntegrity.details.join('; ')}`,
      );
    }

    // Quarantine existing live DB and stale -wal/-shm sidecars
    const existingCandidates = [resolvedTarget, `${resolvedTarget}-wal`, `${resolvedTarget}-shm`].filter(
      (candidate) => fs.existsSync(candidate),
    );

    let quarantineDir: string | null = null;
    const quarantinedFiles: string[] = [];

    if (existingCandidates.length > 0) {
      quarantineDir = path.join(targetDir, `quarantine-${formatUtcSlug(nowDate)}-${suffix}`);
      fs.mkdirSync(quarantineDir, { recursive: true });
      for (const candidate of existingCandidates) {
        const base = path.basename(candidate);
        fs.renameSync(candidate, path.join(quarantineDir, base));
        quarantinedFiles.push(base);
      }
    }

    fs.chmodSync(tempDbPath, 0o600);
    fs.renameSync(tempDbPath, resolvedTarget);

    return {
      restoredPath: resolvedTarget,
      quarantineDir,
      quarantinedFiles,
      integrityOk: true,
      bookmarkCount,
      tagCount,
      ftsRebuilt,
    };
  } finally {
    fs.rmSync(tempDbPath, { force: true });
    fs.rmSync(`${tempDbPath}-wal`, { force: true });
    fs.rmSync(`${tempDbPath}-shm`, { force: true });
  }
}
