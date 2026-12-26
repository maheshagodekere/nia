import type Database from 'better-sqlite3';
import { and, desc, eq, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { syncBookmarksFts } from '../../db/fts.js';
import type { NiaDatabase } from '../../db/index.js';
import {
  bookmarks,
  bookmarkTags,
  captures,
  tags,
  type BookmarkRow,
  type CaptureRow,
} from '../../db/schema.js';
import {
  isCompletenessUpgrade,
  type BookmarkPlatform,
  type CaptureKind,
  type CompletenessReason,
  type ExtractionCompleteness,
} from './completeness.js';
import { queryBookmarks, type ListBookmarksQueryOptions } from './queries.js';
import { MAX_BOOKMARK_TAGS } from './tags.js';

export const DEFAULT_CAPTURE_LEASE_MS = 120_000;

export interface BookmarkTagDto {
  readonly id: number;
  readonly name: string;
}

export interface BookmarkDto {
  readonly id: number;
  readonly canonicalUrl: string;
  readonly rawUrl: string;
  readonly resolvedUrl: string | null;
  readonly domain: string;
  readonly platform: BookmarkPlatform;
  readonly title: string;
  readonly summary: string;
  readonly userNote: string | null;
  readonly author: string | null;
  readonly publishedAt: number | null;
  readonly completeness: ExtractionCompleteness;
  readonly completenessReason: CompletenessReason;
  readonly extractorUsed: string;
  readonly tags: readonly BookmarkTagDto[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CompletenessCounts {
  readonly all: number;
  readonly full: number;
  readonly partial: number;
  readonly metadata_only: number;
}

export interface ListBookmarksResult {
  readonly items: readonly BookmarkDto[];
  readonly nextCursor: string | null;
  readonly totalMatching: number;
  readonly completenessCounts: CompletenessCounts;
}

export interface EnqueueCaptureInput {
  readonly kind: CaptureKind;
  readonly targetBookmarkId?: number | null;
  readonly telegramChatId?: number | null;
  readonly telegramMessageId?: number | null;
  readonly telegramStatusMessageId?: number | null;
  readonly forwardOriginJson?: string | null;
  readonly rawUrl: string;
  readonly canonicalUrl: string;
  readonly userNote?: string | null;
  readonly nowMs: number;
}

export interface CompleteCaptureWithBookmarkInput {
  readonly captureId: number;
  readonly canonicalUrl: string;
  readonly rawUrl: string;
  readonly resolvedUrl: string | null;
  readonly domain: string;
  readonly platform: BookmarkPlatform;
  readonly title: string;
  readonly summary: string;
  readonly userNote: string | null;
  readonly author: string | null;
  readonly publishedAt: number | null;
  readonly completeness: ExtractionCompleteness;
  readonly completenessReason: CompletenessReason;
  readonly extractorUsed: string;
  readonly tags: readonly string[];
  readonly nowMs: number;
}

export interface CompleteCaptureWithExistingBookmarkInput {
  readonly captureId: number;
  readonly existingBookmarkId: number;
  readonly additionalUserNote: string | null;
  readonly nowMs: number;
}

export interface EnqueueReextractOptions {
  readonly telegramChatId?: number | null;
  readonly telegramMessageId?: number | null;
  readonly telegramStatusMessageId?: number | null;
  readonly nowMs: number;
}

export interface RequeueFailedCaptureOptions {
  readonly additionalUserNote?: string | null;
  readonly telegramChatId?: number | null;
  readonly telegramMessageId?: number | null;
  readonly telegramStatusMessageId?: number | null;
  readonly nowMs: number;
}

export interface CompleteReextractWithBookmarkInput {
  readonly captureId: number;
  readonly targetBookmarkId: number;
  readonly resolvedUrl: string | null;
  readonly title: string;
  readonly summary: string;
  readonly author: string | null;
  readonly publishedAt: number | null;
  readonly completeness: ExtractionCompleteness;
  readonly completenessReason: CompletenessReason;
  readonly extractorUsed: string;
  readonly tags: readonly string[];
  readonly nowMs: number;
}

export type CompleteReextractResult =
  | { readonly kind: 'upgraded'; readonly bookmark: BookmarkDto }
  | { readonly kind: 'unchanged'; readonly bookmark: BookmarkDto }
  | { readonly kind: 'dismissed' };
export interface BookmarkStatusMetrics {
  readonly totalBookmarks: number;
  readonly bookmarkCount: number;
  readonly captures: {
    readonly queued: number;
    readonly extracting: number;
    readonly summarizing: number;
    readonly failed: number;
  };
  readonly queuedCaptures: number;
  readonly failedCaptures: number;
  readonly lastLlmError: {
    readonly code: string;
    readonly message: string;
    readonly at: number;
  } | null;
}

export interface BookmarkRepository {
  readonly db: NiaDatabase;
  readonly sqlite: Database.Database;
  enqueueCapture(input: EnqueueCaptureInput): CaptureRow;
  enqueueReextract(bookmarkId: number, options: EnqueueReextractOptions): CaptureRow | null;
  getCaptureById(id: number): CaptureRow | null;
  findActiveCaptureByCanonicalUrl(canonicalUrl: string): CaptureRow | null;
  findFailedCaptureByCanonicalUrl(canonicalUrl: string): CaptureRow | null;
  listFailedCaptures(): CaptureRow[];
  setCaptureStatusMessageId(
    captureId: number,
    statusMessageId: number,
    nowMs: number,
  ): CaptureRow | null;
  claimNextCapture(workerId: string, nowMs: number, leaseDurationMs?: number): CaptureRow | null;
  renewCaptureLease(
    captureId: number,
    workerId: string,
    leaseExpiresAt: number,
    nowMs: number,
  ): void;
  markCaptureSummarizing(captureId: number, extractedPayloadJson: string, nowMs: number): void;
  markCaptureFailed(
    captureId: number,
    errorCode: string,
    errorMessage: string,
    nowMs: number,
  ): void;
  markCaptureDismissed(captureId: number, nowMs: number): void;
  retryFailedCapture(
    captureId: number,
    nowMs: number,
    additionalUserNote?: string | null,
  ): CaptureRow | null;
  dismissFailedCapture(captureId: number, nowMs: number): CaptureRow | null;
  recoverInterruptedCaptures(nowMs: number): number;
  recoverStaleLeases(nowMs: number): number;
  completeCaptureWithBookmark(input: CompleteCaptureWithBookmarkInput): BookmarkDto;
  completeCaptureWithExistingBookmark(
    input: CompleteCaptureWithExistingBookmarkInput,
  ): BookmarkDto;
  completeReextractUnchanged(
    captureId: number,
    targetBookmarkId: number,
    nowMs: number,
  ): CompleteReextractResult;
  completeReextractWithBookmark(
    input: CompleteReextractWithBookmarkInput,
  ): CompleteReextractResult;
  findBookmarkByCanonicalUrl(canonicalUrl: string): BookmarkDto | null;
  getBookmarkById(id: number): BookmarkDto | null;
  appendUserNote(bookmarkId: number, note: string, nowMs: number): { bookmark: BookmarkDto; added: boolean };
  listActiveTagNames(limit?: number): string[];
  listBookmarks(options?: ListBookmarksQueryOptions): ListBookmarksResult;
  getCounts(): { readonly bookmarkCount: number; readonly queuedCaptures: number; readonly failedCaptures: number };
  getStatusMetrics(): BookmarkStatusMetrics;
  findCaptureByReplayKey(chatId: number, messageId: number, canonicalUrl: string): CaptureRow | null;
  mergeActiveCaptureUserNote(
    captureId: number,
    additionalUserNote: string | null,
    nowMs: number,
  ): { capture: CaptureRow | null; added: boolean };
  requeueFailedCapture(captureId: number, options: RequeueFailedCaptureOptions): CaptureRow | null;
}

function mergeDistinctUserNote(
  existingNote: string | null,
  incomingNote: string | null,
): { merged: string | null; added: boolean } {
  const incoming = incomingNote?.trim() || null;
  if (!incoming) return { merged: existingNote, added: false };
  const existing = existingNote?.trim() || null;
  if (!existing) return { merged: incoming, added: true };
  if (existing === incoming || existing.split('\n\n').includes(incoming)) {
    return { merged: existing, added: false };
  }
  return { merged: `${existing}\n\n${incoming}`, added: true };
}

export function createBookmarkRepository(
  db: NiaDatabase,
  sqlite: Database.Database,
): BookmarkRepository {
  function attachTags(rows: readonly BookmarkRow[]): BookmarkDto[] {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const joined = db
      .select({
        bookmarkId: bookmarkTags.bookmarkId,
        tagId: tags.id,
        tagName: tags.name,
      })
      .from(bookmarkTags)
      .innerJoin(tags, eq(bookmarkTags.tagId, tags.id))
      .where(inArray(bookmarkTags.bookmarkId, ids))
      .all();

    const byBookmark = new Map<number, BookmarkTagDto[]>();
    for (const row of joined) {
      const list = byBookmark.get(row.bookmarkId) ?? [];
      list.push({ id: row.tagId, name: row.tagName });
      byBookmark.set(row.bookmarkId, list);
    }

    return rows.map((row) => ({
      id: row.id,
      canonicalUrl: row.canonicalUrl,
      rawUrl: row.rawUrl,
      resolvedUrl: row.resolvedUrl,
      domain: row.domain,
      platform: row.platform,
      title: row.title,
      summary: row.summary,
      userNote: row.userNote,
      author: row.author,
      publishedAt: row.publishedAt,
      completeness: row.completeness,
      completenessReason: row.completenessReason,
      extractorUsed: row.extractorUsed,
      tags: (byBookmark.get(row.id) ?? []).sort((a, b) => a.name.localeCompare(b.name)),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  function runInImmediateTransaction<T>(fn: () => T): T {
    if (sqlite.inTransaction) {
      return fn();
    }
    return sqlite.transaction(fn).immediate();
  }

  function getBookmarkByIdInternal(id: number): BookmarkDto | null {
    const row = db.select().from(bookmarks).where(eq(bookmarks.id, id)).get();
    if (!row) return null;
    return attachTags([row])[0] ?? null;
  }

  function requeueFailedCaptureInternal(
    captureId: number,
    options: RequeueFailedCaptureOptions,
  ): CaptureRow | null {
    return runInImmediateTransaction(() => {
      const existing = db
        .select()
        .from(captures)
        .where(and(eq(captures.id, captureId), eq(captures.status, 'failed')))
        .get();
      if (!existing) return null;

      // Guard against partial unique index collision if another active capture already exists for this URL
      const activeConflict = db
        .select({ id: captures.id })
        .from(captures)
        .where(
          and(
            eq(captures.canonicalUrl, existing.canonicalUrl),
            inArray(captures.status, ['queued', 'extracting', 'summarizing']),
          ),
        )
        .get();
      if (activeConflict) return null;

      const { merged, added } = mergeDistinctUserNote(
        existing.userNote,
        options.additionalUserNote ?? null,
      );

      let updatedPayloadJson = existing.extractedPayloadJson;
      if (added && updatedPayloadJson) {
        try {
          const parsed = JSON.parse(updatedPayloadJson) as Record<string, unknown>;
          parsed.userNote = merged;
          updatedPayloadJson = JSON.stringify(parsed);
        } catch {
          // Preserve raw checkpoint if unparseable
        }
      }

      const updated = db
        .update(captures)
        .set({
          status: 'queued',
          userNote: merged,
          extractedPayloadJson: updatedPayloadJson,
          telegramChatId:
            options.telegramChatId !== undefined
              ? options.telegramChatId
              : existing.telegramChatId,
          telegramMessageId:
            options.telegramMessageId !== undefined
              ? options.telegramMessageId
              : existing.telegramMessageId,
          telegramStatusMessageId:
            options.telegramStatusMessageId !== undefined
              ? options.telegramStatusMessageId
              : existing.telegramStatusMessageId,
          workerId: null,
          leaseExpiresAt: null,
          nextRetryAt: null,
          errorCode: null,
          errorMessage: null,
          updatedAt: options.nowMs,
        })
        .where(eq(captures.id, captureId))
        .returning()
        .get();

      return updated ?? null;
    });
  }

  return {
    db,
    sqlite,
    enqueueCapture(input: EnqueueCaptureInput): CaptureRow {
      return runInImmediateTransaction(() => {
        const inserted = db
          .insert(captures)
          .values({
            kind: input.kind,
            targetBookmarkId: input.targetBookmarkId ?? null,
            telegramChatId: input.telegramChatId ?? null,
            telegramMessageId: input.telegramMessageId ?? null,
            telegramStatusMessageId: input.telegramStatusMessageId ?? null,
            forwardOriginJson: input.forwardOriginJson ?? null,
            rawUrl: input.rawUrl,
            canonicalUrl: input.canonicalUrl,
            userNote: input.userNote?.trim() ? input.userNote.trim() : null,
            status: 'queued',
            workerId: null,
            leaseExpiresAt: null,
            attemptCount: 0,
            nextRetryAt: null,
            errorCode: null,
            errorMessage: null,
            extractedPayloadJson: null,
            createdAt: input.nowMs,
            updatedAt: input.nowMs,
            completedAt: null,
          })
          .returning()
          .get();

        return inserted;
      });
    },

    enqueueReextract(bookmarkId: number, options: EnqueueReextractOptions): CaptureRow | null {
      return runInImmediateTransaction(() => {
        const target = db.select().from(bookmarks).where(eq(bookmarks.id, bookmarkId)).get();
        if (!target) return null;

        const existingActive = db
          .select()
          .from(captures)
          .where(
            and(
              eq(captures.canonicalUrl, target.canonicalUrl),
              inArray(captures.status, ['queued', 'extracting', 'summarizing']),
            ),
          )
          .get();
        if (existingActive) {
          return existingActive;
        }

        return db
          .insert(captures)
          .values({
            kind: 'reextract',
            targetBookmarkId: target.id,
            telegramChatId: options.telegramChatId ?? null,
            telegramMessageId: options.telegramMessageId ?? null,
            telegramStatusMessageId: options.telegramStatusMessageId ?? null,
            forwardOriginJson: null,
            rawUrl: target.rawUrl,
            canonicalUrl: target.canonicalUrl,
            userNote: target.userNote,
            status: 'queued',
            workerId: null,
            leaseExpiresAt: null,
            attemptCount: 0,
            nextRetryAt: null,
            errorCode: null,
            errorMessage: null,
            extractedPayloadJson: null,
            createdAt: options.nowMs,
            updatedAt: options.nowMs,
            completedAt: null,
          })
          .returning()
          .get();
      });
    },

    getCaptureById(id: number): CaptureRow | null {
      return db.select().from(captures).where(eq(captures.id, id)).get() ?? null;
    },

    findActiveCaptureByCanonicalUrl(canonicalUrl: string): CaptureRow | null {
      return (
        db
          .select()
          .from(captures)
          .where(
            and(
              eq(captures.canonicalUrl, canonicalUrl),
              inArray(captures.status, ['queued', 'extracting', 'summarizing']),
            ),
          )
          .get() ?? null
      );
    },

    findFailedCaptureByCanonicalUrl(canonicalUrl: string): CaptureRow | null {
      return (
        db
          .select()
          .from(captures)
          .where(
            and(
              eq(captures.canonicalUrl, canonicalUrl),
              eq(captures.status, 'failed'),
            ),
          )
          .orderBy(desc(captures.updatedAt), desc(captures.id))
          .limit(1)
          .get() ?? null
      );
    },

    listFailedCaptures(): CaptureRow[] {
      return db
        .select()
        .from(captures)
        .where(eq(captures.status, 'failed'))
        .orderBy(desc(captures.updatedAt), desc(captures.id))
        .all();
    },

    setCaptureStatusMessageId(
      captureId: number,
      statusMessageId: number,
      nowMs: number,
    ): CaptureRow | null {
      return runInImmediateTransaction(() => {
        const updated = db
          .update(captures)
          .set({
            telegramStatusMessageId: statusMessageId,
            updatedAt: nowMs,
          })
          .where(eq(captures.id, captureId))
          .returning()
          .get();
        return updated ?? null;
      });
    },

    claimNextCapture(
      workerId: string,
      nowMs: number,
      leaseDurationMs: number = DEFAULT_CAPTURE_LEASE_MS,
    ): CaptureRow | null {
      return runInImmediateTransaction(() => {
        const candidate = db
          .select()
          .from(captures)
          .where(
            and(
              eq(captures.status, 'queued'),
              or(isNull(captures.nextRetryAt), lte(captures.nextRetryAt, nowMs)),
            ),
          )
          .orderBy(captures.createdAt, captures.id)
          .limit(1)
          .get();

        if (!candidate) return null;

        // Jump straight to summarizing if pre-LLM payload checkpoint already exists (ADR-0007)
        const nextStatus = candidate.extractedPayloadJson ? 'summarizing' : 'extracting';
        const claimed = db
          .update(captures)
          .set({
            status: nextStatus,
            workerId,
            leaseExpiresAt: nowMs + leaseDurationMs,
            attemptCount: candidate.attemptCount + 1,
            updatedAt: nowMs,
          })
          .where(eq(captures.id, candidate.id))
          .returning()
          .get();

        return claimed ?? null;
      });
    },

    renewCaptureLease(
      captureId: number,
      workerId: string,
      leaseExpiresAt: number,
      nowMs: number,
    ): void {
      runInImmediateTransaction(() => {
        db.update(captures)
          .set({
            leaseExpiresAt,
            updatedAt: nowMs,
          })
          .where(and(eq(captures.id, captureId), eq(captures.workerId, workerId)))
          .run();
      });
    },

    markCaptureSummarizing(captureId: number, extractedPayloadJson: string, nowMs: number): void {
      runInImmediateTransaction(() => {
        db.update(captures)
          .set({
            status: 'summarizing',
            extractedPayloadJson,
            updatedAt: nowMs,
          })
          .where(eq(captures.id, captureId))
          .run();
      });
    },

    markCaptureFailed(
      captureId: number,
      errorCode: string,
      errorMessage: string,
      nowMs: number,
    ): void {
      runInImmediateTransaction(() => {
        db.update(captures)
          .set({
            status: 'failed',
            workerId: null,
            leaseExpiresAt: null,
            errorCode,
            errorMessage,
            updatedAt: nowMs,
          })
          .where(eq(captures.id, captureId))
          .run();
      });
    },

    markCaptureDismissed(captureId: number, nowMs: number): void {
      runInImmediateTransaction(() => {
        db.update(captures)
          .set({
            status: 'dismissed',
            workerId: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            extractedPayloadJson: null,
            updatedAt: nowMs,
            completedAt: nowMs,
          })
          .where(eq(captures.id, captureId))
          .run();
      });
    },

    retryFailedCapture(
      captureId: number,
      nowMs: number,
      additionalUserNote?: string | null,
    ): CaptureRow | null {
      return requeueFailedCaptureInternal(captureId, {
        nowMs,
        additionalUserNote,
      });
    },

    dismissFailedCapture(captureId: number, nowMs: number): CaptureRow | null {
      return runInImmediateTransaction(() => {
        const existing = db
          .select()
          .from(captures)
          .where(and(eq(captures.id, captureId), eq(captures.status, 'failed')))
          .get();

        if (!existing) return null;

        const updated = db
          .update(captures)
          .set({
            status: 'dismissed',
            workerId: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            extractedPayloadJson: null,
            updatedAt: nowMs,
            completedAt: nowMs,
          })
          .where(eq(captures.id, captureId))
          .returning()
          .get();

        return updated ?? null;
      });
    },

    recoverInterruptedCaptures(nowMs: number): number {
      return runInImmediateTransaction(() => {
        const result = db
          .update(captures)
          .set({
            status: 'queued',
            workerId: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            updatedAt: nowMs,
          })
          .where(inArray(captures.status, ['extracting', 'summarizing']))
          .run();

        return result.changes;
      });
    },

    recoverStaleLeases(nowMs: number): number {
      return runInImmediateTransaction(() => {
        const result = db
          .update(captures)
          .set({
            status: 'queued',
            workerId: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            updatedAt: nowMs,
          })
          .where(
            and(
              inArray(captures.status, ['extracting', 'summarizing']),
              isNotNull(captures.leaseExpiresAt),
              lte(captures.leaseExpiresAt, nowMs),
            ),
          )
          .run();

        return result.changes;
      });
    },

    completeCaptureWithBookmark(input: CompleteCaptureWithBookmarkInput): BookmarkDto {
      return runInImmediateTransaction(() => {
        const currentCapture = db
          .select({ userNote: captures.userNote })
          .from(captures)
          .where(eq(captures.id, input.captureId))
          .get();
        const effectiveUserNote = mergeDistinctUserNote(
          input.userNote,
          currentCapture?.userNote ?? null,
        ).merged;

        const existing = db
          .select()
          .from(bookmarks)
          .where(eq(bookmarks.canonicalUrl, input.canonicalUrl))
          .get();

        let bookmarkId: number;

        if (existing) {
          const { merged } = mergeDistinctUserNote(existing.userNote, effectiveUserNote);
          db.update(bookmarks)
            .set({
              userNote: merged,
              updatedAt: input.nowMs,
            })
            .where(eq(bookmarks.id, existing.id))
            .run();
          bookmarkId = existing.id;
        } else {
          const inserted = db
            .insert(bookmarks)
            .values({
              canonicalUrl: input.canonicalUrl,
              rawUrl: input.rawUrl,
              resolvedUrl: input.resolvedUrl,
              domain: input.domain,
              platform: input.platform,
              title: input.title,
              summary: input.summary,
              userNote: effectiveUserNote,
              author: input.author,
              publishedAt: input.publishedAt,
              completeness: input.completeness,
              completenessReason: input.completenessReason,
              extractorUsed: input.extractorUsed,
              createdAt: input.nowMs,
              updatedAt: input.nowMs,
            })
            .returning()
            .get();

          bookmarkId = inserted.id;

          for (const tagName of input.tags) {
            db.insert(tags)
              .values({ name: tagName, createdAt: input.nowMs })
              .onConflictDoNothing({ target: tags.name })
              .run();

            const tagRow = db.select().from(tags).where(eq(tags.name, tagName)).get();
            if (tagRow) {
              db.insert(bookmarkTags)
                .values({
                  bookmarkId,
                  tagId: tagRow.id,
                  createdAt: input.nowMs,
                })
                .onConflictDoNothing()
                .run();
            }
          }
        }

        syncBookmarksFts(db, [bookmarkId]);

        db.update(captures)
          .set({
            status: 'completed',
            targetBookmarkId: bookmarkId,
            workerId: null,
            leaseExpiresAt: null,
            extractedPayloadJson: null,
            errorCode: null,
            errorMessage: null,
            updatedAt: input.nowMs,
            completedAt: input.nowMs,
          })
          .where(eq(captures.id, input.captureId))
          .run();

        const saved = getBookmarkByIdInternal(bookmarkId);
        if (!saved) {
          throw new Error(`Bookmark ${bookmarkId} missing immediately after commit`);
        }
        return saved;
      });
    },

    completeCaptureWithExistingBookmark(
      input: CompleteCaptureWithExistingBookmarkInput,
    ): BookmarkDto {
      return runInImmediateTransaction(() => {
        const existing = db
          .select()
          .from(bookmarks)
          .where(eq(bookmarks.id, input.existingBookmarkId))
          .get();
        if (!existing) {
          throw new Error(`Bookmark ${input.existingBookmarkId} not found`);
        }

        const currentCapture = db
          .select({ userNote: captures.userNote })
          .from(captures)
          .where(eq(captures.id, input.captureId))
          .get();
        const combinedAdditional = mergeDistinctUserNote(
          input.additionalUserNote,
          currentCapture?.userNote ?? null,
        ).merged;

        const { merged, added } = mergeDistinctUserNote(
          existing.userNote,
          combinedAdditional,
        );
        if (added) {
          db.update(bookmarks)
            .set({ userNote: merged, updatedAt: input.nowMs })
            .where(eq(bookmarks.id, existing.id))
            .run();
          syncBookmarksFts(db, [existing.id]);
        }

        db.update(captures)
          .set({
            status: 'completed',
            targetBookmarkId: existing.id,
            workerId: null,
            leaseExpiresAt: null,
            extractedPayloadJson: null,
            updatedAt: input.nowMs,
            completedAt: input.nowMs,
          })
          .where(eq(captures.id, input.captureId))
          .run();

        return getBookmarkByIdInternal(existing.id)!;
      });
    },

    completeReextractUnchanged(
      captureId: number,
      targetBookmarkId: number,
      nowMs: number,
    ): CompleteReextractResult {
      return runInImmediateTransaction(() => {
        const existing = db
          .select()
          .from(bookmarks)
          .where(eq(bookmarks.id, targetBookmarkId))
          .get();
        if (!existing) {
          db.update(captures)
            .set({
              status: 'dismissed',
              workerId: null,
              leaseExpiresAt: null,
              extractedPayloadJson: null,
              updatedAt: nowMs,
              completedAt: nowMs,
            })
            .where(eq(captures.id, captureId))
            .run();
          return { kind: 'dismissed' };
        }

        db.update(captures)
          .set({
            status: 'completed',
            targetBookmarkId: existing.id,
            workerId: null,
            leaseExpiresAt: null,
            extractedPayloadJson: null,
            errorCode: null,
            errorMessage: null,
            updatedAt: nowMs,
            completedAt: nowMs,
          })
          .where(eq(captures.id, captureId))
          .run();

        return { kind: 'unchanged', bookmark: getBookmarkByIdInternal(existing.id)! };
      });
    },

    completeReextractWithBookmark(
      input: CompleteReextractWithBookmarkInput,
    ): CompleteReextractResult {
      return runInImmediateTransaction(() => {
        const existing = db
          .select()
          .from(bookmarks)
          .where(eq(bookmarks.id, input.targetBookmarkId))
          .get();
        if (!existing) {
          db.update(captures)
            .set({
              status: 'dismissed',
              workerId: null,
              leaseExpiresAt: null,
              extractedPayloadJson: null,
              updatedAt: input.nowMs,
              completedAt: input.nowMs,
            })
            .where(eq(captures.id, input.captureId))
            .run();
          return { kind: 'dismissed' };
        }

        // Strict non-downgrading invariant: full (3) > partial (2) > metadata_only (1)
        if (!isCompletenessUpgrade(existing.completeness, input.completeness)) {
          db.update(captures)
            .set({
              status: 'completed',
              targetBookmarkId: existing.id,
              workerId: null,
              leaseExpiresAt: null,
              extractedPayloadJson: null,
              errorCode: null,
              errorMessage: null,
              updatedAt: input.nowMs,
              completedAt: input.nowMs,
            })
            .where(eq(captures.id, input.captureId))
            .run();
          return { kind: 'unchanged', bookmark: getBookmarkByIdInternal(existing.id)! };
        }

        // Upgrade extracted metadata + summary while ALWAYS preserving user_note verbatim
        db.update(bookmarks)
          .set({
            resolvedUrl: input.resolvedUrl ?? existing.resolvedUrl,
            title: input.title,
            summary: input.summary,
            author: input.author ?? existing.author,
            publishedAt: input.publishedAt ?? existing.publishedAt,
            completeness: input.completeness,
            completenessReason: input.completenessReason,
            extractorUsed: input.extractorUsed,
            updatedAt: input.nowMs,
          })
          .where(eq(bookmarks.id, existing.id))
          .run();

        // Union existing Tags FIRST + newly generated Tags, capped at MAX_BOOKMARK_TAGS (5)
        const existingTagRows = db
          .select({ name: tags.name })
          .from(bookmarkTags)
          .innerJoin(tags, eq(bookmarkTags.tagId, tags.id))
          .where(eq(bookmarkTags.bookmarkId, existing.id))
          .all();
        const attachedNames = new Set(existingTagRows.map((r) => r.name));

        for (const candidateTag of input.tags) {
          if (attachedNames.size >= MAX_BOOKMARK_TAGS) break;
          if (attachedNames.has(candidateTag)) continue;

          db.insert(tags)
            .values({ name: candidateTag, createdAt: input.nowMs })
            .onConflictDoNothing({ target: tags.name })
            .run();

          const tagRow = db.select().from(tags).where(eq(tags.name, candidateTag)).get();
          if (tagRow) {
            db.insert(bookmarkTags)
              .values({
                bookmarkId: existing.id,
                tagId: tagRow.id,
                createdAt: input.nowMs,
              })
              .onConflictDoNothing()
              .run();
            attachedNames.add(candidateTag);
          }
        }

        syncBookmarksFts(db, [existing.id]);

        db.update(captures)
          .set({
            status: 'completed',
            targetBookmarkId: existing.id,
            workerId: null,
            leaseExpiresAt: null,
            extractedPayloadJson: null,
            errorCode: null,
            errorMessage: null,
            updatedAt: input.nowMs,
            completedAt: input.nowMs,
          })
          .where(eq(captures.id, input.captureId))
          .run();

        return { kind: 'upgraded', bookmark: getBookmarkByIdInternal(existing.id)! };
      });
    },

    findBookmarkByCanonicalUrl(canonicalUrl: string): BookmarkDto | null {
      const row = db
        .select()
        .from(bookmarks)
        .where(eq(bookmarks.canonicalUrl, canonicalUrl))
        .get();
      if (!row) return null;
      return attachTags([row])[0] ?? null;
    },

    getBookmarkById(id: number): BookmarkDto | null {
      return getBookmarkByIdInternal(id);
    },

    appendUserNote(
      bookmarkId: number,
      note: string,
      nowMs: number,
    ): { bookmark: BookmarkDto; added: boolean } {
      return runInImmediateTransaction(() => {
        const existing = db.select().from(bookmarks).where(eq(bookmarks.id, bookmarkId)).get();
        if (!existing) {
          throw new Error(`Bookmark ${bookmarkId} not found`);
        }
        const { merged, added } = mergeDistinctUserNote(existing.userNote, note);
        if (added) {
          db.update(bookmarks)
            .set({ userNote: merged, updatedAt: nowMs })
            .where(eq(bookmarks.id, bookmarkId))
            .run();
          syncBookmarksFts(db, [bookmarkId]);
        }
        return { bookmark: getBookmarkByIdInternal(bookmarkId)!, added };
      });
    },

    listActiveTagNames(limit = 300): string[] {
      const rows = db
        .select({
          name: tags.name,
          count: sql<number>`COUNT(${bookmarkTags.bookmarkId})`,
        })
        .from(tags)
        .innerJoin(bookmarkTags, eq(tags.id, bookmarkTags.tagId))
        .groupBy(tags.id)
        .orderBy(desc(sql`COUNT(${bookmarkTags.bookmarkId})`), tags.name)
        .limit(limit)
        .all();

      return rows.map((row) => row.name);
    },

    listBookmarks(options: ListBookmarksQueryOptions = {}): ListBookmarksResult {
      return queryBookmarks(sqlite, options);
    },

    getCounts() {
      const metrics = this.getStatusMetrics();
      return {
        bookmarkCount: metrics.bookmarkCount,
        queuedCaptures: metrics.queuedCaptures,
        failedCaptures: metrics.failedCaptures,
      };
    },

    getStatusMetrics(): BookmarkStatusMetrics {
      const bookmarkRow = db
        .select({ count: sql<number>`COUNT(*)` })
        .from(bookmarks)
        .get();
      const statusRows = db
        .select({
          status: captures.status,
          count: sql<number>`COUNT(*)`,
        })
        .from(captures)
        .where(inArray(captures.status, ['queued', 'extracting', 'summarizing', 'failed']))
        .groupBy(captures.status)
        .all();

      const byStatus: Record<string, number> = {};
      for (const row of statusRows) {
        byStatus[row.status] = Number(row.count ?? 0);
      }

      const queued = byStatus.queued ?? 0;
      const extracting = byStatus.extracting ?? 0;
      const summarizing = byStatus.summarizing ?? 0;
      const failed = byStatus.failed ?? 0;
      const totalBookmarks = Number(bookmarkRow?.count ?? 0);

      const latestFailed = db
        .select({
          errorCode: captures.errorCode,
          errorMessage: captures.errorMessage,
          updatedAt: captures.updatedAt,
        })
        .from(captures)
        .where(and(eq(captures.status, 'failed'), isNotNull(captures.errorCode)))
        .orderBy(desc(captures.updatedAt), desc(captures.id))
        .limit(1)
        .get();

      return {
        totalBookmarks,
        bookmarkCount: totalBookmarks,
        captures: {
          queued,
          extracting,
          summarizing,
          failed,
        },
        queuedCaptures: queued + extracting + summarizing,
        failedCaptures: failed,
        lastLlmError:
          latestFailed && latestFailed.errorCode
            ? {
                code: latestFailed.errorCode,
                message: latestFailed.errorMessage ?? latestFailed.errorCode,
                at: latestFailed.updatedAt,
              }
            : null,
      };
    },

    findCaptureByReplayKey(
      chatId: number,
      messageId: number,
      canonicalUrl: string,
    ): CaptureRow | null {
      return (
        db
          .select()
          .from(captures)
          .where(
            and(
              eq(captures.telegramChatId, chatId),
              eq(captures.telegramMessageId, messageId),
              eq(captures.canonicalUrl, canonicalUrl),
            ),
          )
          .get() ?? null
      );
    },

    mergeActiveCaptureUserNote(
      captureId: number,
      additionalUserNote: string | null,
      nowMs: number,
    ): { capture: CaptureRow | null; added: boolean } {
      return runInImmediateTransaction(() => {
        const existing = db.select().from(captures).where(eq(captures.id, captureId)).get();
        if (!existing) return { capture: null, added: false };
        const { merged, added } = mergeDistinctUserNote(existing.userNote, additionalUserNote);
        if (!added) {
          return { capture: existing, added: false };
        }
        const updated = db
          .update(captures)
          .set({ userNote: merged, updatedAt: nowMs })
          .where(eq(captures.id, captureId))
          .returning()
          .get();
        return { capture: updated ?? existing, added: true };
      });
    },

    requeueFailedCapture(
      captureId: number,
      options: RequeueFailedCaptureOptions,
    ): CaptureRow | null {
      return requeueFailedCaptureInternal(captureId, options);
    },
  };
}
