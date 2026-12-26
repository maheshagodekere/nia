import { afterEach, describe, expect, it } from 'vitest';
import {
  CapabilityRegistryError,
  type Capability,
} from '../../src/shell/capability.js';
import { FakeClock } from '../../src/shell/clock.js';
import { createShellLogger, type ShellLogger } from '../../src/shell/logger.js';
import {
  createTelegramPoller,
  HttpTelegramApiClient,
  TelegramApiError,
  type TelegramApiClient,
} from '../../src/shell/telegram.js';
import { FakeTelegramApiClient } from '../helpers/shell-harness.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

describe('Telegram poller, HttpTelegramApiClient, allowlist, 409 backoff, and 4-tier routing', () => {
  const dbs: TestDatabase[] = [];

  afterEach(() => {
    while (dbs.length > 0) {
      dbs.pop()?.cleanup();
    }
  });

  function setupDb(): TestDatabase {
    const testDb = createTestDatabase('nia-tg-poller-');
    dbs.push(testDb);
    return testDb;
  }

  function createSpyLogger(secrets: readonly string[] = []): {
    logger: ShellLogger;
    logs: Array<{ level: string; msg: string; raw: string; record: Record<string, unknown> }>;
  } {
    const logs: Array<{
      level: string;
      msg: string;
      raw: string;
      record: Record<string, unknown>;
    }> = [];
    const recordLine = (line: string) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      logs.push({
        level: String(parsed.level ?? ''),
        msg: String(parsed.msg ?? ''),
        raw: line,
        record: parsed,
      });
    };
    const logger = createShellLogger({
      level: 'debug',
      secrets,
      stdout: recordLine,
      stderr: recordLine,
    });
    return { logger, logs };
  }

  it('HttpTelegramApiClient sends native fetch POST with Bot API defaults and parses 409/429 TelegramApiError', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requests.push({ url, body });

      if (url.endsWith('/deleteWebhook')) {
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      if (url.endsWith('/getUpdates')) {
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 409,
            description: 'Conflict: terminated by other getUpdates request',
          }),
          { status: 409 },
        );
      }
      if (url.endsWith('/sendMessage')) {
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: 'Too Many Requests: retry after 7',
            parameters: { retry_after: 7 },
          }),
          { status: 429 },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    };

    const client = new HttpTelegramApiClient('test-token', 'https://api.telegram.org', mockFetch);

    await expect(client.deleteWebhook()).resolves.toBe(true);
    expect(requests[0]).toEqual({
      url: 'https://api.telegram.org/bottest-token/deleteWebhook',
      body: { drop_pending_updates: false },
    });

    await expect(client.getUpdates({})).rejects.toMatchObject({
      name: 'TelegramApiError',
      status: 409,
    });
    expect(requests[1]).toEqual({
      url: 'https://api.telegram.org/bottest-token/getUpdates',
      body: {
        timeout: 30,
        limit: 100,
        allowed_updates: ['message', 'callback_query'],
      },
    });

    await expect(
      client.sendMessage({ chat_id: 1, text: 'hi' }),
    ).rejects.toMatchObject({
      name: 'TelegramApiError',
      status: 429,
      retryAfterSeconds: 7,
    });
  });

  it('calls deleteWebhook(drop_pending_updates=false) and auto-composed setMyCommands on startup, and fails fast on Capability collisions', async () => {
    const testDb = setupDb();
    const fake = new FakeTelegramApiClient(101);

    const collidingCap: Capability = {
      metadata: { id: 'bad', name: 'Bad', description: 'Bad', routePath: '/bad' },
      telegram: {
        commands: [{ command: 'help', description: 'Collision!' }],
      },
    };
    expect(() =>
      createTelegramPoller({
        db: testDb.db,
        sqlite: testDb.sqlite,
        telegram: fake,
        capabilities: [collidingCap],
        allowedUserId: 101,
      }),
    ).toThrowError(CapabilityRegistryError);

    const cap: Capability = {
      metadata: { id: 'bookmarks', name: 'Bookmarks', description: 'Save URLs', routePath: '/bookmarks' },
      telegram: {
        commands: [
          { command: 'tags', description: 'Browse saved Tags' },
          { command: 'recent', description: 'Show recent Bookmarks' },
        ],
        callbackPrefix: 'bm:',
      },
    };

    const sleepCalls: number[] = [];
    let pollCalls = 0;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });
    const pollerTelegram: TelegramApiClient = Object.create(fake);
    pollerTelegram.getUpdates = async (params, signal) => {
      pollCalls += 1;
      if (pollCalls === 1) {
        return fake.getUpdates(params);
      }
      resolveDone();
      await new Promise<void>((r) => {
        if (signal?.aborted) return r();
        signal?.addEventListener('abort', () => r(), { once: true });
      });
      return [];
    };

    const poller = createTelegramPoller({
      db: testDb.db,
      sqlite: testDb.sqlite,
      telegram: pollerTelegram,
      capabilities: [cap],
      allowedUserId: 101,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    await poller.start();
    await done;
    await poller.stop();

    expect(fake.deleteWebhookCalls).toEqual([{ drop_pending_updates: false }]);
    expect(fake.setMyCommandsCalls).toHaveLength(1);
    expect(fake.setMyCommandsCalls[0]!.map((c) => c.command)).toEqual([
      'start',
      'help',
      'status',
      'tags',
      'recent',
    ]);
    expect(sleepCalls).toEqual([]);
  });

  it('logs loudly and backs off on 409 Conflict without crashing the polling loop', async () => {
    const testDb = setupDb();
    const fake = new FakeTelegramApiClient(101);
    const { logger, logs } = createSpyLogger();
    const backoffDelays: number[] = [];

    let attempts = 0;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });
    const conflictTelegram: TelegramApiClient = Object.create(fake);
    conflictTelegram.getUpdates = async (_params, signal) => {
      attempts += 1;
      if (attempts <= 2) {
        throw new TelegramApiError({
          method: 'getUpdates',
          status: 409,
          description: 'Conflict: terminated by other getUpdates request',
        });
      }
      resolveDone();
      await new Promise<void>((r) => {
        if (signal?.aborted) return r();
        signal?.addEventListener('abort', () => r(), { once: true });
      });
      return [];
    };

    const poller = createTelegramPoller({
      db: testDb.db,
      sqlite: testDb.sqlite,
      telegram: conflictTelegram,
      capabilities: [],
      allowedUserId: 101,
      logger,
      sleep: async (ms) => {
        backoffDelays.push(ms);
      },
    });

    await poller.start();
    await done;
    await poller.stop();

    expect(attempts).toBe(3);
    expect(backoffDelays.length).toBe(2);
    expect(backoffDelays[0]!).toBeGreaterThanOrEqual(5_000);
    expect(backoffDelays[1]!).toBeGreaterThan(backoffDelays[0]!);
    const conflictLogs = logs.filter(
      (l) => l.level === 'error' && l.msg.includes('409'),
    );
    expect(conflictLogs.length).toBe(2);
  });

  it('logs unauthorized users and non-private chats locally while producing zero outbound Telegram calls', async () => {
    const testDb = setupDb();
    const fake = new FakeTelegramApiClient(101);
    const { logger, logs } = createSpyLogger();

    fake.enqueueUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        chat: { id: 999, type: 'private' },
        from: { id: 999, first_name: 'Stranger' },
        text: '/help',
      },
    });
    fake.enqueueUpdate({
      update_id: 2,
      message: {
        message_id: 11,
        chat: { id: -100123, type: 'supergroup' },
        from: { id: 101, first_name: 'Owner' },
        text: '/start',
      },
    });
    fake.enqueueUpdate({
      update_id: 3,
      callback_query: {
        id: 'cb-stranger',
        from: { id: 888, first_name: 'Stranger' },
        message: {
          message_id: 12,
          chat: { id: 888, type: 'private' },
        },
        data: 'bm:tl:1',
      },
    });
    fake.enqueueUpdate({
      update_id: 4,
      callback_query: {
        id: 'cb-group',
        from: { id: 101, first_name: 'Owner' },
        message: {
          message_id: 13,
          chat: { id: -500, type: 'group' },
        },
        data: 'bm:tl:1',
      },
    });

    const poller = createTelegramPoller({
      db: testDb.db,
      sqlite: testDb.sqlite,
      telegram: fake,
      capabilities: [],
      allowedUserId: 101,
      clock: new FakeClock(),
      logger,
    });

    await poller.pollOnce();

    expect(fake.sentMessages).toHaveLength(0);
    expect(fake.editedMessages).toHaveLength(0);
    expect(fake.answeredCallbacks).toHaveLength(0);
    expect(logs.filter((l) => l.level === 'warn')).toHaveLength(4);
    expect(poller.getLastUpdateId()).toBe(4);
  });

  it('routes /start, /help, /status, unknown /cmd, priority-ordered match(update), and unmatched plain text deterministically', async () => {
    const testDb = setupDb();
    const fake = new FakeTelegramApiClient(101);
    const handledBy: string[] = [];

    const firstCap: Capability = {
      metadata: { id: 'first', name: 'First', description: 'First cap', routePath: '/first' },
      telegram: {
        commands: [{ command: 'ping', description: 'Ping first capability' }],
        callbackPrefix: 'f1:',
        match: (u) => (u.message?.text ?? '').includes('trigger'),
        async handleCommand(cmd, args, update, ctx) {
          handledBy.push(`cmd:${cmd}:${args}`);
          await ctx?.telegram.sendMessage({
            chat_id: update.message!.chat.id,
            text: `pong ${args}`,
          });
        },
        async handleMessage(update) {
          handledBy.push(`first-match:${update.message?.text}`);
        },
      },
      getStatus: () => ({ ok: true, summary: 'First healthy' }),
    };

    const secondCap: Capability = {
      metadata: { id: 'second', name: 'Second', description: 'Second cap', routePath: '/second' },
      telegram: {
        callbackPrefix: 's2:',
        match: (u) => (u.message?.text ?? '').includes('trigger'),
        async handleMessage(update) {
          handledBy.push(`second-match:${update.message?.text}`);
        },
      },
    };

    fake.enqueueMessage({ updateId: 10, text: '/start' });
    fake.enqueueMessage({ updateId: 11, text: '/help' });
    fake.enqueueMessage({ updateId: 12, text: '/status' });
    fake.enqueueMessage({ updateId: 13, text: '/ping hello' });
    fake.enqueueMessage({ updateId: 14, text: '/doesnotexist arg' });
    fake.enqueueMessage({ updateId: 15, text: 'trigger both capabilities' });
    fake.enqueueMessage({ updateId: 16, text: 'just random chat prose' });

    const poller = createTelegramPoller({
      db: testDb.db,
      sqlite: testDb.sqlite,
      telegram: fake,
      capabilities: [firstCap, secondCap],
      allowedUserId: 101,
      clock: new FakeClock(),
    });

    await poller.pollOnce();

    expect(fake.sentMessages[0]!.text).toContain('/ping - Ping first capability');
    expect(fake.sentMessages[1]!.text).toContain('/ping - Ping first capability');
    expect(fake.sentMessages[2]!.text).toContain('First: First healthy');
    expect(fake.sentMessages[3]!.text).toBe('pong hello');
    expect(fake.sentMessages[4]!.text).toContain('Unknown command /doesnotexist');
    // Priority-ordered match: firstCap wins, secondCap is NOT invoked
    expect(handledBy).toEqual(['cmd:ping:hello', 'first-match:trigger both capabilities']);
    // Unmatched fallback hint
    expect(fake.sentMessages[5]!.text).toContain('/help');
  });

  it('tracks Telegram poller health (lastPollAt, conflictStreak, consecutiveErrors, lastError) and resets on recovery', async () => {
    const testDb = setupDb();
    const clock = new FakeClock(1_700_000_000_000);
    const fake = new FakeTelegramApiClient(101);
    const pollErrors: Array<{ status?: number; conflictStreak: number; consecutiveErrors: number }> = [];

    let shouldThrow409 = false;
    const flakyTelegram = {
      ...fake,
      deleteWebhook: (p?: { readonly drop_pending_updates?: boolean }) => fake.deleteWebhook(p),
      setMyCommands: (c: Parameters<FakeTelegramApiClient['setMyCommands']>[0]) => fake.setMyCommands(c),
      sendMessage: (p: Parameters<FakeTelegramApiClient['sendMessage']>[0]) => fake.sendMessage(p),
      editMessageText: (p: Parameters<FakeTelegramApiClient['editMessageText']>[0]) => fake.editMessageText(p),
      answerCallbackQuery: (p: Parameters<FakeTelegramApiClient['answerCallbackQuery']>[0]) =>
        fake.answerCallbackQuery(p),
      async getUpdates(params: Parameters<FakeTelegramApiClient['getUpdates']>[0], signal?: AbortSignal) {
        if (shouldThrow409) {
          throw new TelegramApiError({
            method: 'getUpdates',
            status: 409,
            description: 'Conflict: terminated by other getUpdates request',
          });
        }
        return fake.getUpdates(params, signal);
      },
    };

    const poller = createTelegramPoller({
      db: testDb.db,
      sqlite: testDb.sqlite,
      telegram: flakyTelegram,
      capabilities: [],
      allowedUserId: 101,
      clock,
      onPollError(info) {
        pollErrors.push({
          status: info.status,
          conflictStreak: info.conflictStreak,
          consecutiveErrors: info.consecutiveErrors,
        });
      },
    });

    expect(poller.getHealth()).toMatchObject({
      running: false,
      lastPollAt: null,
      conflictStreak: 0,
      consecutiveErrors: 0,
      lastError: null,
      lastErrorAt: null,
    });

    // Successful poll records lastPollAt
    await poller.pollOnce();
    expect(poller.getHealth()).toMatchObject({
      lastPollAt: 1_700_000_000_000,
      conflictStreak: 0,
      consecutiveErrors: 0,
      lastError: null,
    });

    // 409 Conflict updates conflictStreak, consecutiveErrors, lastError, and triggers onPollError
    clock.advance(5_000);
    shouldThrow409 = true;
    await expect(poller.pollOnce()).rejects.toThrow(/409/);
    expect(poller.getHealth()).toMatchObject({
      lastPollAt: 1_700_000_000_000,
      conflictStreak: 1,
      consecutiveErrors: 1,
      lastErrorAt: 1_700_000_005_000,
    });
    expect(poller.getHealth().lastError).toContain('409');
    expect(pollErrors).toEqual([{ status: 409, conflictStreak: 1, consecutiveErrors: 1 }]);

    // Recovery clears conflict/error state and updates lastPollAt
    clock.advance(5_000);
    shouldThrow409 = false;
    await poller.pollOnce();
    expect(poller.getHealth()).toMatchObject({
      lastPollAt: 1_700_000_010_000,
      conflictStreak: 0,
      consecutiveErrors: 0,
      lastError: null,
      lastErrorAt: null,
    });
  });

  it('routes Telegram poller logs through secret-redacted single-line JSON ShellLogger without leaking TELEGRAM_BOT_TOKEN', async () => {
    const testDb = setupDb();
    const fake = new FakeTelegramApiClient(101);
    const secretToken = '123456789:AA_SECRET_POLLER_TOKEN_XYZ';
    const { logger, logs } = createSpyLogger([secretToken]);

    let attempts = 0;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });
    const failingTelegram: TelegramApiClient = Object.create(fake);
    failingTelegram.getUpdates = async (_params, signal) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error(
          `connect ECONNRESET https://api.telegram.org/bot${secretToken}/getUpdates`,
        );
      }
      resolveDone();
      await new Promise<void>((r) => {
        if (signal?.aborted) return r();
        signal?.addEventListener('abort', () => r(), { once: true });
      });
      return [];
    };

    const poller = createTelegramPoller({
      db: testDb.db,
      sqlite: testDb.sqlite,
      telegram: failingTelegram,
      capabilities: [],
      allowedUserId: 101,
      logger,
      sleep: async () => {},
    });

    await poller.start();
    await done;
    await poller.stop();

    const warnLogs = logs.filter((l) => l.level === 'warn');
    expect(warnLogs).toHaveLength(1);
    // Single-line JSON output with secret completely scrubbed
    expect(warnLogs[0]!.raw.trim().split('\n')).toHaveLength(1);
    expect(warnLogs[0]!.raw).not.toContain(secretToken);
    expect(warnLogs[0]!.raw).toContain('/bot[REDACTED]/getUpdates');
  });
});
