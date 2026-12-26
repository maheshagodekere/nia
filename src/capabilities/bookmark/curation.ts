import type Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import { syncBookmarksFts } from '../../db/fts.js';
import {
  bookmarks,
  bookmarkTags,
  captures,
  tags,
  type CaptureRow,
} from '../../db/schema.js';
import type { BookmarkDto, BookmarkRepository } from './repository.js';
import { MAX_BOOKMARK_TAGS, normalizeTag } from './tags.js';

function runImmediate<T>(sqlite: Database.Database, fn: () => T): T {
  if (sqlite.inTransaction) return fn();
  return sqlite.transaction(fn).immediate();
}

export function pruneOrphanTags(sqlite: Database.Database): number {
  const result = sqlite
    .prepare(
      `DELETE FROM tags
       WHERE id NOT IN (SELECT DISTINCT tag_id FROM bookmark_tags)`,
    )
    .run();
  return result.changes;
}

export type AddTagResult =
  | { readonly ok: true; readonly bookmark: BookmarkDto; readonly tag: string; readonly added: boolean }
  | { readonly ok: false; readonly code: 'not_found' | 'invalid_tag' | 'max_tags_reached'; readonly message: string };

export function addTagToBookmark(
  repo: BookmarkRepository,
  bookmarkId: number,
  rawTagName: string,
  nowMs: number,
): AddTagResult {
  const { db, sqlite } = repo;

  return runImmediate(sqlite, () => {
    const existingBookmark = repo.getBookmarkById(bookmarkId);
    if (!existingBookmark) {
      return { ok: false, code: 'not_found', message: 'Bookmark not found' };
    }

    const activeNames = repo.listActiveTagNames(300);
    const normalized = normalizeTag(rawTagName, activeNames);
    if (!normalized) {
      return { ok: false, code: 'invalid_tag', message: 'Invalid or filler Tag' };
    }

    if (existingBookmark.tags.some((t) => t.name === normalized)) {
      return { ok: true, bookmark: existingBookmark, tag: normalized, added: false };
    }

    if (existingBookmark.tags.length >= MAX_BOOKMARK_TAGS) {
      return {
        ok: false,
        code: 'max_tags_reached',
        message: `Maximum of ${MAX_BOOKMARK_TAGS} Tags per Bookmark`,
      };
    }

    db.insert(tags)
      .values({ name: normalized, createdAt: nowMs })
      .onConflictDoNothing({ target: tags.name })
      .run();

    const tagRow = db.select().from(tags).where(eq(tags.name, normalized)).get();
    if (!tagRow) {
      return { ok: false, code: 'invalid_tag', message: 'Failed to create Tag' };
    }

    db.insert(bookmarkTags)
      .values({
        bookmarkId,
        tagId: tagRow.id,
        createdAt: nowMs,
      })
      .onConflictDoNothing()
      .run();

    db.update(bookmarks)
      .set({ updatedAt: nowMs })
      .where(eq(bookmarks.id, bookmarkId))
      .run();

    syncBookmarksFts(db, [bookmarkId]);

    const updated = repo.getBookmarkById(bookmarkId)!;
    return { ok: true, bookmark: updated, tag: normalized, added: true };
  });
}

export type RemoveTagResult =
  | { readonly ok: true; readonly bookmark: BookmarkDto; readonly removedTagId: number; readonly prunedOrphans: number }
  | { readonly ok: false; readonly code: 'not_found'; readonly message: string };

export function removeTagFromBookmark(
  repo: BookmarkRepository,
  bookmarkId: number,
  tagId: number,
  nowMs: number,
): RemoveTagResult {
  const { db, sqlite } = repo;

  return runImmediate(sqlite, () => {
    const existingBookmark = repo.getBookmarkById(bookmarkId);
    if (!existingBookmark) {
      return { ok: false, code: 'not_found', message: 'Bookmark not found' };
    }

    db.delete(bookmarkTags)
      .where(and(eq(bookmarkTags.bookmarkId, bookmarkId), eq(bookmarkTags.tagId, tagId)))
      .run();

    const prunedOrphans = pruneOrphanTags(sqlite);

    db.update(bookmarks)
      .set({ updatedAt: nowMs })
      .where(eq(bookmarks.id, bookmarkId))
      .run();

    syncBookmarksFts(db, [bookmarkId]);

    const updated = repo.getBookmarkById(bookmarkId)!;
    return { ok: true, bookmark: updated, removedTagId: tagId, prunedOrphans };
  });
}

export type RenameOrMergeTagResult =
  | {
      readonly ok: true;
      readonly tag: { readonly id: number; readonly name: string };
      readonly previousName: string;
      readonly merged: boolean;
      readonly affectedBookmarkIds: readonly number[];
    }
  | {
      readonly ok: false;
      readonly code: 'not_found' | 'invalid_tag' | 'merge_confirmation_required';
      readonly message: string;
      readonly targetTag?: { readonly id: number; readonly name: string };
    };

export function renameOrMergeTag(
  repo: BookmarkRepository,
  tagId: number,
  rawTargetName: string,
  confirmMerge: boolean,
  nowMs: number,
): RenameOrMergeTagResult {
  const { db, sqlite } = repo;

  return runImmediate(sqlite, () => {
    const sourceTag = db.select().from(tags).where(eq(tags.id, tagId)).get();
    if (!sourceTag) {
      return { ok: false, code: 'not_found', message: 'Tag not found' };
    }

    // Normalize without snapping against self so e.g. #agent -> #agents is permitted
    const normalized = normalizeTag(rawTargetName, []);
    if (!normalized) {
      return { ok: false, code: 'invalid_tag', message: 'Invalid or filler Tag' };
    }

    if (normalized === sourceTag.name) {
      return {
        ok: true,
        tag: { id: sourceTag.id, name: sourceTag.name },
        previousName: sourceTag.name,
        merged: false,
        affectedBookmarkIds: [],
      };
    }

    const affectedRows = sqlite
      .prepare('SELECT bookmark_id AS bookmarkId FROM bookmark_tags WHERE tag_id = ?')
      .all(sourceTag.id) as Array<{ bookmarkId: number }>;
    const affectedBookmarkIds = affectedRows.map((row) => row.bookmarkId);

    const targetTag = db.select().from(tags).where(eq(tags.name, normalized)).get();

    if (targetTag && targetTag.id !== sourceTag.id) {
      if (!confirmMerge) {
        return {
          ok: false,
          code: 'merge_confirmation_required',
          message: `Tag #${targetTag.name} already exists. Confirm merge to combine them.`,
          targetTag: { id: targetTag.id, name: targetTag.name },
        };
      }

      // Atomic merge via INSERT OR IGNORE + delete source Tag (ADR-0007)
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO bookmark_tags (bookmark_id, tag_id, created_at)
           SELECT bookmark_id, ?, ?
           FROM bookmark_tags
           WHERE tag_id = ?`,
        )
        .run(targetTag.id, nowMs, sourceTag.id);

      db.delete(tags).where(eq(tags.id, sourceTag.id)).run();
      pruneOrphanTags(sqlite);

      for (const bmId of affectedBookmarkIds) {
        db.update(bookmarks)
          .set({ updatedAt: nowMs })
          .where(eq(bookmarks.id, bmId))
          .run();
      }
      syncBookmarksFts(db, affectedBookmarkIds);

      return {
        ok: true,
        tag: { id: targetTag.id, name: targetTag.name },
        previousName: sourceTag.name,
        merged: true,
        affectedBookmarkIds,
      };
    }

    db.update(tags)
      .set({ name: normalized })
      .where(eq(tags.id, sourceTag.id))
      .run();

    for (const bmId of affectedBookmarkIds) {
      db.update(bookmarks)
        .set({ updatedAt: nowMs })
        .where(eq(bookmarks.id, bmId))
        .run();
    }
    syncBookmarksFts(db, affectedBookmarkIds);

    return {
      ok: true,
      tag: { id: sourceTag.id, name: normalized },
      previousName: sourceTag.name,
      merged: false,
      affectedBookmarkIds,
    };
  });
}

export type DeleteBookmarkResult =
  | { readonly ok: true; readonly id: number; readonly prunedOrphans: number; readonly hadTags: boolean }
  | { readonly ok: false; readonly code: 'not_found' };

export function deleteBookmarkHard(
  repo: BookmarkRepository,
  bookmarkId: number,
): DeleteBookmarkResult {
  const { db, sqlite } = repo;

  return runImmediate(sqlite, () => {
    const existing = repo.getBookmarkById(bookmarkId);
    if (!existing) {
      return { ok: false, code: 'not_found' };
    }

    const hadTags = existing.tags.length > 0;
    // ON DELETE CASCADE removes bookmark_tags; AFTER DELETE trigger removes bookmarks_fts;
    // ON DELETE SET NULL clears captures.target_bookmark_id.
    db.delete(bookmarks).where(eq(bookmarks.id, bookmarkId)).run();
    const prunedOrphans = pruneOrphanTags(sqlite);

    return { ok: true, id: bookmarkId, prunedOrphans, hadTags };
  });
}

export type EnqueueReextractResult =
  | { readonly ok: true; readonly capture: CaptureRow; readonly alreadyActive: boolean }
  | { readonly ok: false; readonly code: 'not_found' };

export function enqueueReextractCapture(
  repo: BookmarkRepository,
  bookmarkId: number,
  nowMs: number,
): EnqueueReextractResult {
  const { sqlite } = repo;

  return runImmediate(sqlite, () => {
    const bookmark = repo.getBookmarkById(bookmarkId);
    if (!bookmark) {
      return { ok: false, code: 'not_found' };
    }

    const active = repo.findActiveCaptureByCanonicalUrl(bookmark.canonicalUrl);
    if (active) {
      return { ok: true, capture: active, alreadyActive: true };
    }

    const capture = repo.enqueueCapture({
      kind: 'reextract',
      targetBookmarkId: bookmark.id,
      rawUrl: bookmark.rawUrl,
      canonicalUrl: bookmark.canonicalUrl,
      userNote: bookmark.userNote,
      nowMs,
    });

    return { ok: true, capture, alreadyActive: false };
  });
}

export type RetryFailedCaptureResult =
  | { readonly ok: true; readonly capture: CaptureRow }
  | {
      readonly ok: false;
      readonly code: 'not_found' | 'capture_not_failed' | 'capture_already_active';
      readonly message: string;
    };

export function retryFailedCapture(
  repo: BookmarkRepository,
  captureId: number,
  nowMs: number,
): RetryFailedCaptureResult {
  const { db, sqlite } = repo;

  return runImmediate(sqlite, () => {
    const existing = repo.getCaptureById(captureId);
    if (!existing) {
      return { ok: false, code: 'not_found', message: 'Capture not found' };
    }
    if (existing.status !== 'failed') {
      return {
        ok: false,
        code: 'capture_not_failed',
        message: `Capture is in "${existing.status}" state and cannot be retried`,
      };
    }

    const active = repo.findActiveCaptureByCanonicalUrl(existing.canonicalUrl);
    if (active && active.id !== existing.id) {
      return {
        ok: false,
        code: 'capture_already_active',
        message: 'An active Capture already exists for this URL',
      };
    }

    // Preserve extracted_payload_json so worker jumps straight to summarizing without re-scraping
    const updated = db
      .update(captures)
      .set({
        status: 'queued',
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

    return { ok: true, capture: updated! };
  });
}

export type DismissFailedCaptureResult =
  | { readonly ok: true; readonly capture: CaptureRow }
  | { readonly ok: false; readonly code: 'not_found' | 'capture_not_failed'; readonly message: string };

export function dismissFailedCapture(
  repo: BookmarkRepository,
  captureId: number,
  nowMs: number,
): DismissFailedCaptureResult {
  const { db, sqlite } = repo;

  return runImmediate(sqlite, () => {
    const existing = repo.getCaptureById(captureId);
    if (!existing) {
      return { ok: false, code: 'not_found', message: 'Capture not found' };
    }
    if (existing.status !== 'failed') {
      return {
        ok: false,
        code: 'capture_not_failed',
        message: `Capture is in "${existing.status}" state and cannot be dismissed`,
      };
    }

    // Clear transient pre-LLM payload checkpoint immediately on dismissed (ADR-0007)
    const updated = db
      .update(captures)
      .set({
        status: 'dismissed',
        extractedPayloadJson: null,
        workerId: null,
        leaseExpiresAt: null,
        nextRetryAt: null,
        updatedAt: nowMs,
        completedAt: nowMs,
      })
      .where(eq(captures.id, captureId))
      .returning()
      .get();

    return { ok: true, capture: updated! };
  });
}
