import type Database from 'better-sqlite3';
import type { Hono, MiddlewareHandler } from 'hono';
import type { BookmarkPlatform } from '../capabilities/bookmark/completeness.js';
import type { ExtractionPorts, PlatformExtractorAdapter } from '../capabilities/bookmark/extractor.js';
import {
  createBookmarkCapability,
  type BookmarkCapabilityInstance,
} from '../capabilities/bookmark/index.js';
import type { RandomFn, SleepFn } from '../capabilities/bookmark/worker.js';
import type { NiaDatabase } from '../db/index.js';
import type { ShellAuthOptions } from './auth.js';
import type { Capability } from './capability.js';
import { systemClock, type Clock } from './clock.js';
import { createShellEventBus, type ShellEventBus } from './events.js';
import { createShellApp } from './http.js';
import type { LlmClient } from './llm.js';
import { createShellLogger, type ShellLogger } from './logger.js';
import {
  collectShellStatusReport,
  createOpsMonitor,
  formatStatusHtml,
  type DiskStatsProvider,
  type HealthcheckPingFetch,
  type MemoryStatsProvider,
  type OpsMonitor,
  type ShellStatusReport,
} from './ops.js';
import {
  createShutdownCoordinator,
  type ShutdownCleanupHook,
  type ShutdownCoordinator,
  type ShutdownReport,
} from './shutdown.js';
import {
  createTelegramPacer,
  PacerPriority,
  type TelegramPacer,
  type TelegramPacerOptions,
} from './telegram-pacer.js';
import {
  createTelegramPoller,
  createTelegramStatusReplyFactory,
  type TelegramApiClient,
  type TelegramLogger,
  type TelegramPoller,
} from './telegram.js';

export interface AssistantShellOpsOptions {
  readonly databasePath?: string;
  readonly dataDir?: string;
  readonly backupDir?: string;
  readonly healthcheckPingUrl?: string;
  readonly healthcheckIntervalMs?: number;
  readonly opsCheckIntervalMs?: number;
  readonly alertCooldownMs?: number;
  readonly getDiskStats?: DiskStatsProvider;
  readonly getMemoryStats?: MemoryStatsProvider;
  readonly pingFetch?: HealthcheckPingFetch;
}

export interface AssistantShellRuntimeOptions {
  readonly db: NiaDatabase;
  readonly sqlite: Database.Database;
  readonly allowedTelegramUserId: number;
  readonly telegram: TelegramApiClient;
  readonly llm: LlmClient;
  readonly dashboardBaseUrl?: string;
  readonly clock?: Clock;
  readonly extractionPorts?: Partial<ExtractionPorts>;
  readonly platformAdapters?: Partial<Record<BookmarkPlatform, PlatformExtractorAdapter>>;
  readonly staticDir?: string;
  readonly sseHeartbeatMs?: number;
  readonly auth?: ShellAuthOptions;
  readonly authMiddleware?: MiddlewareHandler;
  readonly logger?: ShellLogger;
  readonly drainTimeoutMs?: number;
  readonly closeBrowser?: () => Promise<void> | void;
  readonly cleanupHooks?: readonly ShutdownCleanupHook[];
  readonly stopHttpServer?: () => Promise<void> | void;
  readonly closeDatabase?: () => void;
  /** Injectable sleep/random ports for deterministic backoff testing without real sleeps. */
  readonly sleep?: SleepFn;
  readonly random?: RandomFn;
  /** Disable background intervals when driven deterministically via pollOnce/drainCaptures in tests. */
  readonly autoStartWorkers?: boolean;
  /** Configure Telegram outbound pacer (defaults to 1 req/s burst-3 + 1s coalescing; pass false to disable in deterministic unit tests). */
  readonly telegramPacer?: Omit<TelegramPacerOptions, 'telegram'> | false;
  readonly telegramLogger?: TelegramLogger;
  /** Optional additional Capabilities registered statically after Bookmark. */
  readonly extraCapabilities?: readonly Capability[];
  /** Operational health & alerting options (Ticket #26). */
  readonly ops?: AssistantShellOpsOptions;
}

export interface AssistantShellRuntime {
  readonly app: Hono;
  readonly eventBus: ShellEventBus;
  readonly logger: ShellLogger;
  readonly capabilities: readonly Capability[];
  readonly bookmarkCapability: BookmarkCapabilityInstance;
  readonly telegramPoller: TelegramPoller;
  readonly telegramPacer?: TelegramPacer;
  readonly opsMonitor: OpsMonitor;
  readonly shutdownCoordinator: ShutdownCoordinator;
  registerCleanupHook(name: string, run: () => Promise<void> | void): () => void;
  getStatusReport(): Promise<ShellStatusReport>;
  pollOnce(signal?: AbortSignal): Promise<number>;
  drainCaptures(): Promise<number>;
  start(): Promise<void>;
  stop(reason?: string): Promise<ShutdownReport>;
}

/**
 * Assistant Shell composition root (ADR-0003): statically registers `[bookmarkCapability]`
 * and wires shared SQLite, EventBus, structured logger, Tailscale/CSRF auth, Telegram poller/router,
 * Hono HTTP/SSE server, and graceful shutdown coordinator.
 */
export function createAssistantShell(
  options: AssistantShellRuntimeOptions,
): AssistantShellRuntime {
  const clock = options.clock ?? systemClock;
  const startedAt = clock.now();
  const eventBus = createShellEventBus();
  const logger = options.logger ?? createShellLogger({ level: 'silent' });
  const sseShutdownController = new AbortController();

  const telegramPacer =
    options.telegramPacer === false
      ? undefined
      : createTelegramPacer({
          telegram: options.telegram,
          clock,
          ...options.telegramPacer,
        });

  const interactiveTelegram = telegramPacer
    ? telegramPacer.createClient(PacerPriority.INTERACTIVE)
    : options.telegram;
  const finalCardTelegram = telegramPacer
    ? telegramPacer.createClient(PacerPriority.FINAL_CARD)
    : options.telegram;
  const statusReplies = telegramPacer
    ? telegramPacer.createStatusReplyFactory()
    : createTelegramStatusReplyFactory(options.telegram);

  let telegramPollerRef: TelegramPoller | null = null;
  let capabilitiesRef: readonly Capability[] = [];

  const getStatusReport = (): Promise<ShellStatusReport> =>
    collectShellStatusReport({
      sqlite: options.sqlite,
      capabilities: capabilitiesRef,
      getPollerHealth: () =>
        telegramPollerRef
          ? telegramPollerRef.getHealth()
          : {
              running: false,
              lastPollAt: null,
              lastUpdateId: null,
              conflictStreak: 0,
              consecutiveErrors: 0,
              lastError: null,
              lastErrorAt: null,
            },
      clock,
      startedAt,
      databasePath: options.ops?.databasePath,
      dataDir: options.ops?.dataDir,
      backupDir: options.ops?.backupDir,
      getDiskStats: options.ops?.getDiskStats,
      getMemoryStats: options.ops?.getMemoryStats,
    });

  const opsMonitor = createOpsMonitor({
    sqlite: options.sqlite,
    telegram: interactiveTelegram,
    allowedTelegramUserId: options.allowedTelegramUserId,
    getStatusReport,
    clock,
    logger,
    cooldownMs: options.ops?.alertCooldownMs,
    opsCheckIntervalMs: options.ops?.opsCheckIntervalMs,
    healthcheckPingUrl: options.ops?.healthcheckPingUrl,
    healthcheckIntervalMs: options.ops?.healthcheckIntervalMs,
    pingFetch: options.ops?.pingFetch,
  });

  const monitoredLlm = opsMonitor.wrapLlmClient(options.llm);

  const bookmarkCapability = createBookmarkCapability({
    db: options.db,
    sqlite: options.sqlite,
    llm: monitoredLlm,
    eventBus,
    telegram: interactiveTelegram,
    statusReplies,
    clock,
    extractionPorts: options.extractionPorts,
    platformAdapters: options.platformAdapters,
    dashboardBaseUrl: options.dashboardBaseUrl,
    autoStartWorker: options.autoStartWorkers,
    sleep: options.sleep,
    random: options.random,
    onOpsAlert: (alert) => {
      void opsMonitor.recordCapabilityAlert(alert);
    },
  });

  const capabilities: readonly Capability[] = [
    bookmarkCapability,
    ...(options.extraCapabilities ?? []),
  ];
  capabilitiesRef = capabilities;

  const app = createShellApp({
    sqlite: options.sqlite,
    capabilities,
    staticDir: options.staticDir,
    eventBus,
    sseHeartbeatMs: options.sseHeartbeatMs,
    auth: options.auth,
    authMiddleware: options.authMiddleware,
    logger,
    shutdownSignal: sseShutdownController.signal,
    getStatusReport,
  });

  const telegramPoller = createTelegramPoller({
    db: options.db,
    sqlite: options.sqlite,
    telegram: interactiveTelegram,
    finalCardTelegram,
    statusReplies,
    capabilities,
    allowedUserId: options.allowedTelegramUserId,
    dashboardBaseUrl: options.dashboardBaseUrl,
    clock,
    logger: options.telegramLogger,
    onPollError: (event) => {
      void opsMonitor.recordPollerError(event);
    },
    formatStatusHtml: async () => formatStatusHtml(await getStatusReport(), capabilities),
  });
  telegramPollerRef = telegramPoller;

  const initialCleanupHooks: ShutdownCleanupHook[] = [
    { name: 'ops-monitor', run: () => opsMonitor.stop() },
    ...(telegramPacer
      ? [{ name: 'telegram-pacer', run: () => telegramPacer.stop() }]
      : []),
    ...(options.closeBrowser
      ? [{ name: 'playwright-browser', run: options.closeBrowser }]
      : []),
    ...(options.cleanupHooks ?? []),
  ];

  const shutdownCoordinator = createShutdownCoordinator({
    stopHttpServer: options.stopHttpServer,
    closeSseConnections: () => sseShutdownController.abort(),
    stopTelegramPoller: () => telegramPoller.stop(),
    drainWorkers: async () => {
      for (const capability of [...capabilities].reverse()) {
        if (capability.stop) {
          await capability.stop();
        }
      }
    },
    cleanupHooks: initialCleanupHooks,
    sqlite: options.sqlite,
    closeDatabase: options.closeDatabase,
    drainTimeoutMs: options.drainTimeoutMs,
    logger,
  });

  return {
    app,
    eventBus,
    logger,
    capabilities,
    bookmarkCapability,
    telegramPoller,
    telegramPacer,
    opsMonitor,
    shutdownCoordinator,
    registerCleanupHook(name: string, run: () => Promise<void> | void) {
      return shutdownCoordinator.registerCleanupHook(name, run);
    },
    getStatusReport,
    pollOnce(signal?: AbortSignal) {
      return telegramPoller.pollOnce(signal);
    },
    async drainCaptures() {
      if (!bookmarkCapability.worker) return 0;
      return bookmarkCapability.worker.drain();
    },
    async start() {
      for (const capability of capabilities) {
        if (capability.start) {
          await capability.start();
        }
      }
      await telegramPoller.start();
      if (options.autoStartWorkers !== false) {
        opsMonitor.start();
      }
    },
    stop(reason?: string) {
      return shutdownCoordinator.shutdown(reason);
    },
  };
}
