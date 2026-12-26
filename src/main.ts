import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createBookmarkCapability } from './capabilities/bookmark/index.js';
import { openDatabase, runMigrations } from './db/index.js';
import { loadConfigOrExit } from './shell/config.js';
import { createShellApp } from './shell/http.js';

const DEFAULT_STATIC_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../dist/web',
);

async function main(): Promise<void> {
  const config = loadConfigOrExit(process.env);
  const dbHandle = openDatabase(config.databasePath);
  runMigrations(dbHandle.db);

  const capabilities = [createBookmarkCapability()];
  const staticDir = fs.existsSync(DEFAULT_STATIC_DIR) ? DEFAULT_STATIC_DIR : undefined;

  const app = createShellApp({
    sqlite: dbHandle.sqlite,
    capabilities,
    staticDir,
  });

  for (const capability of capabilities) {
    if (capability.start) {
      await capability.start();
    }
  }

  const server = serve({
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    server.close();
    for (const capability of [...capabilities].reverse()) {
      if (capability.stop) {
        await capability.stop();
      }
    }
    try {
      dbHandle.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      dbHandle.close();
    }
  };

  process.on('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.on('SIGINT', () => {
    void shutdown().finally(() => process.exit(0));
  });
}

void main();
