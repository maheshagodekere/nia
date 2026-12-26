import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/shell/clock.js';
import {
  createTelegramPacer,
  PacerPriority,
  type PacerScheduler,
} from '../../src/shell/telegram-pacer.js';
import { TelegramApiError } from '../../src/shell/telegram.js';
import {
  createShellTestHarness,
  FakeTelegramApiClient,
  type ShellTestHarness,
} from '../helpers/shell-harness.js';

interface ScheduledTask {
  readonly id: number;
  readonly runAtMs: number;
  readonly fn: () => void;
  cancelled: boolean;
}

class FakeScheduler implements PacerScheduler {
  private readonly clock: FakeClock;
  private readonly tasks: ScheduledTask[] = [];
  private nextId = 1;

  constructor(clock: FakeClock) {
    this.clock = clock;
  }

  setTimeout(fn: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    const id = this.nextId++;
    const task: ScheduledTask = {
      id,
      runAtMs: this.clock.now() + Math.max(0, delayMs),
      fn,
      cancelled: false,
    };
    this.tasks.push(task);
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>): void {
    const id = handle as unknown as number;
    const task = this.tasks.find((t) => t.id === id);
    if (task) task.cancelled = true;
  }

  async advanceBy(deltaMs: number): Promise<void> {
    const target = this.clock.now() + deltaMs;
    while (true) {
      await flushMicrotasks();
      const due = this.tasks
        .filter((t) => !t.cancelled && t.runAtMs <= target)
        .sort((a, b) => a.runAtMs - b.runAtMs || a.id - b.id)[0];
      if (!due) break;
      due.cancelled = true;
      this.clock.set(due.runAtMs);
      due.fn();
      await flushMicrotasks();
    }
    this.clock.set(target);
    await flushMicrotasks();
  }
}

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

describe('Telegram 4-tier coalesced outbound pacer', () => {
  it('enforces 1 req/s steady-state with burst 3 per chat', async () => {
    const clock = new FakeClock(1_000_000);
    const scheduler = new FakeScheduler(clock);
    const fake = new FakeTelegramApiClient();

    const pacer = createTelegramPacer({
      telegram: fake,
      clock,
      scheduler,
    });
    const client = pacer.createClient(PacerPriority.QUEUED_RECEIPT);

    const sentAt: number[] = [];
    const promises = [1, 2, 3, 4, 5].map((n) =>
      client.sendMessage({ chat_id: 42, text: `msg-${n}` }).then(() => {
        sentAt.push(clock.now() - 1_000_000);
      }),
    );

    await flushMicrotasks();
    // Burst of 3 fires immediately at t=0
    expect(fake.sentMessages.map((m) => m.text)).toEqual(['msg-1', 'msg-2', 'msg-3']);
    expect(sentAt).toEqual([0, 0, 0]);

    // At t=999ms, 4th message has not been sent yet
    await scheduler.advanceBy(999);
    expect(fake.sentMessages).toHaveLength(3);

    // At t=1000ms, 4th message fires
    await scheduler.advanceBy(1);
    expect(fake.sentMessages.map((m) => m.text)).toEqual(['msg-1', 'msg-2', 'msg-3', 'msg-4']);

    // At t=2000ms, 5th message fires
    await scheduler.advanceBy(1000);
    await Promise.all(promises);
    expect(fake.sentMessages.map((m) => m.text)).toEqual([
      'msg-1',
      'msg-2',
      'msg-3',
      'msg-4',
      'msg-5',
    ]);
    expect(sentAt).toEqual([0, 0, 0, 1000, 2000]);

    pacer.stop();
  });

  it('dispatches queued outbound writes in strict 4-tier priority order once burst is exhausted', async () => {
    const clock = new FakeClock(2_000_000);
    const scheduler = new FakeScheduler(clock);
    const fake = new FakeTelegramApiClient();

    const pacer = createTelegramPacer({
      telegram: fake,
      clock,
      scheduler,
      burst: 1,
      ratePerSecond: 1,
      minEditIntervalMs: 0,
    });

    const dispatched: string[] = [];
    // Exhaust burst of 1 at t=0
    const p0 = pacer
      .sendMessage({ chat_id: 7, text: 'burst-0' }, PacerPriority.QUEUED_RECEIPT)
      .then(() => dispatched.push('burst-0'));

    await flushMicrotasks();
    expect(dispatched).toEqual(['burst-0']);

    // Enqueue reverse-priority tasks at t=0: Tier 4, Tier 3, Tier 2, Tier 1
    const p4 = pacer
      .scheduleStageEdit({ chat_id: 7, message_id: 100, text: 'tier-4-stage' })
      .then(() => dispatched.push('tier-4-stage'));
    const p3 = pacer
      .sendMessage({ chat_id: 7, text: 'tier-3-queued' }, PacerPriority.QUEUED_RECEIPT)
      .then(() => dispatched.push('tier-3-queued'));
    const p2 = pacer
      .finishMessageEdit({ chat_id: 7, message_id: 101, text: 'tier-2-final' })
      .then(() => dispatched.push('tier-2-final'));
    const p1 = pacer
      .sendMessage({ chat_id: 7, text: 'tier-1-recall' }, PacerPriority.INTERACTIVE)
      .then(() => dispatched.push('tier-1-recall'));

    await scheduler.advanceBy(4_000);
    await Promise.all([p0, p1, p2, p3, p4]);

    expect(dispatched).toEqual([
      'burst-0',
      'tier-1-recall',
      'tier-2-final',
      'tier-3-queued',
      'tier-4-stage',
    ]);

    pacer.stop();
  });

  it('coalesces rapid intermediate stage edits latest-wins with ~1.0s min interval and cancels pending stage edit on finish()', async () => {
    const clock = new FakeClock(3_000_000);
    const scheduler = new FakeScheduler(clock);
    const fake = new FakeTelegramApiClient();

    const pacer = createTelegramPacer({
      telegram: fake,
      clock,
      scheduler,
      minEditIntervalMs: 1_000,
    });
    const factory = pacer.createStatusReplyFactory();

    // Case 1: Rapid stage updates within 1s coalesce to latest stage
    const handle1 = await factory.openStatusReply(10, 50, 'Queued (example.com)');
    expect(fake.sentMessages[0]!.reply_parameters).toEqual({
      message_id: 50,
      allow_sending_without_reply: true,
    });

    await handle1.update('Extracting (example.com)');
    await scheduler.advanceBy(300);
    await handle1.update('Summarizing & tagging (example.com)');

    // Still within 1000ms of Queued send -> neither edit sent yet
    expect(fake.editedMessages.filter((e) => e.message_id === handle1.messageId)).toHaveLength(0);

    // At t=1000ms -> ONLY the latest stage ('Summarizing & tagging') is sent
    await scheduler.advanceBy(700);
    expect(
      fake.editedMessages
        .filter((e) => e.message_id === handle1.messageId)
        .map((e) => e.text),
    ).toEqual(['Summarizing & tagging (example.com)']);

    // Case 2: Fast capture where finish() arrives before 1s coalescing window expires
    await scheduler.advanceBy(3_000); // refill burst
    const handle2 = await factory.openStatusReply(10, 51, 'Queued (fast.dev)');
    await handle2.update('Extracting (fast.dev)');
    await scheduler.advanceBy(200);
    await handle2.finish('<b>Final Card</b>', { parse_mode: 'HTML' });

    // Only the final card edit was sent; Extracting was cancelled without sleeping
    await scheduler.advanceBy(2_000);
    expect(
      fake.editedMessages
        .filter((e) => e.message_id === handle2.messageId)
        .map((e) => e.text),
    ).toEqual(['<b>Final Card</b>']);

    pacer.stop();
  });

  it('pauses for retry_after + 1 seconds on HTTP 429 and retries cleanly', async () => {
    const clock = new FakeClock(4_000_000);
    const scheduler = new FakeScheduler(clock);
    const baseFake = new FakeTelegramApiClient();

    let attempts = 0;
    const flakyTelegram: typeof baseFake = Object.create(baseFake);
    flakyTelegram.sendMessage = async (params) => {
      attempts += 1;
      if (attempts === 1) {
        throw new TelegramApiError({
          method: 'sendMessage',
          status: 429,
          description: 'Too Many Requests: retry after 3',
          retryAfterSeconds: 3,
        });
      }
      return baseFake.sendMessage(params);
    };

    const pacer = createTelegramPacer({
      telegram: flakyTelegram,
      clock,
      scheduler,
    });

    const p = pacer.sendMessage({ chat_id: 99, text: 'after-429' }, PacerPriority.FINAL_CARD);
    await flushMicrotasks();
    expect(attempts).toBe(1);
    expect(baseFake.sentMessages).toHaveLength(0);

    // retry_after = 3 -> circuit breaker must hold for 3 + 1 = 4 seconds (4000ms)
    await scheduler.advanceBy(3_999);
    expect(attempts).toBe(1);
    expect(baseFake.sentMessages).toHaveLength(0);

    await scheduler.advanceBy(1);
    await p;
    expect(attempts).toBe(2);
    expect(baseFake.sentMessages.map((m) => m.text)).toEqual(['after-429']);

    pacer.stop();
  });

  it('treats 400 message is not modified as an idempotent no-op', async () => {
    const clock = new FakeClock(5_000_000);
    const scheduler = new FakeScheduler(clock);
    const baseFake = new FakeTelegramApiClient();

    let editAttempts = 0;
    const notModifiedTelegram: typeof baseFake = Object.create(baseFake);
    notModifiedTelegram.editMessageText = async () => {
      editAttempts += 1;
      throw new TelegramApiError({
        method: 'editMessageText',
        status: 400,
        description: 'Bad Request: message is not modified',
      });
    };

    const pacer = createTelegramPacer({
      telegram: notModifiedTelegram,
      clock,
      scheduler,
    });

    await expect(
      pacer.editMessageText(
        { chat_id: 5, message_id: 200, text: 'same text' },
        PacerPriority.FINAL_CARD,
      ),
    ).resolves.toBe(true);
    expect(editAttempts).toBe(1);

    pacer.stop();
  });

  it('integrates end-to-end with Assistant Shell runtime: fast Capture cancels intermediate stage edits and delivers final HTML card without sleeping', async () => {
    const clock = new FakeClock(6_000_000);
    const scheduler = new FakeScheduler(clock);
    const harnesses: ShellTestHarness[] = [];

    const harness = createShellTestHarness({
      initialTimeMs: 6_000_000,
      telegramPacer: { clock, scheduler, minEditIntervalMs: 1_000 },
    });
    harnesses.push(harness);

    try {
      harness.telegram.enqueueMessage({
        updateId: 1,
        text: 'https://example.com/fast-coalesced',
      });
      await harness.pollOnce();
      await harness.drainCaptures();

      // Initial Queued bubble was sent
      expect(harness.telegram.sentMessages).toHaveLength(1);
      const anchorId = harness.telegram.sentMessages[0]!.message_id;

      // Advance clock past coalescing window: because capture finished immediately,
      // pending Extracting/Summarizing stage edits were cancelled and ONLY the final HTML card was sent!
      await scheduler.advanceBy(2_000);
      const edits = harness.telegram.editedMessages.filter((e) => e.message_id === anchorId);
      expect(edits).toHaveLength(1);
      expect(edits[0]!.parse_mode).toBe('HTML');
      expect(edits[0]!.text).toContain('Saved Bookmark');
    } finally {
      await harness.cleanup();
    }
  });

  it('settles pending queued promises cleanly on pacer.stop() so shutdown never hangs', async () => {
    const clock = new FakeClock(7_000_000);
    const scheduler = new FakeScheduler(clock);
    const baseFake = new FakeTelegramApiClient();

    const pacer = createTelegramPacer({
      telegram: baseFake,
      clock,
      scheduler,
      burst: 1,
      ratePerSecond: 1,
    });

    // First message consumes the single burst token immediately
    await pacer.sendMessage({ chat_id: 77, text: 'first' }, PacerPriority.FINAL_CARD);
    // Subsequent operations sit queued waiting for token refill
    const pendingSend = pacer.sendMessage(
      { chat_id: 77, text: 'second-queued' },
      PacerPriority.FINAL_CARD,
    );
    const pendingFinish = pacer.finishMessageEdit({
      chat_id: 77,
      message_id: 100,
      text: 'final-queued',
    });

    expect(pacer.pendingCount(77)).toBe(2);
    pacer.stop();
    expect(pacer.pendingCount(77)).toBe(0);

    await expect(pendingSend).rejects.toThrow(/stopped/i);
    await expect(pendingFinish).rejects.toThrow(/stopped/i);
    await expect(
      pacer.sendMessage({ chat_id: 77, text: 'after-stop' }, PacerPriority.INTERACTIVE),
    ).rejects.toThrow(/stopped/i);
  });
});
