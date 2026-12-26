import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { verifySqliteIntegrity } from '../shell/backup.js';
import { runMigrations, type DatabaseHandle } from './index.js';

const DEFAULT_MIGRATIONS_FOLDER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../drizzle',
);

interface DrizzleJournalEntry {
  readonly idx: number;
  readonly when: number;
  readonly tag: string;
}

interface DrizzleJournalFile {
  readonly entries: readonly DrizzleJournalEntry[];
}

export interface PreMigrationBackupOptions {
  readonly migrationsFolder?: string;
  readonly backupDir?: string;
  readonly now?: () => Date;
}

export interface PreMigrationResult {
  readonly pendingCount: number;
  readonly snapshotPath: string | null;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatUtcSlug(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}-${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}`;
}

export function countPendingDrizzleMigrations(
  sqlite: Database.Database,
  migrationsFolder: string = DEFAULT_MIGRATIONS_FOLDER,
): number {
  const journalPath = path.join(migrationsFolder, 'meta', '_journal.json');
  if (!fs.existsSync(journalPath)) {
    throw new Error(`Drizzle migration journal not found: ${journalPath}`);
  }

  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf-8')) as DrizzleJournalFile;
  const entries = journal.entries ?? [];
  if (entries.length === 0) return 0;

  const hasMigrationsTable = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get();

  if (!hasMigrationsTable) {
    return entries.length;
  }

  const lastRow = sqlite
    .prepare('SELECT created_at FROM "__drizzle_migrations" ORDER BY created_at DESC LIMIT 1')
    .get() as { created_at: number | string } | undefined;

  if (!lastRow) {
    return entries.length;
  }

  const lastApplied = Number(lastRow.created_at);
  return entries.filter((entry) => lastApplied < entry.when).length;
}

function takeVerifiedPreMigrationSnapshot(
  sqlite: Database.Database,
  backupDir: string,
  nowDate: Date,
): string {
  fs.mkdirSync(backupDir, { recursive: true });
  const suffix = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(backupDir, `.pre-migration-${process.pid}-${suffix}.db`);
  const finalPath = path.join(backupDir, `pre-migration-${formatUtcSlug(nowDate)}.db`);

  try {
    const escaped = tmpPath.replace(/'/g, "''");
    sqlite.exec(`VACUUM INTO '${escaped}'`);
    const integrity = verifySqliteIntegrity(tmpPath);
    if (!integrity.ok) {
      throw new Error(`Pre-migration snapshot failed integrity_check: ${integrity.details.join('; ')}`);
    }
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, finalPath);
    return finalPath;
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function runMigrationsWithPreBackup(
  handle: DatabaseHandle,
  options: PreMigrationBackupOptions = {},
): PreMigrationResult {
  const migrationsFolder = options.migrationsFolder ?? DEFAULT_MIGRATIONS_FOLDER;
  const pendingCount = countPendingDrizzleMigrations(handle.sqlite, migrationsFolder);

  if (pendingCount === 0) {
    return { pendingCount: 0, snapshotPath: null };
  }

  let snapshotPath: string | null = null;
  if (handle.dbPath !== ':memory:') {
    const resolvedBackupDir =
      options.backupDir ?? path.join(path.dirname(path.resolve(handle.dbPath)), 'backups');
    const nowDate = (options.now ?? (() => new Date()))();
    snapshotPath = takeVerifiedPreMigrationSnapshot(handle.sqlite, resolvedBackupDir, nowDate);
  }

  runMigrations(handle.db, migrationsFolder);
  return { pendingCount, snapshotPath };
}
