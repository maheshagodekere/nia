import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createBookmarkCapability } from './capabilities/bookmark/index.js';
import { openDatabase } from './db/index.js';
import { runMigrationsWithPreBackup } from './db/pre-migration-backup.js';
import { createAssistantShell } from './shell/assistant-shell.js';
import { assertLoopbackHost } from './shell/auth.js';
import { loadConfigOrExit } from './shell/config.js';
import { createLlmClientFromConfig } from './shell/gemini-llm.js';
import { createShellLogger } from './shell/logger.js';
import { HttpTelegramApiClient } from './shell/telegram.js';

const DEFAULT_STATIC_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../dist/web',
);

async function main(): Promise<void> {
  const config = loadConfigOrExit(process.env);
  assertLoopbackHost(config.host);

  const logger = createShellLogger({
    level: config.logLevel,
    secrets: [config.telegramBotToken, config.geminiApiKey],
    bindings: { service: 'nia' },
  });

  const dbHandle = openDatabase(config.databasePath);
  runMigrationsWithPreBackup(dbHandle, { backupDir: config.backupDir });

  const staticDir = fs.existsSync(DEFAULT_STATIC_DIR) ? DEFAULT_STATIC_DIR : undefined;
  const telegram = new HttpTelegramApiClient(config.telegramBotToken);
  const llm = createLlmClientFromConfig(config);

  const shell = createAssistantShell({
    db: dbHandle.db,
    sqlite: dbHandle.sqlite,
    allowedTelegramUserId: config.allowedTelegramUserId,
    dashboardBaseUrl: config.dashboardBaseUrl,
    telegram,
    llm,
    capabilities: (ctx) => [
      createBookmarkCapability({
        db: ctx.db,
        sqlite: ctx.sqlite,
        llm: ctx.llm,
        eventBus: ctx.eventBus,
        telegram: ctx.telegram,
        statusReplies: ctx.statusReplies,
        clock: ctx.clock,
        dashboardBaseUrl: ctx.dashboardBaseUrl,
        onOpsAlert: ctx.recordOpsAlert,
      }),
    ],
    staticDir,
    logger,
    auth: {
      authMode: config.authMode,
      allowedTailscaleUser: config.allowedTailscaleUser,
      dashboardBaseUrl: config.dashboardBaseUrl,
      host: config.host,
      logger,
    },
    ops: {
      databasePath: config.databasePath,
      backupDir: config.backupDir,
      healthcheckPingUrl: config.healthcheckPingUrl,
    },
    closeDatabase: () => dbHandle.close(),
  });

  await shell.start();

  const server = serve({
    fetch: shell.app.fetch,
    hostname: config.host,
    port: config.port,
  });

  shell.shutdownCoordinator.setHttpStopHandler(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if ('closeIdleConnections' in server && typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }
      }),
  );

  shell.shutdownCoordinator.installSignalHandlers({
    signals: ['SIGTERM', 'SIGINT'],
    onComplete: () => process.exit(0),
  });

  logger.info(
    {
      host: config.host,
      port: config.port,
      authMode: config.authMode,
      llmProvider: config.llmProvider,
      llmModel: config.llmModel,
      hasDashboardBaseUrl: Boolean(config.dashboardBaseUrl),
    },
    'Nia Assistant Shell started',
  );
}

void main();
