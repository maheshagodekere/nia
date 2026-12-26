import type Database from 'better-sqlite3';
import type { BookmarkPlatform } from '../../src/capabilities/bookmark/completeness.js';
import type {
  BrowserFetcher,
  ExtractionHttpFetch,
  PlatformExtractorAdapter,
  SubprocessRunner,
} from '../../src/capabilities/bookmark/extractor.js';
import {
  createBookmarkCapability,
  type BookmarkCapabilityInstance,
} from '../../src/capabilities/bookmark/index.js';
import type { RandomFn } from '../../src/capabilities/bookmark/worker.js';
import type { DnsLookup } from '../../src/capabilities/bookmark/url.js';
import type { NiaDatabase } from '../../src/db/index.js';
import {
  createAssistantShell,
  type AssistantShell,
  type AssistantShellOpsOptions,
} from '../../src/shell/assistant-shell.js';
import type { ShellAuthOptions } from '../../src/shell/auth.js';
import type { Capability, CapabilityCommand } from '../../src/shell/capability.js';
import { FakeClock } from '../../src/shell/clock.js';
import { FakeLlmClient, type FakeLlmHandler, type LlmClient } from '../../src/shell/llm.js';
import type { ShellLogger } from '../../src/shell/logger.js';
import type { TelegramPacerOptions } from '../../src/shell/telegram-pacer.js';
import type {
  TelegramAnswerCallbackQueryParams,
  TelegramApiClient,
  TelegramEditMessageTextParams,
  TelegramGetUpdatesParams,
  TelegramMessage,
  TelegramMessageEntity,
  TelegramSendMessageParams,
  TelegramUpdate,
} from '../../src/shell/telegram.js';
import { createTestDatabase, type TestDatabase } from './test-db.js';

export interface RecordedSentMessage extends TelegramSendMessageParams {
  readonly message_id: number;
}

export class FakeTelegramApiClient implements TelegramApiClient {
  readonly getUpdatesCalls: TelegramGetUpdatesParams[] = [];
  readonly sentMessages: RecordedSentMessage[] = [];
  readonly editedMessages: TelegramEditMessageTextParams[] = [];
  readonly answeredCallbacks: TelegramAnswerCallbackQueryParams[] = [];
  readonly setMyCommandsCalls: Array<readonly CapabilityCommand[]> = [];
  readonly deleteWebhookCalls: Array<{ readonly drop_pending_updates?: boolean }> = [];

  private readonly pendingUpdates: TelegramUpdate[] = [];
  private nextMessageId = 100;
  private nextInboundMessageId = 1;
  private readonly defaultUserId: number;

  constructor(defaultUserId = 123_456_789) {
    this.defaultUserId = defaultUserId;
  }

  enqueueUpdate(update: TelegramUpdate): void {
    this.pendingUpdates.push(update);
  }

  enqueueMessage(options: {
    readonly updateId: number;
    readonly text: string;
    readonly chatId?: number;
    readonly userId?: number;
    readonly messageId?: number;
    readonly entities?: readonly TelegramMessageEntity[];
  }): void {
    const userId = options.userId ?? this.defaultUserId;
    const chatId = options.chatId ?? userId;
    const messageId = options.messageId ?? this.nextInboundMessageId++;
    this.enqueueUpdate({
      update_id: options.updateId,
      message: {
        message_id: messageId,
        chat: { id: chatId, type: 'private' },
        from: { id: userId, is_bot: false, first_name: 'Owner' },
        date: 1_700_000_000,
        text: options.text,
        entities: options.entities,
      },
    });
  }

  async deleteWebhook(params: { readonly drop_pending_updates?: boolean } = {}): Promise<boolean> {
    this.deleteWebhookCalls.push(params);
    return true;
  }

  async getUpdates(params: TelegramGetUpdatesParams, _signal?: AbortSignal): Promise<TelegramUpdate[]> {
    this.getUpdatesCalls.push(params);
    const minId = params.offset ?? -Infinity;
    // Mirror Telegram Bot API: acknowledge updates with update_id < offset and return >= offset
    const remaining = this.pendingUpdates.filter((u) => u.update_id >= minId);
    this.pendingUpdates.length = 0;
    this.pendingUpdates.push(...remaining);
    return remaining.slice(0, params.limit ?? 100);
  }

  async sendMessage(params: TelegramSendMessageParams): Promise<TelegramMessage> {
    const messageId = this.nextMessageId++;
    this.sentMessages.push({ ...params, message_id: messageId });
    return {
      message_id: messageId,
      chat: { id: params.chat_id, type: 'private' },
      text: params.text,
    };
  }

  async editMessageText(params: TelegramEditMessageTextParams): Promise<TelegramMessage> {
    this.editedMessages.push(params);
    return {
      message_id: params.message_id,
      chat: { id: params.chat_id, type: 'private' },
      text: params.text,
    };
  }

  async answerCallbackQuery(params: TelegramAnswerCallbackQueryParams): Promise<boolean> {
    this.answeredCallbacks.push(params);
    return true;
  }

  async setMyCommands(commands: readonly CapabilityCommand[]): Promise<boolean> {
    this.setMyCommandsCalls.push(commands);
    return true;
  }
}

export interface ShellTestHarnessOptions {
  readonly allowedUserId?: number;
  readonly dashboardBaseUrl?: string;
  readonly initialTimeMs?: number;
  readonly llm?: LlmClient;
  readonly llmHandler?: FakeLlmHandler;
  readonly dnsLookup?: DnsLookup;
  readonly httpFetch?: ExtractionHttpFetch;
  readonly runSubprocess?: SubprocessRunner;
  readonly fetchWithBrowser?: BrowserFetcher;
  readonly platformAdapters?: Partial<Record<BookmarkPlatform, PlatformExtractorAdapter>>;
  readonly extraCapabilities?: readonly Capability[];
  readonly staticDir?: string;
  readonly telegramPacer?: Omit<TelegramPacerOptions, 'telegram'> | false;
  readonly logger?: ShellLogger;
  readonly random?: RandomFn;
  readonly auth?: ShellAuthOptions;
  readonly ops?: AssistantShellOpsOptions;
}

export interface ShellTestHarnessShell extends AssistantShell {
  readonly bookmarkCapability: BookmarkCapabilityInstance;
  drainCaptures(): Promise<number>;
}

export interface ShellTestHarness {
  readonly db: NiaDatabase;
  readonly sqlite: Database.Database;
  readonly testDb: TestDatabase;
  readonly clock: FakeClock;
  readonly telegram: FakeTelegramApiClient;
  readonly llm: LlmClient;
  readonly allowedUserId: number;
  readonly bookmarkCapability: BookmarkCapabilityInstance;
  readonly shell: ShellTestHarnessShell;
  readonly recordedRetryDelays: number[];
  pollOnce(): Promise<number>;
  drainCaptures(): Promise<number>;
  request(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  cleanup(): Promise<void>;
}

/**
 * Reusable Assistant Shell Composition-Root Test Harness (Ticket #19 / Spec #17):
 * Boots the real Assistant Shell + Bookmark Capability against a temp SQLite database with
 * real Drizzle migrations and injects only external I/O ports (Telegram, LLM, extraction I/O, clock).
 */
export function createShellTestHarness(
  options: ShellTestHarnessOptions = {},
): ShellTestHarness {
  const allowedUserId = options.allowedUserId ?? 123_456_789;
  const testDb = createTestDatabase('nia-harness-');
  const clock = new FakeClock(options.initialTimeMs ?? 1_700_000_000_000);
  const telegram = new FakeTelegramApiClient(allowedUserId);

  const llm: LlmClient =
    options.llm ??
    new FakeLlmClient(
      options.llmHandler ??
        (() => ({
          title: 'Saved Bookmark',
          summary: 'Concise summary generated by FakeLlmClient.',
          tags: ['reference'],
        })),
    );

  const dnsLookup: DnsLookup =
    options.dnsLookup ?? (async () => [{ address: '93.184.216.34', family: 4 }]);

  const httpFetch: ExtractionHttpFetch =
    options.httpFetch ??
    (async () => ({
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: '<!doctype html><html><head><title>Default Page</title></head><body><article><p>Default test content long enough to exceed the two hundred character threshold for full article extraction inside the reusable Assistant Shell composition root test harness.</p></article></body></html>',
    }));

  const recordedRetryDelays: number[] = [];
  let bookmarkCapability!: BookmarkCapabilityInstance;

  const baseShell = createAssistantShell({
    db: testDb.db,
    sqlite: testDb.sqlite,
    allowedTelegramUserId: allowedUserId,
    dashboardBaseUrl: options.dashboardBaseUrl,
    telegram,
    llm,
    clock,
    capabilities: (ctx) => {
      bookmarkCapability = createBookmarkCapability({
        db: ctx.db,
        sqlite: ctx.sqlite,
        llm: ctx.llm,
        eventBus: ctx.eventBus,
        telegram: ctx.telegram,
        statusReplies: ctx.statusReplies,
        clock: ctx.clock,
        extractionPorts: {
          dnsLookup,
          httpFetch,
          runSubprocess: options.runSubprocess,
          fetchWithBrowser: options.fetchWithBrowser,
        },
        platformAdapters: options.platformAdapters,
        dashboardBaseUrl: ctx.dashboardBaseUrl,
        autoStartWorker: false,
        sleep: async (ms) => {
          recordedRetryDelays.push(ms);
          clock.advance(ms);
        },
        random: options.random ?? (() => 0.5),
        onOpsAlert: ctx.recordOpsAlert,
      });
      return [bookmarkCapability, ...(options.extraCapabilities ?? [])];
    },
    staticDir: options.staticDir,
    auth: options.auth,
    ops: {
      databasePath: testDb.dbPath,
      ...options.ops,
    },
    sseHeartbeatMs: 0,
    autoStartOpsMonitor: false,
    telegramPacer: options.telegramPacer ?? false,
    logger: options.logger,
  });

  const drainCaptures = async (): Promise<number> => {
    if (!bookmarkCapability.worker) return 0;
    return bookmarkCapability.worker.drain();
  };

  const shell: ShellTestHarnessShell = {
    ...baseShell,
    bookmarkCapability,
    drainCaptures,
  };

  let cleaned = false;

  return {
    db: testDb.db,
    sqlite: testDb.sqlite,
    testDb,
    clock,
    telegram,
    llm,
    allowedUserId,
    bookmarkCapability,
    shell,
    recordedRetryDelays,
    pollOnce() {
      return shell.pollOnce();
    },
    drainCaptures,
    request(input: string | URL | Request, init?: RequestInit) {
      return Promise.resolve(shell.app.request(input, init));
    },
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      await shell.stop();
      testDb.cleanup();
    },
  };
}
