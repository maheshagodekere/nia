import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createUrlExtractor, type ExtractedContent } from '../../../src/capabilities/bookmark/extractor.js';
import { createBookmarkRepository } from '../../../src/capabilities/bookmark/repository.js';
import { createBookmarkSummarizer } from '../../../src/capabilities/bookmark/summarizer.js';
import { createCaptureWorker } from '../../../src/capabilities/bookmark/worker.js';
import { captures } from '../../../src/db/schema.js';
import { FakeClock } from '../../../src/shell/clock.js';
import { createShellEventBus } from '../../../src/shell/events.js';
import { FakeLlmClient } from '../../../src/shell/llm.js';
import { createTelegramStatusReplyFactory } from '../../../src/shell/telegram.js';
import { FakeTelegramApiClient } from '../../helpers/shell-harness.js';
import { createTestDatabase, type TestDatabase } from '../../helpers/test-db.js';

const DAY_MS = 86_400_000;

const RICH_HTML = `<!doctype html><html><head><title>Rich Article</title></head><body><article><h1>Rich Article</h1><p>${'Substantial article body content about distributed SQLite systems and durable queues. '.repeat(8)}</p></article></body></html>`;

describe('3-worker Capture pool, crash recovery, stale-lease sweep, retention, and Re-extract', () => {
  const dbs: TestDatabase[] = [];

  afterEach(() => {
    while (dbs.length > 0) {
      dbs.pop()?.cleanup();
    }
  });

  function setup(options?: {
    initialMs?: number;
    httpFetch?: Parameters<typeof createUrlExtractor>[0] extends infer P
      ? P extends { httpFetch?: infer F }
        ? F
        : never
      : never;
    llmHandler?: ConstructorParameters<typeof FakeLlmClient>[0];
  }) {
    const testDb = createTestDatabase('nia-worker-');
    dbs.push(testDb);
    const clock = new FakeClock(options?.initialMs ?? 1_700_000_000_000);
    const repository = createBookmarkRepository(testDb.db, testDb.sqlite);
    const telegram = new FakeTelegramApiClient(101);
    const statusReplies = createTelegramStatusReplyFactory(telegram);
    const eventBus = createShellEventBus();
    const extractor = createUrlExtractor({
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      httpFetch:
        options?.httpFetch ??
        (async () => ({
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: RICH_HTML,
        })),
    });
    const llm = new FakeLlmClient(
      options?.llmHandler ??
        (() => ({
          title: 'Recovered Article',
          summary: 'Concise summary from FakeLlmClient.',
          tags: ['sqlite', 'resilience'],
        })),
    );
    const summarizer = createBookmarkSummarizer({ llm });
    const worker = createCaptureWorker({
      repository,
      extractor,
      summarizer,
      eventBus,
      statusReplies,
      clock,
      dashboardBaseUrl: 'https://nia.tailnet.ts.net',
      sleep: async (ms) => {
        clock.advance(ms);
      },
      random: () => 0.5,
    });

    return { testDb, clock, repository, telegram, eventBus, worker };
  }

  it('processes queued Captures concurrently with a 3-worker pool', async () => {
    let inFlight = 0;
    let peakConcurrency = 0;
    const resolvers: Array<() => void> = [];

    const { repository, worker, clock } = setup({
      httpFetch: async () => {
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
          if (resolvers.length === 3) {
            // Release the first 3 concurrent workers once all 3 are simultaneously active
            while (resolvers.length > 0) {
              resolvers.shift()?.();
            }
          } else if (resolvers.length === 1 && peakConcurrency === 3) {
            // 4th capture after peak reached
            resolvers.shift()?.();
          }
        });
        inFlight -= 1;
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: RICH_HTML,
        };
      },
    });

    for (let i = 1; i <= 4; i++) {
      repository.enqueueCapture({
        kind: 'capture',
        rawUrl: `https://example.com/concurrent-${i}`,
        canonicalUrl: `https://example.com/concurrent-${i}`,
        nowMs: clock.now() + i,
      });
    }

    const processed = await worker.drain();
    expect(processed).toBe(4);
    expect(peakConcurrency).toBe(3);
  });

  it('recovers interrupted extracting & summarizing Captures on startup, resumes from extracted_payload_json without re-scraping, and edits original status bubbles in place', async () => {
    let fetchCount = 0;
    const { testDb, repository, worker, telegram, clock } = setup({
      httpFetch: async () => {
        fetchCount += 1;
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: RICH_HTML,
        };
      },
    });

    // Capture 1: interrupted mid-extracting (no checkpoint yet), has original status message 501
    const c1 = repository.enqueueCapture({
      kind: 'capture',
      telegramChatId: 101,
      telegramMessageId: 1,
      telegramStatusMessageId: 501,
      rawUrl: 'https://example.com/crashed-extracting',
      canonicalUrl: 'https://example.com/crashed-extracting',
      nowMs: clock.now(),
    });
    testDb.db
      .update(captures)
      .set({ status: 'extracting', workerId: 'dead-worker', leaseExpiresAt: clock.now() + 60_000 })
      .where(eq(captures.id, c1.id))
      .run();

    // Capture 2: interrupted mid-summarizing WITH extracted_payload_json checkpoint, status message 502
    const c2 = repository.enqueueCapture({
      kind: 'capture',
      telegramChatId: 101,
      telegramMessageId: 2,
      telegramStatusMessageId: 502,
      rawUrl: 'https://example.com/crashed-summarizing',
      canonicalUrl: 'https://example.com/crashed-summarizing',
      userNote: 'Checkpointed note',
      nowMs: clock.now() + 1,
    });
    const checkpoint: ExtractedContent = {
      rawUrl: 'https://example.com/crashed-summarizing',
      canonicalUrl: 'https://example.com/crashed-summarizing',
      resolvedUrl: 'https://example.com/crashed-summarizing',
      resolvedCanonicalUrl: 'https://example.com/crashed-summarizing',
      domain: 'example.com',
      platform: 'web',
      title: 'Checkpointed Title',
      description: null,
      author: null,
      publishedAt: null,
      extractedText: 'Pre-extracted checkpoint text that must not be re-fetched.',
      userNote: 'Checkpointed note',
      completeness: 'full',
      completenessReason: null,
      extractorUsed: 'stage2:http+defuddle',
    };
    testDb.db
      .update(captures)
      .set({
        status: 'summarizing',
        workerId: 'dead-worker',
        leaseExpiresAt: clock.now() + 60_000,
        extractedPayloadJson: JSON.stringify(checkpoint),
      })
      .where(eq(captures.id, c2.id))
      .run();

    const recoveredCount = worker.recoverOnStartup();
    expect(recoveredCount).toBe(2);

    // Verify both reset to queued while preserving extractedPayloadJson and telegramStatusMessageId
    expect(repository.getCaptureById(c1.id)).toMatchObject({
      status: 'queued',
      telegramStatusMessageId: 501,
      extractedPayloadJson: null,
    });
    expect(repository.getCaptureById(c2.id)).toMatchObject({
      status: 'queued',
      telegramStatusMessageId: 502,
      extractedPayloadJson: JSON.stringify(checkpoint),
    });

    await worker.drain();

    // Only Capture 1 needed HTTP fetch; Capture 2 resumed straight from checkpoint!
    expect(fetchCount).toBe(1);

    // Both original Telegram status bubbles (501 and 502) were edited in place to final HTML cards
    expect(telegram.sentMessages).toHaveLength(0);
    const final501 = telegram.editedMessages.filter((e) => e.message_id === 501).at(-1);
    const final502 = telegram.editedMessages.filter((e) => e.message_id === 502).at(-1);
    expect(final501?.parse_mode).toBe('HTML');
    expect(final502?.parse_mode).toBe('HTML');
    expect(final502?.text).toContain('Checkpointed note');
  });

  it('sweeps stale leases after 120 s and prunes completed/dismissed Captures older than 30 days while keeping failed rows indefinitely', async () => {
    const { testDb, repository, worker, clock } = setup();

    const active = repository.enqueueCapture({
      kind: 'capture',
      telegramChatId: 101,
      telegramMessageId: 10,
      telegramStatusMessageId: 601,
      rawUrl: 'https://example.com/stalled',
      canonicalUrl: 'https://example.com/stalled',
      nowMs: clock.now(),
    });
    repository.claimNextCapture('stalled-worker', clock.now(), 120_000);

    // At +119,999 ms lease is still valid
    clock.advance(119_999);
    expect(worker.sweepStaleLeases()).toBe(0);
    expect(repository.getCaptureById(active.id)?.status).toBe('extracting');

    // At +120,000 ms lease expires and sweeper resets it to queued
    clock.advance(1);
    expect(worker.sweepStaleLeases()).toBe(1);
    expect(repository.getCaptureById(active.id)).toMatchObject({
      status: 'queued',
      workerId: null,
      leaseExpiresAt: null,
      telegramStatusMessageId: 601,
    });

    // Insert old completed (31 days), old dismissed (40 days), recent completed (5 days), and old failed (90 days)
    const now = clock.now();
    const insertRow = (url: string, status: 'completed' | 'dismissed' | 'failed', ageDays: number) => {
      const ts = now - ageDays * DAY_MS;
      return testDb.db
        .insert(captures)
        .values({
          kind: 'capture',
          rawUrl: url,
          canonicalUrl: url,
          status,
          attemptCount: 1,
          createdAt: ts,
          updatedAt: ts,
          completedAt: status === 'failed' ? null : ts,
        })
        .returning()
        .get();
    };

    const oldCompleted = insertRow('https://example.com/old-done', 'completed', 31);
    const oldDismissed = insertRow('https://example.com/old-dismissed', 'dismissed', 40);
    const freshCompleted = insertRow('https://example.com/fresh-done', 'completed', 5);
    const oldFailed = insertRow('https://example.com/old-failed', 'failed', 90);

    const pruned = worker.pruneExpiredCaptures();
    expect(pruned).toBe(2);

    expect(repository.getCaptureById(oldCompleted.id)).toBeNull();
    expect(repository.getCaptureById(oldDismissed.id)).toBeNull();
    expect(repository.getCaptureById(freshCompleted.id)).not.toBeNull();
    expect(repository.getCaptureById(oldFailed.id)).not.toBeNull();
  });

  it('edits status bubble with HTML Failed card + Retry LLM button on terminal LLM error while retaining extracted_payload_json', async () => {
    const { repository, worker, telegram, clock } = setup({
      llmHandler: () => {
        throw new Error('Gemini 503 unavailable');
      },
    });

    const capture = repository.enqueueCapture({
      kind: 'capture',
      telegramChatId: 101,
      telegramMessageId: 20,
      telegramStatusMessageId: 701,
      rawUrl: 'https://example.com/llm-fail',
      canonicalUrl: 'https://example.com/llm-fail',
      nowMs: clock.now(),
    });

    await worker.drain();

    const row = repository.getCaptureById(capture.id)!;
    expect(row.status).toBe('failed');
    expect(row.extractedPayloadJson).toBeTruthy();

    const finalEdit = telegram.editedMessages.filter((e) => e.message_id === 701).at(-1)!;
    expect(finalEdit.parse_mode).toBe('HTML');
    expect(finalEdit.text).toContain('Failed');
    expect(finalEdit.reply_markup?.inline_keyboard?.flat()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: 'Retry LLM',
          callback_data: `bm:rt:${capture.id}`,
        }),
      ]),
    );
  });

  it('runs non-downgrading Re-extract: upgrades Metadata-Only to Full preserving userNote and existing Tags first, and skips LLM when completeness does not improve', async () => {
    let returnFull = false;
    let llmCalls = 0;

    const { repository, worker, clock } = setup({
      httpFetch: async () => {
        if (!returnFull) {
          throw new Error('ENOTFOUND');
        }
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: RICH_HTML,
        };
      },
      llmHandler: () => {
        llmCalls += 1;
        return {
          title: returnFull ? 'Upgraded Full Article' : 'Fallback Title',
          summary: returnFull ? 'Full upgraded summary.' : 'Fallback summary.',
          tags: returnFull
            ? ['new-tag-1', 'new-tag-2', 'new-tag-3', 'new-tag-4', 'new-tag-5']
            : ['existing-a', 'existing-b'],
        };
      },
    });

    // Step 1: Initial capture lands as Metadata-Only (unreachable) with userNote and 2 existing tags
    repository.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/reextract-target',
      canonicalUrl: 'https://example.com/reextract-target',
      userNote: 'Original personal note',
      nowMs: clock.now(),
    });
    await worker.drain();

    const initial = repository.findBookmarkByCanonicalUrl('https://example.com/reextract-target')!;
    expect(initial.completeness).toBe('metadata_only');
    expect(llmCalls).toBe(1);

    // Step 2: Re-extract while STILL unreachable -> must NOT call LLM, must NOT downgrade
    repository.enqueueCapture({
      kind: 'reextract',
      targetBookmarkId: initial.id,
      rawUrl: initial.rawUrl,
      canonicalUrl: initial.canonicalUrl,
      userNote: initial.userNote,
      nowMs: clock.advance(1_000),
    });
    await worker.drain();
    expect(llmCalls).toBe(1); // LLM skipped!
    expect(repository.getBookmarkById(initial.id)?.completeness).toBe('metadata_only');

    // Step 3: Now site recovers -> Re-extract upgrades to Full, keeps userNote, preserves existing tags first (capped at 5)
    returnFull = true;
    repository.enqueueCapture({
      kind: 'reextract',
      targetBookmarkId: initial.id,
      rawUrl: initial.rawUrl,
      canonicalUrl: initial.canonicalUrl,
      userNote: initial.userNote,
      nowMs: clock.advance(1_000),
    });
    await worker.drain();
    expect(llmCalls).toBe(2);

    const upgraded = repository.getBookmarkById(initial.id)!;
    expect(upgraded.completeness).toBe('full');
    expect(upgraded.completenessReason).toBeNull();
    expect(upgraded.title).toBe('Upgraded Full Article');
    expect(upgraded.userNote).toBe('Original personal note');
    expect(upgraded.tags.map((t) => t.name)).toContain('existing-a');
    expect(upgraded.tags.map((t) => t.name)).toContain('existing-b');
    expect(upgraded.tags.length).toBeLessThanOrEqual(5);
  });
});
