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
import type {
  BookmarkPlatform,
  CaptureKind,
  CompletenessReason,
  ExtractionCompleteness,
} from './completeness.js';
import { MAX_BOOKMARK_TAGS } from './tags.js';

export const DEFAULT_CAPTURE_LEASE_MS = 120_000;
export const DEFAULT_CAPTURE_RETENTION_DAYS = 30;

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

export interface RequeueFailedCaptureOptions {
  readonly additionalUserNote?: string | null;
  readonly telegramChatId?: number | null;
  readonly telegramMessageId?: number | null;
  readonly telegramStatusMessageId?: number | null;
  readonly nowMs: number;
}

export interface UpgradeBookmarkFromReextractInput {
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
  readonly newTags: readonly string[];
  readonly nowMs: number;
}

export interface BookmarkRepository {
  enqueueCapture(input: EnqueueCaptureInput): CaptureRow;
  getCaptureById(id: number): CaptureRow | null;
  findActiveCaptureByCanonicalUrl(canonicalUrl: string): CaptureRow | null;
  findFailedCaptureByCanonicalUrl(canonicalUrl: string): CaptureRow | null;
  listFailedCaptures(): CaptureRow[];
  setCaptureStatusMessageId(captureId: number, statusMessageId: number, nowMs: number): void;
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
  findBookmarkByCanonicalUrl(canonicalUrl: string): BookmarkDto | null;
  getBookmarkById(id: number): BookmarkDto | null;
  appendUserNote(bookmarkId: number, note: string, nowMs: number): { bookmark: BookmarkDto; added: boolean };
  listActiveTagNames(limit?: number): string[];
  listBookmarks(options?: { readonly limit?: number }): ListBookmarksResult;
  getCounts(): { readonly bookmarkCount: number; readonly queuedCaptures: number; readonly failedCaptures: number };
  // Capture queue lifecycle, dedup, recovery, sweeping, and Re-extract helpers (Ticket #22)
  findCaptureByReplayKey(chatId: number, messageId: number, canonicalUrl: string): CaptureRow | null;
  mergeActiveCaptureUserNote(
    captureId: number,
    additionalUserNote: string | null,
    nowMs: number,
  ): { capture: CaptureRow | null; added: boolean };
  requeueFailedCapture(captureId: number, options: RequeueFailedCaptureOptions): CaptureRow | null;
  sweepStaleLeases(nowMs: number): number;
  pruneExpiredCaptures(nowMs: number, retentionDays?: number): number;
  markCaptureDismissed(captureId: number, nowMs: number): void;
  completeCaptureNoChange(captureId: number, targetBookmarkId: number | null, nowMs: number): void;
  upgradeBookmarkFromReextract(input: UpgradeBookmarkFromReextractInput): BookmarkDto | null;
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

  return {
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

    setCaptureStatusMessageId(captureId: number, statusMessageId: number, nowMs: number): void {
      db.update(captures)
        .set({
          telegramStatusMessageId: statusMessageId,
          updatedAt: nowMs,
        })
        .where(eq(captures.id, captureId))
        .run();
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

    retryFailedCapture(
      captureId: number,
      nowMs: number,
      additionalUserNote?: string | null,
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
          additionalUserNote ?? null,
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
            workerId: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            errorCode: null,
            errorMessage: null,
            updatedAt: nowMs,
          })
          .where(eq(captures.id, captureId))
          .returning()
          .get();

        return updated ?? null;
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
        const existing = db
          .select()
          .from(bookmarks)
          .where(eq(bookmarks.canonicalUrl, input.canonicalUrl))
          .get();

        let bookmarkId: number;

        if (existing) {
          const { merged } = mergeDistinctUserNote(existing.userNote, input.userNote);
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
              userNote: input.userNote,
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

        const { merged, added } = mergeDistinctUserNote(
          existing.userNote,
          input.additionalUserNote,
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

    listBookmarks(options = {}): ListBookmarksResult {
      const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);

      const rows = db
        .select()
        .from(bookmarks)
        .orderBy(desc(bookmarks.createdAt), desc(bookmarks.id))
        .limit(limit + 1)
        .all();

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = attachTags(pageRows);

      const last = pageRows[pageRows.length - 1];
      const nextCursor = hasMore && last ? `${last.createdAt}:${last.id}` : null;

      const countRows = db
        .select({
          completeness: bookmarks.completeness,
          count: sql<number>`COUNT(*)`,
        })
        .from(bookmarks)
        .groupBy(bookmarks.completeness)
        .all();

      let full = 0;
      let partial = 0;
      let metadataOnly = 0;
      for (const row of countRows) {
        const c = Number(row.count);
        if (row.completeness === 'full') full = c;
        else if (row.completeness === 'partial') partial = c;
        else if (row.completeness === 'metadata_only') metadataOnly = c;
      }
      const all = full + partial + metadataOnly;

      return {
        items,
        nextCursor,
        totalMatching: all,
        completenessCounts: {
          all,
          full,
          partial,
          metadata_only: metadataOnly,
        },
      };
    },

    getCounts() {
      const bookmarkRow = db
        .select({ count: sql<number>`COUNT(*)` })
        .from(bookmarks)
        .get();
      const queuedRow = db
        .select({ count: sql<number>`COUNT(*)` })
        .from(captures)
        .where(inArray(captures.status, ['queued', 'extracting', 'summarizing']))
        .get();
      const failedRow = db
        .select({ count: sql<number>`COUNT(*)` })
        .from(captures)
        .where(eq(captures.status, 'failed'))
        .get();

      return {
        bookmarkCount: Number(bookmarkRow?.count ?? 0),
        queuedCaptures: Number(queuedRow?.count ?? 0),
        failedCaptures: Number(failedRow?.count ?? 0),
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
      return runInImmediateTransaction(() => {
        const existing = db.select().from(captures).where(eq(captures.id, captureId)).get();
        if (!existing || existing.status !== 'failed') {
          return null;
        }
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
    },

    sweepStaleLeases(nowMs: number): number {
      return runInImmediateTransaction(() => {
        const rows = db
          .update(captures)
          .set({
            status: 'queued',
            workerId: null,
            leaseExpiresAt: null,
            updatedAt: nowMs,
          })
          .where(
            and(
              inArray(captures.status, ['extracting', 'summarizing']),
              isNotNull(captures.leaseExpiresAt),
              lte(captures.leaseExpiresAt, nowMs),
            ),
          )
          .returning({ id: captures.id })
          .all();
        return rows.length;
      });
    },

    pruneExpiredCaptures(
      nowMs: number,
      retentionDays: number = DEFAULT_CAPTURE_RETENTION_DAYS,
    ): number {
      return runInImmediateTransaction(() => {
        const cutoffMs = nowMs - retentionDays * 86_400_000;
        const rows = db
          .delete(captures)
          .where(
            and(
              inArray(captures.status, ['completed', 'dismissed']),
              sql`COALESCE(${captures.completedAt}, ${captures.updatedAt}) <= ${cutoffMs}`,
            ),
          )
          .returning({ id: captures.id })
          .all();
        return rows.length;
      });
    },

    markCaptureDismissed(captureId: number, nowMs: number): void {
      runInImmediateTransaction(() => {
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
      });
    },

    completeCaptureNoChange(
      captureId: number,
      targetBookmarkId: number | null,
      nowMs: number,
    ): void {
      runInImmediateTransaction(() => {
        db.update(captures)
          .set({
            status: 'completed',
            targetBookmarkId,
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
      });
    },

    upgradeBookmarkFromReextract(input: UpgradeBookmarkFromReextractInput): BookmarkDto | null {
      return runInImmediateTransaction(() => {
        const existing = getBookmarkByIdInternal(input.targetBookmarkId);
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
          return null;
        }

        // Preserve userNote verbatim; update extracted metadata & summary
        db.update(bookmarks)
          .set({
            resolvedUrl: input.resolvedUrl,
            title: input.title,
            summary: input.summary,
            author: input.author,
            publishedAt: input.publishedAt,
            completeness: input.completeness,
            completenessReason: input.completenessReason,
            extractorUsed: input.extractorUsed,
            updatedAt: input.nowMs,
          })
          .where(eq(bookmarks.id, existing.id))
          .run();

        // Retain existing Tags first, unioning new Tags up to MAX_BOOKMARK_TAGS (ADR-0007)
        const existingTagNames = existing.tags.map((t) => t.name);
        const existingSet = new Set(existingTagNames);
        const slotsLeft = Math.max(0, MAX_BOOKMARK_TAGS - existingTagNames.length);
        const tagsToAdd = input.newTags
          .filter((name) => !existingSet.has(name))
          .slice(0, slotsLeft);

        for (const tagName of tagsToAdd) {
          db.insert(tags)
            .values({ name: tagName, createdAt: input.nowMs })
            .onConflictDoNothing({ target: tags.name })
            .run();
          const tagRow = db.select().from(tags).where(eq(tags.name, tagName)).get();
          if (tagRow) {
            db.insert(bookmarkTags)
              .values({
                bookmarkId: existing.id,
                tagId: tagRow.id,
                createdAt: input.nowMs,
              })
              .onConflictDoNothing()
              .run();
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

        return getBookmarkByIdInternal(existing.id);
      });
    },
  };
}
