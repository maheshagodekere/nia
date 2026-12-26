import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema.js';

export type NiaDatabase = BetterSQLite3Database<typeof schema>;

export interface DatabaseHandle {
  readonly db: NiaDatabase;
  readonly sqlite: Database.Database;
  readonly dbPath: string;
  close(): void;
}

const DEFAULT_MIGRATIONS_FOLDER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../drizzle',
);

export function applyConnectionPragmas(sqlite: Database.Database): void {
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('temp_store = MEMORY');
}

export function openDatabase(dbPath: string): DatabaseHandle {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
  }

  const sqlite = new Database(dbPath);
  applyConnectionPragmas(sqlite);

  const db = drizzle(sqlite, { schema });
  let closed = false;

  return {
    db,
    sqlite,
    dbPath,
    close() {
      if (closed) return;
      closed = true;
      sqlite.close();
    },
  };
}

export function runMigrations(
  db: NiaDatabase,
  migrationsFolder: string = DEFAULT_MIGRATIONS_FOLDER,
): void {
  migrate(db, { migrationsFolder });
}

export function verifySqliteIntegrity(dbFilePath: string): {
  readonly ok: boolean;
  readonly details: readonly string[];
} {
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
