import { afterEach, describe, expect, it } from 'vitest';
import {
  createCaptureHousekeeper,
  DEFAULT_CAPTURE_RETENTION_DAYS,
  pruneExpiredCaptures,
} from '../../../src/capabilities/bookmark/housekeeping.js';
import { captures } from '../../../src/db/schema.js';
import { createTestDatabase, type TestDatabase } from '../../helpers/test-db.js';

const openDbs: TestDatabase[] = [];
const DAY_MS = 86_400_000;

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.cleanup();
  }
});

describe('Bookmark Capture retention housekeeping', () => {
  it('prunes completed and dismissed Captures older than 30 days while never pruning failed or active Captures', () => {
    const testDb = createTestDatabase('nia-housekeeping-');
    openDbs.push(testDb);

    const nowMs = Date.UTC(2026, 6, 1, 0, 0, 0);

    const rows = [
      // Should be pruned: completed 31 days ago
      {
        kind: 'capture' as const,
        rawUrl: 'https://example.com/old-completed',
        canonicalUrl: 'https://example.com/old-completed',
        status: 'completed' as const,
        extractedPayloadJson: null,
        createdAt: nowMs - 31 * DAY_MS,
        updatedAt: nowMs - 31 * DAY_MS,
        completedAt: nowMs - 31 * DAY_MS,
      },
      // Should be pruned: dismissed 35 days ago (completedAt null, uses updatedAt)
      {
        kind: 'capture' as const,
        rawUrl: 'https://example.com/old-dismissed',
        canonicalUrl: 'https://example.com/old-dismissed',
        status: 'dismissed' as const,
        extractedPayloadJson: null,
        createdAt: nowMs - 40 * DAY_MS,
        updatedAt: nowMs - 35 * DAY_MS,
        completedAt: null,
      },
      // Should be kept (10 days old), stray extractedPayloadJson cleared
      {
        kind: 'capture' as const,
        rawUrl: 'https://example.com/recent-completed',
        canonicalUrl: 'https://example.com/recent-completed',
        status: 'completed' as const,
        extractedPayloadJson: '{"stale":"payload"}',
        createdAt: nowMs - 10 * DAY_MS,
        updatedAt: nowMs - 10 * DAY_MS,
        completedAt: nowMs - 10 * DAY_MS,
      },
      // Should be kept (29 days old)
      {
        kind: 'capture' as const,
        rawUrl: 'https://example.com/recent-dismissed',
        canonicalUrl: 'https://example.com/recent-dismissed',
        status: 'dismissed' as const,
        extractedPayloadJson: null,
        createdAt: nowMs - 29 * DAY_MS,
        updatedAt: nowMs - 29 * DAY_MS,
        completedAt: null,
      },
      // NEVER pruned: failed Capture 90 days old must keep its pre-LLM checkpoint
      {
        kind: 'capture' as const,
        rawUrl: 'https://example.com/old-failed',
        canonicalUrl: 'https://example.com/old-failed',
        status: 'failed' as const,
        errorCode: 'llm_auth_error',
        errorMessage: 'API key expired',
        extractedPayloadJson: '{"checkpoint":"preserve-me"}',
        createdAt: nowMs - 90 * DAY_MS,
        updatedAt: nowMs - 90 * DAY_MS,
        completedAt: null,
      },
      // NEVER pruned: active queued Capture
      {
        kind: 'capture' as const,
        rawUrl: 'https://example.com/active-queued',
        canonicalUrl: 'https://example.com/active-queued',
        status: 'queued' as const,
        extractedPayloadJson: null,
        createdAt: nowMs - 60 * DAY_MS,
        updatedAt: nowMs - 60 * DAY_MS,
        completedAt: null,
      },
    ];

    testDb.db.insert(captures).values(rows).run();

    const result = pruneExpiredCaptures(testDb.db, { nowMs });

    expect(DEFAULT_CAPTURE_RETENTION_DAYS).toBe(30);
    expect(result.deletedCount).toBe(2);
    expect(result.clearedPayloadCount).toBe(1);

    const remaining = testDb.db.select().from(captures).all();
    const byUrl = new Map(remaining.map((r) => [r.canonicalUrl, r]));

    expect(byUrl.has('https://example.com/old-completed')).toBe(false);
    expect(byUrl.has('https://example.com/old-dismissed')).toBe(false);

    expect(byUrl.get('https://example.com/recent-completed')?.extractedPayloadJson).toBeNull();
    expect(byUrl.has('https://example.com/recent-dismissed')).toBe(true);
    expect(byUrl.get('https://example.com/old-failed')?.extractedPayloadJson).toBe(
      '{"checkpoint":"preserve-me"}',
    );
    expect(byUrl.has('https://example.com/active-queued')).toBe(true);
  });

  it('runs a startup housekeeping sweep immediately on start() and stops cleanly', () => {
    const testDb = createTestDatabase('nia-housekeeper-lifecycle-');
    openDbs.push(testDb);

    const nowMs = Date.UTC(2026, 6, 1, 0, 0, 0);
    testDb.db
      .insert(captures)
      .values({
        kind: 'capture',
        rawUrl: 'https://example.com/expired',
        canonicalUrl: 'https://example.com/expired',
        status: 'completed',
        createdAt: nowMs - 45 * DAY_MS,
        updatedAt: nowMs - 45 * DAY_MS,
        completedAt: nowMs - 45 * DAY_MS,
      })
      .run();

    const housekeeper = createCaptureHousekeeper({
      db: testDb.db,
      clock: { now: () => nowMs },
    });

    housekeeper.start();
    try {
      const remaining = testDb.db.select().from(captures).all();
      expect(remaining).toHaveLength(0);
    } finally {
      housekeeper.stop();
    }
  });
});
