import { Hono } from 'hono';
import { systemClock, type Clock } from '../../shell/clock.js';
import type { ShellEventBus } from '../../shell/events.js';
import {
  addTagToBookmark,
  deleteBookmarkHard,
  dismissFailedCapture,
  enqueueReextractCapture,
  removeTagFromBookmark,
  renameOrMergeTag,
  retryFailedCapture,
} from './curation.js';
import {
  listFailedCaptures,
  listTagsWithCounts,
  type BookmarkSortOrder,
  type CompletenessFilter,
  type TagFilterMode,
} from './queries.js';
import type { BookmarkRepository } from './repository.js';

export interface BookmarkRouterOptions {
  readonly repository: BookmarkRepository;
  readonly eventBus?: ShellEventBus;
  readonly clock?: Clock;
  readonly onWakeWorker?: () => void;
}

function parseTagsQuery(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const result: string[] = [];
  for (const val of values) {
    for (const part of val.split(',')) {
      const cleaned = part.trim().toLowerCase().replace(/^#+/, '');
      if (cleaned) result.push(cleaned);
    }
  }
  return [...new Set(result)];
}

function parsePositiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

async function readJsonObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await req.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function createBookmarkRouter(options: BookmarkRouterOptions): Hono {
  const router = new Hono();
  const clock = options.clock ?? systemClock;
  const { repository, eventBus } = options;

  router.get('/', (c) => {
    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    const limit =
      parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
        ? parsedLimit
        : undefined;

    const tagsParam = parseTagsQuery(c.req.queries('tags'));
    const rawMode = c.req.query('mode')?.toLowerCase();
    const mode: TagFilterMode = rawMode === 'or' ? 'or' : 'and';

    const rawCompleteness = c.req.query('completeness')?.toLowerCase();
    const completeness: CompletenessFilter =
      rawCompleteness === 'full' ||
      rawCompleteness === 'partial' ||
      rawCompleteness === 'metadata_only'
        ? rawCompleteness
        : 'all';

    const rawSort = c.req.query('sort')?.toLowerCase();
    const sort: BookmarkSortOrder =
      rawSort === 'oldest' || rawSort === 'title' ? rawSort : 'newest';

    const q = c.req.query('q') ?? undefined;
    const cursor = c.req.query('cursor') ?? undefined;

    const result = repository.listBookmarks({
      tags: tagsParam,
      mode,
      completeness,
      q,
      sort,
      cursor,
      limit,
    });
    return c.json(result, 200);
  });

  // Static sub-routes MUST precede `/:id`
  router.get('/tags', (c) => {
    const tags = listTagsWithCounts(repository.sqlite);
    return c.json({ tags }, 200);
  });

  router.patch('/tags/:tagId', async (c) => {
    const tagId = parsePositiveInt(c.req.param('tagId'));
    if (tagId === null) {
      return c.json({ error: 'invalid_id' }, 400);
    }

    const body = await readJsonObject(c.req.raw);
    const rawName = typeof body?.name === 'string' ? body.name : '';
    const confirmMerge = body?.confirmMerge !== false;

    const result = renameOrMergeTag(repository, tagId, rawName, confirmMerge, clock.now());
    if (!result.ok) {
      if (result.code === 'not_found') {
        return c.json({ error: result.code, message: result.message }, 404);
      }
      if (result.code === 'merge_confirmation_required') {
        return c.json(
          { error: result.code, message: result.message, targetTag: result.targetTag },
          409,
        );
      }
      return c.json({ error: result.code, message: result.message }, 400);
    }

    eventBus?.emit('bookmark:tags_updated', {
      reason: result.merged ? 'tag_merged' : 'tag_renamed',
      tag: result.tag,
      previousName: result.previousName,
      merged: result.merged,
    });

    return c.json(
      {
        tag: result.tag,
        merged: result.merged,
        affectedBookmarkIds: result.affectedBookmarkIds,
      },
      200,
    );
  });

  router.get('/captures/failed', (c) => {
    const captures = listFailedCaptures(repository.sqlite);
    return c.json({ captures }, 200);
  });

  router.post('/captures/:captureId/retry', (c) => {
    const captureId = parsePositiveInt(c.req.param('captureId'));
    if (captureId === null) {
      return c.json({ error: 'invalid_id' }, 400);
    }

    const result = retryFailedCapture(repository, captureId, clock.now());
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : 409;
      return c.json({ error: result.code, message: result.message }, status);
    }

    eventBus?.emit('bookmark:capture_updated', {
      captureId: result.capture.id,
      status: result.capture.status,
      kind: result.capture.kind,
      targetBookmarkId: result.capture.targetBookmarkId,
      canonicalUrl: result.capture.canonicalUrl,
    });
    options.onWakeWorker?.();

    return c.json({ capture: result.capture }, 200);
  });

  router.post('/captures/:captureId/dismiss', (c) => {
    const captureId = parsePositiveInt(c.req.param('captureId'));
    if (captureId === null) {
      return c.json({ error: 'invalid_id' }, 400);
    }

    const result = dismissFailedCapture(repository, captureId, clock.now());
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : 409;
      return c.json({ error: result.code, message: result.message }, status);
    }

    eventBus?.emit('bookmark:capture_updated', {
      captureId: result.capture.id,
      status: result.capture.status,
      kind: result.capture.kind,
      targetBookmarkId: result.capture.targetBookmarkId,
      canonicalUrl: result.capture.canonicalUrl,
    });

    return c.json({ capture: result.capture }, 200);
  });

  router.get('/:id', (c) => {
    const id = parsePositiveInt(c.req.param('id'));
    if (id === null) {
      return c.json({ error: 'invalid_id' }, 400);
    }
    const bookmark = repository.getBookmarkById(id);
    if (!bookmark) {
      return c.json({ error: 'not_found' }, 404);
    }
    return c.json({ bookmark }, 200);
  });

  router.delete('/:id', (c) => {
    const id = parsePositiveInt(c.req.param('id'));
    if (id === null) {
      return c.json({ error: 'invalid_id' }, 400);
    }
    const result = deleteBookmarkHard(repository, id);
    if (!result.ok) {
      return c.json({ error: 'not_found' }, 404);
    }

    eventBus?.emit('bookmark:deleted', { bookmarkId: id });
    if (result.hadTags) {
      eventBus?.emit('bookmark:tags_updated', {
        reason: 'bookmark_deleted',
        bookmarkId: id,
      });
    }

    return c.json({ deleted: true, id }, 200);
  });

  router.post('/:id/reextract', (c) => {
    const id = parsePositiveInt(c.req.param('id'));
    if (id === null) {
      return c.json({ error: 'invalid_id' }, 400);
    }

    const result = enqueueReextractCapture(repository, id, clock.now());
    if (!result.ok) {
      return c.json({ error: 'not_found' }, 404);
    }

    if (!result.alreadyActive) {
      eventBus?.emit('bookmark:capture_updated', {
        captureId: result.capture.id,
        status: result.capture.status,
        kind: result.capture.kind,
        targetBookmarkId: result.capture.targetBookmarkId,
        canonicalUrl: result.capture.canonicalUrl,
      });
      options.onWakeWorker?.();
    }

    return c.json(
      {
        capture: result.capture,
        alreadyActive: result.alreadyActive,
      },
      result.alreadyActive ? 200 : 202,
    );
  });

  router.post('/:id/tags', async (c) => {
    const id = parsePositiveInt(c.req.param('id'));
    if (id === null) {
      return c.json({ error: 'invalid_id' }, 400);
    }

    const body = await readJsonObject(c.req.raw);
    const rawName =
      typeof body?.name === 'string'
        ? body.name
        : typeof body?.tag === 'string'
          ? body.tag
          : '';

    const result = addTagToBookmark(repository, id, rawName, clock.now());
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : 400;
      return c.json({ error: result.code, message: result.message }, status);
    }

    if (result.added) {
      eventBus?.emit('bookmark:updated', { bookmark: result.bookmark });
      eventBus?.emit('bookmark:tags_updated', {
        reason: 'tag_added',
        bookmarkId: id,
        tag: result.tag,
      });
    }

    return c.json(
      {
        bookmark: result.bookmark,
        tag: result.tag,
        added: result.added,
      },
      200,
    );
  });

  router.delete('/:id/tags/:tagId', (c) => {
    const id = parsePositiveInt(c.req.param('id'));
    const tagId = parsePositiveInt(c.req.param('tagId'));
    if (id === null || tagId === null) {
      return c.json({ error: 'invalid_id' }, 400);
    }

    const result = removeTagFromBookmark(repository, id, tagId, clock.now());
    if (!result.ok) {
      return c.json({ error: result.code, message: result.message }, 404);
    }

    eventBus?.emit('bookmark:updated', { bookmark: result.bookmark });
    eventBus?.emit('bookmark:tags_updated', {
      reason: 'tag_removed',
      bookmarkId: id,
      tagId,
    });

    return c.json(
      {
        bookmark: result.bookmark,
        removedTagId: tagId,
      },
      200,
    );
  });

  return router;
}
