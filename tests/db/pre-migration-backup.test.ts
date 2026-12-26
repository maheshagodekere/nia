import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, runMigrations, type DatabaseHandle } from '../../src/db/index.js';
import { runMigrationsWithPreBackup } from '../../src/db/pre-migration-backup.js';

const tempDirs: string[] = [];
const handles: DatabaseHandle[] = [];

function makeTempDir(prefix = 'nia-premig-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (handles.length > 0) {
    handles.pop()?.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Boot pre-migration VACUUM INTO snapshot', () => {
  it('takes a verified VACUUM INTO snapshot BEFORE executing pending Drizzle migrations, and skips when up to date', () => {
    const workDir = makeTempDir();
    const dbPath = path.join(workDir, 'nia.db');
    const backupDir = path.join(workDir, 'backups');
    const migrationsDir = path.join(workDir, 'drizzle');
    fs.mkdirSync(path.join(migrationsDir, 'meta'), { recursive: true });

    // Migration 0000: baseline table
    fs.writeFileSync(
      path.join(migrationsDir, '0000_baseline.sql'),
      'CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);\n',
    );
    fs.writeFileSync(
      path.join(migrationsDir, 'meta', '_journal.json'),
      JSON.stringify({
        version: '7',
        dialect: 'sqlite',
        entries: [
          { idx: 0, version: '6', when: 1700000000000, tag: '0000_baseline', breakpoints: true },
        ],
      }),
    );

    const handle = openDatabase(dbPath);
    handles.push(handle);

    // Apply initial baseline migration and insert a row
    runMigrations(handle.db, migrationsDir);
    handle.sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('before-upgrade');

    // Run pre-migration check when ALREADY up to date -> no snapshot taken
    const upToDateResult = runMigrationsWithPreBackup(handle, {
      migrationsFolder: migrationsDir,
      backupDir,
      now: () => new Date(Date.UTC(2026, 5, 10, 12, 0, 0)),
    });
    expect(upToDateResult.pendingCount).toBe(0);
    expect(upToDateResult.snapshotPath).toBeNull();
    expect(fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : []).toEqual([]);

    // Now add a pending migration 0001
    fs.writeFileSync(
      path.join(migrationsDir, '0001_add_notes.sql'),
      'CREATE TABLE upgrade_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL);\n',
    );
    fs.writeFileSync(
      path.join(migrationsDir, 'meta', '_journal.json'),
      JSON.stringify({
        version: '7',
        dialect: 'sqlite',
        entries: [
          { idx: 0, version: '6', when: 1700000000000, tag: '0000_baseline', breakpoints: true },
          { idx: 1, version: '6', when: 1700000100000, tag: '0001_add_notes', breakpoints: true },
        ],
      }),
    );

    // Run boot migrations with pre-backup
    const migratedResult = runMigrationsWithPreBackup(handle, {
      migrationsFolder: migrationsDir,
      backupDir,
      now: () => new Date(Date.UTC(2026, 5, 10, 12, 5, 0)),
    });

    expect(migratedResult.pendingCount).toBe(1);
    expect(migratedResult.snapshotPath).not.toBeNull();
    expect(fs.existsSync(migratedResult.snapshotPath!)).toBe(true);
    expect(fs.statSync(migratedResult.snapshotPath!).mode & 0o777).toBe(0o600);

    // Live DB now has the new table from 0001
    const liveHasNewTable = handle.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'upgrade_notes'")
      .get();
    expect(liveHasNewTable).toBeDefined();

    // Snapshot was captured BEFORE 0001 ran: passes integrity_check, has pre-upgrade row, does NOT have upgrade_notes
    const snapDb = new Database(migratedResult.snapshotPath!, { readonly: true });
    try {
      expect(snapDb.pragma('integrity_check', { simple: true })).toBe('ok');
      const snapRow = snapDb.prepare('SELECT name FROM items').get() as { name: string };
      expect(snapRow.name).toBe('before-upgrade');
      const snapHasNewTable = snapDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'upgrade_notes'")
        .get();
      expect(snapHasNewTable).toBeUndefined();
    } finally {
      snapDb.close();
    }

    // Subsequent boot with no new migrations creates NO additional snapshot
    const filesBefore = fs.readdirSync(backupDir).sort();
    const secondBoot = runMigrationsWithPreBackup(handle, {
      migrationsFolder: migrationsDir,
      backupDir,
      now: () => new Date(Date.UTC(2026, 5, 10, 12, 10, 0)),
    });
    expect(secondBoot.pendingCount).toBe(0);
    expect(secondBoot.snapshotPath).toBeNull();
    expect(fs.readdirSync(backupDir).sort()).toEqual(filesBefore);
  });
});
