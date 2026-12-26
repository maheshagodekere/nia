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
import type { Capability } from './capability.js';
import { systemClock, type Clock } from './clock.js';
import { createShellEventBus, type ShellEventBus } from './events.js';
import { createShellApp } from './http.js';
import type { LlmClient } from './llm.js';
import {
  createTelegramPoller,
  type TelegramApiClient,
  type TelegramPoller,
} from './telegram.js';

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
  readonly authMiddleware?: MiddlewareHandler;
  /** Injectable sleep/random ports for deterministic backoff testing without real sleeps. */
  readonly sleep?: SleepFn;
  readonly random?: RandomFn;
  /** Disable background intervals when driven deterministically via pollOnce/drainCaptures in tests. */
  readonly autoStartWorkers?: boolean;
  /** Optional additional Capabilities registered statically after Bookmark. */
  readonly extraCapabilities?: readonly Capability[];
}

export interface AssistantShellRuntime {
  readonly app: Hono;
  readonly eventBus: ShellEventBus;
  readonly capabilities: readonly Capability[];
  readonly bookmarkCapability: BookmarkCapabilityInstance;
  readonly telegramPoller: TelegramPoller;
  pollOnce(signal?: AbortSignal): Promise<number>;
  drainCaptures(): Promise<number>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Assistant Shell composition root (ADR-0003): statically registers `[bookmarkCapability]`
 * and wires shared SQLite, EventBus, Telegram poller/router, and Hono HTTP/SSE server.
 */
export function createAssistantShell(
  options: AssistantShellRuntimeOptions,
): AssistantShellRuntime {
  const clock = options.clock ?? systemClock;
  const eventBus = createShellEventBus();

  const bookmarkCapability = createBookmarkCapability({
    db: options.db,
    sqlite: options.sqlite,
    llm: options.llm,
    eventBus,
    telegram: options.telegram,
    clock,
    extractionPorts: options.extractionPorts,
    platformAdapters: options.platformAdapters,
    dashboardBaseUrl: options.dashboardBaseUrl,
    autoStartWorker: options.autoStartWorkers,
    sleep: options.sleep,
    random: options.random,
  });

  const capabilities: readonly Capability[] = [
    bookmarkCapability,
    ...(options.extraCapabilities ?? []),
  ];

  const app = createShellApp({
    sqlite: options.sqlite,
    capabilities,
    staticDir: options.staticDir,
    eventBus,
    sseHeartbeatMs: options.sseHeartbeatMs,
    authMiddleware: options.authMiddleware,
  });

  const telegramPoller = createTelegramPoller({
    db: options.db,
    sqlite: options.sqlite,
    telegram: options.telegram,
    capabilities,
    allowedUserId: options.allowedTelegramUserId,
    dashboardBaseUrl: options.dashboardBaseUrl,
    clock,
  });

  return {
    app,
    eventBus,
    capabilities,
    bookmarkCapability,
    telegramPoller,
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
    },
    async stop() {
      await telegramPoller.stop();
      for (const capability of [...capabilities].reverse()) {
        if (capability.stop) {
          await capability.stop();
        }
      }
    },
  };
}
