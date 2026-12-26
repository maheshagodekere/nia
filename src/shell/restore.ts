import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import type Database from 'better-sqlite3';
import { openDatabase, type NiaDatabase } from '../db/index.js';
import { verifySqliteIntegrity } from './backup.js';

export interface RestorePostHookContext {
  readonly db: NiaDatabase;
  readonly sqlite: Database.Database;
}

export interface RestoreOptions<TPostRestore = undefined> {
  readonly snapshotPath: string;
  readonly targetDbPath: string;
  readonly now?: () => Date;
  /**
   * Optional Capability-supplied post-restore verification/rebuild hook (ADR-0003).
   * Runs on the staged snapshot before WAL truncation, post-hook integrity check, and atomic swap.
   */
  readonly afterRestore?: (
    context: RestorePostHookContext,
  ) => TPostRestore | Promise<TPostRestore>;
}

export interface RestoreResult<TPostRestore = undefined> {
  readonly restoredPath: string;
  readonly quarantineDir: string | null;
  readonly quarantinedFiles: readonly string[];
  readonly integrityOk: boolean;
  readonly postRestore: TPostRestore;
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

export async function restoreDatabaseFromSnapshot<TPostRestore = undefined>(
  options: RestoreOptions<TPostRestore>,
): Promise<RestoreResult<TPostRestore>> {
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

    let postRestore = undefined as TPostRestore;

    const stagedHandle = openDatabase(tempDbPath);
    try {
      if (options.afterRestore) {
        postRestore = await options.afterRestore({
          db: stagedHandle.db,
          sqlite: stagedHandle.sqlite,
        });
      }

      stagedHandle.sqlite.pragma('wal_checkpoint(TRUNCATE)');
      stagedHandle.sqlite.pragma('journal_mode = DELETE');
    } finally {
      stagedHandle.close();
    }

    // Remove any temp sidecar files if present
    fs.rmSync(`${tempDbPath}-wal`, { force: true });
    fs.rmSync(`${tempDbPath}-shm`, { force: true });

    // Re-verify integrity after post-restore hooks before touching live DB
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
      postRestore,
    };
  } finally {
    fs.rmSync(tempDbPath, { force: true });
    fs.rmSync(`${tempDbPath}-wal`, { force: true });
    fs.rmSync(`${tempDbPath}-shm`, { force: true });
  }
}
