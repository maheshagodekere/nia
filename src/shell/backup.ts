import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import { applyConnectionPragmas } from '../db/index.js';

const execFileAsync = promisify(execFile);

export type RemoteSyncStatus = 'skipped' | 'ok' | 'failed';

export interface RemoteSyncCommandRunner {
  (command: string, args: readonly string[]): Promise<{ readonly exitCode: number; readonly stderr?: string }>;
}

export interface BackupOptions {
  readonly dbPath: string;
  readonly backupDir: string;
  readonly now?: () => Date;
  readonly dailyRetention?: number;
  readonly weeklyRetention?: number;
  readonly remoteTarget?: string;
  readonly syncRunner?: RemoteSyncCommandRunner;
}

export interface BackupStatusRecord {
  readonly timestamp: string;
  readonly status: 'ok' | 'failed';
  readonly sizeBytes: number | null;
  readonly filename: string | null;
  readonly remoteSyncStatus: RemoteSyncStatus;
  readonly error?: string;
}

export interface BackupResult extends BackupStatusRecord {
  readonly archivePath: string | null;
  readonly prunedFiles: readonly string[];
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatUtcTimestampSlug(date: Date): string {
  const y = date.getUTCFullYear();
  const m = pad2(date.getUTCMonth() + 1);
  const d = pad2(date.getUTCDate());
  const hh = pad2(date.getUTCHours());
  const mm = pad2(date.getUTCMinutes());
  const ss = pad2(date.getUTCSeconds());
  return `${y}-${m}-${d}-${hh}${mm}${ss}`;
}

export function verifySqliteIntegrity(dbFilePath: string): { readonly ok: boolean; readonly details: readonly string[] } {
  const checkDb = new Database(dbFilePath, { readonly: true });
  try {
    const rows = checkDb.pragma('integrity_check') as Array<Record<string, unknown>>;
    const messages = rows.map((row) => String(Object.values(row)[0] ?? ''));
    const ok = messages.length === 1 && messages[0] === 'ok';
    return { ok, details: messages };
  } finally {
    checkDb.close();
  }
}

export function writeFileAtomically(filePath: string, content: string | Buffer, mode: number): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${suffix}`);
  try {
    fs.writeFileSync(tmpPath, content, { mode });
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function upsertShellState(dbPath: string, entries: ReadonlyArray<readonly [string, string]>, nowMs: number): void {
  if (!fs.existsSync(dbPath)) return;
  let sqlite: Database.Database | undefined;
  try {
    sqlite = new Database(dbPath);
    applyConnectionPragmas(sqlite);
    const hasTable = sqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'shell_state'")
      .get();
    if (!hasTable) return;
    const stmt = sqlite.prepare(
      `INSERT INTO shell_state (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    );
    const tx = sqlite.transaction((rows: ReadonlyArray<readonly [string, string]>) => {
      for (const [key, value] of rows) {
        stmt.run(key, value, nowMs);
      }
    });
    tx.immediate(entries);
  } catch {
    // Best-effort shell_state telemetry; never mask primary backup result
  } finally {
    sqlite?.close();
  }
}

function escapeSqliteStringLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

async function gzipFileAtomically(sourcePath: string, destPath: string, mode: number): Promise<number> {
  const dir = path.dirname(destPath);
  const suffix = crypto.randomBytes(6).toString('hex');
  const tmpGzPath = path.join(dir, `.${path.basename(destPath)}.tmp-${process.pid}-${suffix}`);
  try {
    await pipeline(
      fs.createReadStream(sourcePath),
      zlib.createGzip({ level: zlib.constants.Z_DEFAULT_COMPRESSION }),
      fs.createWriteStream(tmpGzPath, { mode }),
    );
    fs.chmodSync(tmpGzPath, mode);
    fs.renameSync(tmpGzPath, destPath);
    return fs.statSync(destPath).size;
  } catch (err) {
    fs.rmSync(tmpGzPath, { force: true });
    throw err;
  }
}

const MANAGED_BACKUP_FILENAME_RE = /^nia-(\d{4})-(\d{2})-(\d{2})(?:-(\d{6}))?\.db\.gz$/;

export const DEFAULT_DAILY_RETENTION = 7;
export const DEFAULT_WEEKLY_RETENTION = 4;

interface ParsedBackupFile {
  readonly filename: string;
  readonly dayKey: string;
  readonly timeKey: string;
  readonly utcDayOfWeek: number;
}

function parseManagedBackupFilename(filename: string): ParsedBackupFile | null {
  const match = MANAGED_BACKUP_FILENAME_RE.exec(filename);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const timeKey = match[4] ?? '000000';
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return {
    filename,
    dayKey: `${match[1]}-${match[2]}-${match[3]}`,
    timeKey,
    utcDayOfWeek: date.getUTCDay(),
  };
}

function pruneLocalBackups(
  backupDir: string,
  dailyRetention: number,
  weeklyRetention: number,
): string[] {
  const entries = fs.readdirSync(backupDir);
  const parsed: ParsedBackupFile[] = [];
  for (const name of entries) {
    const info = parseManagedBackupFilename(name);
    if (info) parsed.push(info);
  }

  // Pick the latest snapshot per UTC calendar day
  const latestByDay = new Map<string, ParsedBackupFile>();
  for (const item of parsed) {
    const current = latestByDay.get(item.dayKey);
    if (!current || item.timeKey > current.timeKey || (item.timeKey === current.timeKey && item.filename > current.filename)) {
      latestByDay.set(item.dayKey, item);
    }
  }

  const orderedDays = [...latestByDay.values()].sort((a, b) => b.dayKey.localeCompare(a.dayKey));
  const keepFilenames = new Set<string>();

  const dailyKeep = orderedDays.slice(0, Math.max(0, dailyRetention));
  for (const item of dailyKeep) {
    keepFilenames.add(item.filename);
  }

  const olderDays = orderedDays.slice(dailyKeep.length);
  const weeklyKeep = olderDays
    .filter((item) => item.utcDayOfWeek === 0)
    .slice(0, Math.max(0, weeklyRetention));
  for (const item of weeklyKeep) {
    keepFilenames.add(item.filename);
  }

  const pruned: string[] = [];
  for (const item of parsed) {
    if (!keepFilenames.has(item.filename)) {
      fs.rmSync(path.join(backupDir, item.filename), { force: true });
      pruned.push(item.filename);
    }
  }

  return pruned.sort();
}

const defaultSyncRunner: RemoteSyncCommandRunner = async (command, args) => {
  try {
    await execFileAsync(command, [...args], { timeout: 120_000 });
    return { exitCode: 0 };
  } catch (err) {
    const e = err as { code?: number | string; stderr?: string; message?: string };
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stderr: (e.stderr || e.message || 'remote sync failed').trim(),
    };
  }
};

function resolveRemoteSyncInvocation(
  archivePath: string,
  remoteTarget: string,
): { readonly command: 'rclone' | 'rsync'; readonly args: readonly string[] } {
  const trimmed = remoteTarget.trim();
  if (trimmed.startsWith('rsync:')) {
    const dest = trimmed.slice('rsync:'.length);
    return { command: 'rsync', args: ['-az', archivePath, dest] };
  }
  if (trimmed.startsWith('rclone:')) {
    const dest = trimmed.slice('rclone:'.length);
    return { command: 'rclone', args: ['copy', archivePath, dest] };
  }
  // SSH user@host:/path or absolute local/mounted filesystem paths use rsync; rclone remotes (remote:bucket/path) use rclone
  if (trimmed.includes('@') || trimmed.startsWith('/') || trimmed.startsWith('./')) {
    return { command: 'rsync', args: ['-az', archivePath, trimmed] };
  }
  return { command: 'rclone', args: ['copy', archivePath, trimmed] };
}

export async function runOnlineBackup(options: BackupOptions): Promise<BackupResult> {
  const nowDate = (options.now ?? (() => new Date()))();
  const nowMs = nowDate.getTime();
  const timestamp = nowDate.toISOString();
  const resolvedDbPath = path.resolve(options.dbPath);
  const resolvedBackupDir = path.resolve(options.backupDir);
  const dailyRetention = options.dailyRetention ?? DEFAULT_DAILY_RETENTION;
  const weeklyRetention = options.weeklyRetention ?? DEFAULT_WEEKLY_RETENTION;
  const remoteTarget = options.remoteTarget?.trim() || undefined;
  const syncRunner = options.syncRunner ?? defaultSyncRunner;

  fs.mkdirSync(resolvedBackupDir, { recursive: true });

  const suffix = crypto.randomBytes(6).toString('hex');
  const tempVacuumPath = path.join(resolvedBackupDir, `.nia-vacuum-${process.pid}-${suffix}.db`);
  const filename = `nia-${formatUtcTimestampSlug(nowDate)}.db.gz`;
  const archivePath = path.join(resolvedBackupDir, filename);

  let producedSizeBytes: number | null = null;
  let producedFilename: string | null = null;
  let producedArchivePath: string | null = null;
  let prunedFiles: string[] = [];
  let remoteSyncStatus: RemoteSyncStatus = 'skipped';

  try {
    if (!fs.existsSync(resolvedDbPath)) {
      throw new Error(`Source SQLite database does not exist: ${resolvedDbPath}`);
    }

    const sourceDb = new Database(resolvedDbPath, { readonly: true });
    try {
      sourceDb.pragma('busy_timeout = 5000');
      sourceDb.exec(`VACUUM INTO '${escapeSqliteStringLiteral(tempVacuumPath)}'`);
    } finally {
      sourceDb.close();
    }

    const integrity = verifySqliteIntegrity(tempVacuumPath);
    if (!integrity.ok) {
      throw new Error(`SQLite integrity_check failed: ${integrity.details.join('; ')}`);
    }

    producedSizeBytes = await gzipFileAtomically(tempVacuumPath, archivePath, 0o600);
    producedFilename = filename;
    producedArchivePath = archivePath;
    prunedFiles = pruneLocalBackups(resolvedBackupDir, dailyRetention, weeklyRetention);

    if (remoteTarget) {
      const invocation = resolveRemoteSyncInvocation(archivePath, remoteTarget);
      const syncResult = await syncRunner(invocation.command, invocation.args);
      if (syncResult.exitCode !== 0) {
        remoteSyncStatus = 'failed';
        throw new Error(
          `Remote sync (${invocation.command}) exited with code ${syncResult.exitCode}${syncResult.stderr ? `: ${syncResult.stderr}` : ''}`,
        );
      }
      remoteSyncStatus = 'ok';
    }

    const statusRecord: BackupStatusRecord = {
      timestamp,
      status: 'ok',
      sizeBytes: producedSizeBytes,
      filename: producedFilename,
      remoteSyncStatus,
    };

    writeFileAtomically(
      path.join(resolvedBackupDir, 'last-backup.json'),
      `${JSON.stringify(statusRecord, null, 2)}\n`,
      0o640,
    );

    upsertShellState(
      resolvedDbPath,
      [
        ['backup.last_success_at', String(nowMs)],
        ['backup.last_size_bytes', String(producedSizeBytes)],
      ],
      nowMs,
    );

    return {
      ...statusRecord,
      archivePath: producedArchivePath,
      prunedFiles,
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const failedRecord: BackupStatusRecord = {
      timestamp,
      status: 'failed',
      sizeBytes: producedSizeBytes,
      filename: producedFilename,
      remoteSyncStatus,
      error: errorMessage,
    };

    writeFileAtomically(
      path.join(resolvedBackupDir, 'last-backup.json'),
      `${JSON.stringify(failedRecord, null, 2)}\n`,
      0o640,
    );

    upsertShellState(
      resolvedDbPath,
      [
        ['backup.last_failure_at', String(nowMs)],
        ['backup.last_error', errorMessage],
      ],
      nowMs,
    );

    return {
      ...failedRecord,
      archivePath: producedArchivePath,
      prunedFiles,
    };
  } finally {
    fs.rmSync(tempVacuumPath, { force: true });
  }
}
