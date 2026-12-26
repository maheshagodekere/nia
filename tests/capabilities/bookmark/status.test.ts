import { afterEach, describe, expect, it } from 'vitest';
import { createBookmarkCapability } from '../../../src/capabilities/bookmark/index.js';
import { FakeClock } from '../../../src/shell/clock.js';
import { createShellEventBus } from '../../../src/shell/events.js';
import { FakeLlmClient, LlmError } from '../../../src/shell/llm.js';
import { createTestDatabase, type TestDatabase } from '../../helpers/test-db.js';

describe('Bookmark Capability getStatus() telemetry', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupDb(): TestDatabase {
    const testDb = createTestDatabase('nia-bm-status-');
    cleanups.push(() => testDb.cleanup());
    return testDb;
  }

  it('reports totalBookmarks, per-stage Capture counts (queued/extracting/summarizing/failed), and lastLlmError', () => {
    const testDb = setupDb();
    const clock = new FakeClock(1_700_000_000_000);
    const eventBus = createShellEventBus();

    const capability = createBookmarkCapability({
      db: testDb.db,
      sqlite: testDb.sqlite,
      llm: new FakeLlmClient(() => ({ title: 'T', summary: 'S', tags: ['test'] })),
      eventBus,
      clock,
      autoStartWorker: false,
    });

    const repo = capability.repository!;

    // 1. Seed 1 completed Bookmark
    const capDone = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/done',
      canonicalUrl: 'https://example.com/done',
      nowMs: clock.now(),
    });
    repo.completeCaptureWithBookmark({
      captureId: capDone.id,
      canonicalUrl: 'https://example.com/done',
      rawUrl: 'https://example.com/done',
      resolvedUrl: null,
      domain: 'example.com',
      platform: 'web',
      title: 'Done Bookmark',
      summary: 'Saved cleanly.',
      userNote: null,
      author: null,
      publishedAt: null,
      completeness: 'full',
      completenessReason: null,
      extractorUsed: 'stage2:http+defuddle',
      tags: ['systems'],
      nowMs: clock.now(),
    });

    // 2. Seed 1 queued, 1 extracting, 1 summarizing, and 1 failed Capture
    repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/q1',
      canonicalUrl: 'https://example.com/q1',
      nowMs: clock.now() + 100,
    });

    const capExtracting = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/ext1',
      canonicalUrl: 'https://example.com/ext1',
      nowMs: clock.now() + 200,
    });
    testDb.sqlite
      .prepare("UPDATE captures SET status = 'extracting' WHERE id = ?")
      .run(capExtracting.id);

    const capSummarizing = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/sum1',
      canonicalUrl: 'https://example.com/sum1',
      nowMs: clock.now() + 300,
    });
    repo.markCaptureSummarizing(capSummarizing.id, '{"title":"Sum"}', clock.now() + 350);

    const capFailed = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/fail1',
      canonicalUrl: 'https://example.com/fail1',
      nowMs: clock.now() + 400,
    });
    repo.markCaptureFailed(
      capFailed.id,
      'llm_rate_limited',
      'Gemini 429 quota exceeded',
      clock.now() + 450,
    );

    const status = capability.getStatus!();
    expect(status).not.toBeInstanceOf(Promise);
    if (status instanceof Promise) throw new Error('Expected sync status');

    expect(status.ok).toBe(true);
    expect(status.metrics).toMatchObject({
      totalBookmarks: 1,
      bookmarkCount: 1,
      captures: {
        queued: 1,
        extracting: 1,
        summarizing: 1,
        failed: 1,
      },
      queuedCaptures: 3,
      failedCaptures: 1,
      lastLlmError: {
        code: 'llm_rate_limited',
        message: 'Gemini 429 quota exceeded',
        at: clock.now() + 450,
      },
    });
  });

  it('tracks consecutive yt-dlp extraction failures, raises an ops alert at 3+, and resets on success', async () => {
    const testDb = setupDb();
    const clock = new FakeClock(1_700_000_000_000);
    const eventBus = createShellEventBus();

    let ytDlpShouldSucceed = false;
    const capability = createBookmarkCapability({
      db: testDb.db,
      sqlite: testDb.sqlite,
      llm: new FakeLlmClient(() => ({
        title: 'YouTube Video',
        summary: 'Summary of YouTube clip.',
        tags: ['youtube'],
      })),
      eventBus,
      clock,
      autoStartWorker: false,
      extractionPorts: {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        httpFetch: async () => ({
          status: 404,
          headers: { 'content-type': 'text/plain' },
          body: 'not found',
        }),
        runSubprocess: async () => {
          if (ytDlpShouldSucceed) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                id: 'ok123456789',
                title: 'Working Talk',
                channel: 'Systems Conf',
                description: 'Detailed talk description for test verification.',
              }),
              stderr: '',
            };
          }
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'ERROR: Sign in to confirm you are not a bot',
          };
        },
      },
    });

    const repo = capability.repository!;
    const worker = capability.worker!;

    // Trigger 2 consecutive yt-dlp failures -> below threshold (no alert)
    for (let i = 1; i <= 2; i++) {
      repo.enqueueCapture({
        kind: 'capture',
        rawUrl: `https://www.youtube.com/watch?v=fail000000${i}`,
        canonicalUrl: `https://www.youtube.com/watch?v=fail000000${i}`,
        nowMs: clock.now() + i * 1000,
      });
    }
    await worker.drain();

    const statusAfterTwo = await capability.getStatus!();
    expect(statusAfterTwo.metrics?.consecutiveYtDlpFailures).toBe(2);
    expect(statusAfterTwo.alerts ?? []).toEqual([]);

    // 3rd consecutive yt-dlp failure -> raises yt_dlp_consecutive_failures alert
    repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://www.youtube.com/watch?v=fail0000003',
      canonicalUrl: 'https://www.youtube.com/watch?v=fail0000003',
      nowMs: clock.now() + 3000,
    });
    await worker.drain();

    const statusAfterThree = await capability.getStatus!();
    expect(statusAfterThree.metrics?.consecutiveYtDlpFailures).toBe(3);
    expect(statusAfterThree.alerts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'yt_dlp_consecutive_failures',
          severity: 'warning',
        }),
      ]),
    );

    // Subsequent yt-dlp success resets streak and clears alert
    ytDlpShouldSucceed = true;
    repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://www.youtube.com/watch?v=ok123456789',
      canonicalUrl: 'https://www.youtube.com/watch?v=ok123456789',
      nowMs: clock.now() + 4000,
    });
    await worker.drain();

    const statusAfterRecovery = await capability.getStatus!();
    expect(statusAfterRecovery.metrics?.consecutiveYtDlpFailures).toBe(0);
    expect(statusAfterRecovery.alerts ?? []).toEqual([]);
  });

  it('records lastLlmError from worker even when a Capture fails with auth error', async () => {
    const testDb = setupDb();
    const clock = new FakeClock(1_700_000_000_000);
    const eventBus = createShellEventBus();

    const capability = createBookmarkCapability({
      db: testDb.db,
      sqlite: testDb.sqlite,
      llm: new FakeLlmClient(() => {
        throw new LlmError({
          code: 'llm_auth_error',
          message: 'API key invalid (401)',
          retryable: false,
          httpStatus: 401,
        });
      }),
      eventBus,
      clock,
      autoStartWorker: false,
      extractionPorts: {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        httpFetch: async () => ({
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: '<html><head><title>Doc</title></head><body><article><p>' + 'word '.repeat(80) + '</p></article></body></html>',
        }),
      },
    });

    capability.repository!.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/auth-fail',
      canonicalUrl: 'https://example.com/auth-fail',
      nowMs: clock.now(),
    });
    await capability.worker!.drain();

    const status = await capability.getStatus!();
    expect(status.metrics?.lastLlmError).toMatchObject({
      code: 'llm_auth_error',
    });
  });
});
