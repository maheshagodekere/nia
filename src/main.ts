import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { openDatabase } from './db/index.js';
import { runMigrationsWithPreBackup } from './db/pre-migration-backup.js';
import { loadConfigOrExit } from './shell/config.js';
import type { LlmClient } from './shell/llm.js';
import { createAssistantShell } from './shell/runtime.js';
import { HttpTelegramApiClient } from './shell/telegram.js';

const DEFAULT_STATIC_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../dist/web',
);

function createUnconfiguredProductionLlmClient(): LlmClient {
  return {
    async generateStructured() {
      throw new Error(
        'Production GeminiLlmClient is not yet wired (implemented in Ticket #21).',
      );
    },
  };
}

async function main(): Promise<void> {
  const config = loadConfigOrExit(process.env);
  const dbHandle = openDatabase(config.databasePath);
  runMigrationsWithPreBackup(dbHandle, { backupDir: config.backupDir });

  const staticDir = fs.existsSync(DEFAULT_STATIC_DIR) ? DEFAULT_STATIC_DIR : undefined;
  const telegram = new HttpTelegramApiClient(config.telegramBotToken);
  const llm = createUnconfiguredProductionLlmClient();

  const shell = createAssistantShell({
    db: dbHandle.db,
    sqlite: dbHandle.sqlite,
    allowedTelegramUserId: config.allowedTelegramUserId,
    dashboardBaseUrl: config.dashboardBaseUrl,
    telegram,
    llm,
    staticDir,
  });

  await shell.start();

  const server = serve({
    fetch: shell.app.fetch,
    hostname: config.host,
    port: config.port,
  });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    server.close();
    await shell.stop();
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
