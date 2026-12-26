import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, runMigrations, type DatabaseHandle } from '../../src/db/index.js';

export interface TestDatabase extends DatabaseHandle {
  cleanup(): void;
}

export function createTestDatabase(prefix = 'nia-test-'): TestDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'nia.db');
  const handle = openDatabase(dbPath);
  runMigrations(handle.db);

  let cleaned = false;
  return {
    ...handle,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
