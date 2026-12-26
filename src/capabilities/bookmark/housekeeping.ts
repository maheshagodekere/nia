import { and, inArray, isNotNull, sql } from 'drizzle-orm';
import type { NiaDatabase } from '../../db/index.js';
import { captures } from '../../db/schema.js';
import type { Clock } from '../../shell/clock.js';

export const DEFAULT_CAPTURE_RETENTION_DAYS = 30;
export const DEFAULT_HOUSEKEEPING_INTERVAL_MS = 24 * 60 * 60 * 1000;

const MS_PER_DAY = 86_400_000;

export interface PruneExpiredCapturesOptions {
  readonly nowMs: number;
  readonly retentionDays?: number;
}

export interface PruneExpiredCapturesResult {
  readonly deletedCount: number;
  readonly clearedPayloadCount: number;
  readonly cutoffMs: number;
}

/**
 * Prunes `completed` and `dismissed` Captures older than `retentionDays` (default 30 days)
 * and clears any stray `extracted_payload_json` on retained terminal rows.
 * Never prunes `failed`, `queued`, `extracting`, or `summarizing` Captures (ADR-0007).
 */
export function pruneExpiredCaptures(
  db: NiaDatabase,
  options: PruneExpiredCapturesOptions,
): PruneExpiredCapturesResult {
  const retentionDays = options.retentionDays ?? DEFAULT_CAPTURE_RETENTION_DAYS;
  const cutoffMs = options.nowMs - retentionDays * MS_PER_DAY;

  return db.transaction((tx) => {
    const deleted = tx
      .delete(captures)
      .where(
        and(
          inArray(captures.status, ['completed', 'dismissed']),
          sql`COALESCE(${captures.completedAt}, ${captures.updatedAt}) < ${cutoffMs}`,
        ),
      )
      .run();

    const cleared = tx
      .update(captures)
      .set({ extractedPayloadJson: null })
      .where(
        and(
          inArray(captures.status, ['completed', 'dismissed']),
          isNotNull(captures.extractedPayloadJson),
        ),
      )
      .run();

    return {
      deletedCount: Number(deleted.changes),
      clearedPayloadCount: Number(cleared.changes),
      cutoffMs,
    };
  });
}

export interface CaptureHousekeeperOptions {
  readonly db: NiaDatabase;
  readonly clock: Clock;
  readonly retentionDays?: number;
  readonly intervalMs?: number;
}

export interface CaptureHousekeeper {
  runOnce(): PruneExpiredCapturesResult;
  start(): void;
  stop(): void;
}

export function createCaptureHousekeeper(
  options: CaptureHousekeeperOptions,
): CaptureHousekeeper {
  const intervalMs = options.intervalMs ?? DEFAULT_HOUSEKEEPING_INTERVAL_MS;
  let timer: ReturnType<typeof setInterval> | null = null;

  function runOnce(): PruneExpiredCapturesResult {
    return pruneExpiredCaptures(options.db, {
      nowMs: options.clock.now(),
      retentionDays: options.retentionDays,
    });
  }

  return {
    runOnce,
    start() {
      if (timer) return;
      runOnce();
      timer = setInterval(() => {
        runOnce();
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
  };
}
