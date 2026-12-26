import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBookmarkCapability } from '../../src/capabilities/bookmark/index.js';
import { openDatabase } from '../../src/db/index.js';
import { captures } from '../../src/db/schema.js';
import { createAssistantShell } from '../../src/shell/assistant-shell.js';
import { FakeLlmClient } from '../../src/shell/llm.js';
import { createShellLogger } from '../../src/shell/logger.js';
import {
  createShutdownCoordinator,
  DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
} from '../../src/shell/shutdown.js';
import { HttpTelegramApiClient, type TelegramGetUpdatesParams } from '../../src/shell/telegram.js';
import { FakeTelegramApiClient } from '../helpers/shell-harness.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

describe('Assistant Shell graceful shutdown coordinator', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupDb(): TestDatabase {
    const testDb = createTestDatabase('nia-shutdown-');
    cleanups.push(() => testDb.cleanup());
    return testDb;
  }

  it('executes shutdown stages in order, isolates cleanup hook failures, checkpoints WAL, closes SQLite, and is idempotent', async () => {
    const testDb = setupDb();
    // Write a row so SQLite WAL has data to checkpoint
    testDb.sqlite
      .prepare("INSERT INTO shell_state (key, value, updated_at) VALUES ('k', 'v', 1)")
      .run();

    const steps: string[] = [];
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const logger = createShellLogger({
      level: 'info',
      stdout: (line) => stdoutLines.push(line),
      stderr: (line) => stderrLines.push(line),
    });

    expect(DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS).toBe(35_000);

    const coordinator = createShutdownCoordinator({
      sqlite: testDb.sqlite,
      closeDatabase: () => {
        steps.push('sqlite:close');
        testDb.close();
      },
      stopHttpServer: async () => {
        steps.push('http:stop');
      },
      closeSseConnections: () => {
        steps.push('sse:close');
      },
      stopTelegramPoller: async () => {
        steps.push('telegram:stop');
      },
      drainWorkers: async () => {
        steps.push('workers:drain');
      },
      logger,
    });

    coordinator.registerCleanupHook('playwright-browser', async () => {
      steps.push('hook:playwright');
      throw new Error('simulated browser close error');
    });
    coordinator.registerCleanupHook('child-process-group', async () => {
      steps.push('hook:child-reap');
    });

    // Spy on pragma to confirm PRAGMA wal_checkpoint(TRUNCATE) is executed before close
    const pragmaSpy = vi.spyOn(testDb.sqlite, 'pragma');

    const [report1, report2] = await Promise.all([
      coordinator.shutdown('SIGTERM'),
      coordinator.shutdown('SIGINT'),
    ]);

    expect(report1).toBe(report2);
    expect(report1.reason).toBe('SIGTERM');
    expect(report1.drainTimedOut).toBe(false);
    expect(report1.walCheckpointRan).toBe(true);
    expect(report1.sqliteClosed).toBe(true);
    expect(report1.errors).toHaveLength(1);
    expect(report1.errors[0]).toContain('playwright-browser');

    expect(steps).toEqual([
      'http:stop',
      'sse:close',
      'telegram:stop',
      'workers:drain',
      'hook:playwright',
      'hook:child-reap',
      'sqlite:close',
    ]);

    expect(pragmaSpy).toHaveBeenCalledWith('wal_checkpoint(TRUNCATE)');
    expect(testDb.sqlite.open).toBe(false);
  });

  it('bounds worker draining by drainTimeoutMs and still closes browser hooks and SQLite cleanly', async () => {
    vi.useFakeTimers();
    const testDb = setupDb();
    let browserClosed = false;

    const coordinator = createShutdownCoordinator({
      sqlite: testDb.sqlite,
      closeDatabase: () => testDb.close(),
      drainTimeoutMs: 500,
      drainWorkers: () => new Promise<void>(() => {
        // Intentionally never resolves to simulate a hung Capture
      }),
    });

    coordinator.registerCleanupHook('playwright', () => {
      browserClosed = true;
    });

    const shutdownPromise = coordinator.shutdown('SIGTERM');
    await vi.advanceTimersByTimeAsync(500);
    const report = await shutdownPromise;

    expect(report.drainTimedOut).toBe(true);
    expect(browserClosed).toBe(true);
    expect(report.walCheckpointRan).toBe(true);
    expect(report.sqliteClosed).toBe(true);
    expect(testDb.sqlite.open).toBe(false);
  });

  it('installs and uninstalls SIGTERM/SIGINT handlers via installSignalHandlers', async () => {
    const testDb = setupDb();
    const fakeProcess = new EventEmitter();
    const completedReasons: string[] = [];

    const coordinator = createShutdownCoordinator({
      sqlite: testDb.sqlite,
      closeDatabase: () => testDb.close(),
    });

    const uninstall = coordinator.installSignalHandlers({
      target: fakeProcess,
      onComplete: (report) => {
        completedReasons.push(report.reason);
      },
    });

    expect(fakeProcess.listenerCount('SIGTERM')).toBe(1);
    expect(fakeProcess.listenerCount('SIGINT')).toBe(1);

    fakeProcess.emit('SIGTERM');
    await vi.waitFor(() => {
      expect(completedReasons).toEqual(['SIGTERM']);
    });
    expect(testDb.sqlite.open).toBe(false);

    uninstall();
    expect(fakeProcess.listenerCount('SIGTERM')).toBe(0);
    expect(fakeProcess.listenerCount('SIGINT')).toBe(0);
  });

  it('shell.stop() aborts active Telegram long-poll, drains in-flight Capture, closes SSE & Playwright hook, runs WAL checkpoint, and closes SQLite', async () => {
    const testDb = setupDb();
    let longPollAborted = false;
    let resolveLongPollStarted!: () => void;
    const longPollStarted = new Promise<void>((resolve) => {
      resolveLongPollStarted = resolve;
    });

    class HangingPollTelegramClient extends FakeTelegramApiClient {
      override async getUpdates(
        params: TelegramGetUpdatesParams,
        signal?: AbortSignal,
      ) {
        const queued = await super.getUpdates(params);
        if (queued.length > 0) return queued;
        resolveLongPollStarted();
        return new Promise<never>((_, reject) => {
          const onAbort = () => {
            longPollAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
    }

    const telegram = new HangingPollTelegramClient(123_456);
    telegram.enqueueMessage({
      updateId: 9001,
      text: 'https://example.com/drain-me',
    });

    let resolveFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      resolveFetchStarted = resolve;
    });
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    let browserClosed = false;
    const pragmaSpy = vi.spyOn(testDb.sqlite, 'pragma');

    const shell = createAssistantShell({
      db: testDb.db,
      sqlite: testDb.sqlite,
      allowedTelegramUserId: 123_456,
      telegram,
      llm: new FakeLlmClient(() => ({
        title: 'Drained Bookmark',
        summary: 'Completed cleanly during graceful shutdown.',
        tags: ['shutdown'],
      })),
      capabilities: (ctx) => [
        createBookmarkCapability({
          db: ctx.db,
          sqlite: ctx.sqlite,
          llm: ctx.llm,
          eventBus: ctx.eventBus,
          telegram: ctx.telegram,
          statusReplies: ctx.statusReplies,
          clock: ctx.clock,
          extractionPorts: {
            dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
            httpFetch: async () => {
              resolveFetchStarted();
              await fetchGate;
              return {
                status: 200,
                headers: { 'content-type': 'text/html; charset=utf-8' },
                body: '<!doctype html><html><head><title>Drained</title></head><body><article><p>Enough article content to exceed two hundred characters so that Stage 2 extraction produces a Full Bookmark cleanly before shutdown finishes draining.</p></article></body></html>',
              };
            },
          },
          autoStartWorker: true,
          onOpsAlert: ctx.recordOpsAlert,
        }),
      ],
      sseHeartbeatMs: 0,
      drainTimeoutMs: 5_000,
      cleanupHooks: [
        {
          name: 'playwright-browser',
          run: async () => {
            browserClosed = true;
          },
        },
      ],
    });

    await shell.start();

    // Open an active SSE stream before shutdown
    const sseRes = await shell.app.request('/api/events');
    const sseReader = sseRes.body!.getReader();

    // Wait until Capture is actively mid-extraction and long-poll is actively waiting
    await Promise.all([fetchStarted, longPollStarted]);

    // Begin graceful shutdown while Capture is in flight
    const stopPromise = shell.stop('SIGTERM');

    // Release the in-flight HTTP fetch so Capture finishes inside drain window
    releaseFetch();

    const report = await stopPromise;

    expect(longPollAborted).toBe(true);
    expect(report.drainTimedOut).toBe(false);
    expect(browserClosed).toBe(true);
    expect(pragmaSpy).toHaveBeenCalledWith('wal_checkpoint(TRUNCATE)');
    expect(report.walCheckpointRan).toBe(true);
    expect(report.sqliteClosed).toBe(true);
    expect(testDb.sqlite.open).toBe(false);

    // SSE stream closed cleanly on shutdown (draining any already-buffered event chunks reaches EOF)
    let streamClosed = false;
    while (true) {
      const next = await sseReader.read();
      if (next.done) {
        streamClosed = true;
        break;
      }
    }
    expect(streamClosed).toBe(true);

    // Re-open DB to verify the drained Capture persisted as completed
    const reopened = openDatabase(testDb.dbPath);
    try {
      const rows = reopened.db.select().from(captures).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe('completed');
    } finally {
      reopened.close();
    }
  });

  it('shell.stop() exits cleanly within drainTimeoutMs when an in-flight Capture hangs, leaving row recoverable on next boot', async () => {
    const testDb = setupDb();
    let longPollAborted = false;
    let resolveLongPollStarted!: () => void;
    const longPollStarted = new Promise<void>((resolve) => {
      resolveLongPollStarted = resolve;
    });

    class HangingPollTelegramClient extends FakeTelegramApiClient {
      override async getUpdates(
        params: TelegramGetUpdatesParams,
        signal?: AbortSignal,
      ) {
        const queued = await super.getUpdates(params);
        if (queued.length > 0) return queued;
        resolveLongPollStarted();
        return new Promise<never>((_, reject) => {
          const onAbort = () => {
            longPollAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
    }

    const telegram = new HangingPollTelegramClient(123_456);
    telegram.enqueueMessage({
      updateId: 9002,
      text: 'https://example.com/hung-capture',
    });

    let resolveFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      resolveFetchStarted = resolve;
    });

    let childReaped = false;
    let extractorSignalAborted = false;
    const shell = createAssistantShell({
      db: testDb.db,
      sqlite: testDb.sqlite,
      allowedTelegramUserId: 123_456,
      telegram,
      llm: new FakeLlmClient(() => ({
        title: 'Unreachable',
        summary: 'Should not finish',
        tags: ['test'],
      })),
      capabilities: (ctx) => [
        createBookmarkCapability({
          db: ctx.db,
          sqlite: ctx.sqlite,
          llm: ctx.llm,
          eventBus: ctx.eventBus,
          telegram: ctx.telegram,
          statusReplies: ctx.statusReplies,
          clock: ctx.clock,
          extractionPorts: {
            dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
            httpFetch: async (_url, opts) => {
              resolveFetchStarted();
              return new Promise<never>((_resolve, reject) => {
                opts?.signal?.addEventListener(
                  'abort',
                  () => {
                    extractorSignalAborted = true;
                    reject(new DOMException('Aborted', 'AbortError'));
                  },
                  { once: true },
                );
              });
            },
          },
          autoStartWorker: true,
          onOpsAlert: ctx.recordOpsAlert,
        }),
      ],
      sseHeartbeatMs: 0,
      drainTimeoutMs: 40,
    });

    shell.registerCleanupHook('child-processes', () => {
      childReaped = true;
    });

    await shell.start();
    await Promise.all([fetchStarted, longPollStarted]);

    const report = await shell.stop('SIGTERM');

    expect(longPollAborted).toBe(true);
    expect(report.drainTimedOut).toBe(true);
    expect(extractorSignalAborted).toBe(true);
    expect(childReaped).toBe(true);
    expect(report.walCheckpointRan).toBe(true);
    expect(report.sqliteClosed).toBe(true);
    expect(testDb.sqlite.open).toBe(false);

    // Re-open DB and confirm unfinished extracting row remains cleanly persisted for startup recovery
    const reopened = openDatabase(testDb.dbPath);
    try {
      const rows = reopened.db.select().from(captures).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe('extracting');
    } finally {
      reopened.close();
    }
  });

  it('redacts Telegram bot token from HttpTelegramApiClient fetch failure errors', async () => {
    const botToken = '555666777:SecretTelegramFetchTokenXYZ';
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(
        new Error(`connect ECONNREFUSED https://api.telegram.org/bot${botToken}/getUpdates`),
      );
    cleanups.push(() => fetchSpy.mockRestore());

    const client = new HttpTelegramApiClient(botToken);
    let caught: unknown;
    try {
      await client.getUpdates({});
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain(botToken);
    expect((caught as Error).message).toContain('/bot[REDACTED]/getUpdates');
  });
});
