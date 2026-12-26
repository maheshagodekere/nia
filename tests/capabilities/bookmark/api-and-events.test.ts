import { afterEach, describe, expect, it } from 'vitest';
import { createBookmarkRepository } from '../../../src/capabilities/bookmark/repository.js';
import { createBookmarkRouter } from '../../../src/capabilities/bookmark/router.js';
import type { Capability } from '../../../src/shell/capability.js';
import { createShellEventBus } from '../../../src/shell/events.js';
import { createShellApp } from '../../../src/shell/http.js';
import { createTestDatabase, type TestDatabase } from '../../helpers/test-db.js';

describe('Bookmark HTTP API and Shell /api/events SSE stream', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupDb(): TestDatabase {
    const testDb = createTestDatabase('nia-api-');
    cleanups.push(() => testDb.cleanup());
    return testDb;
  }

  it('returns persisted Bookmarks with Tags, summary, userNote, and Extraction Completeness from GET /api/bookmarks', async () => {
    const testDb = setupDb();
    const repo = createBookmarkRepository(testDb.db, testDb.sqlite);

    const capture = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/sqlite-wal?utm_source=test',
      canonicalUrl: 'https://example.com/sqlite-wal',
      userNote: 'Remember WAL pragmas',
      nowMs: 1_700_000_000_000,
    });

    const saved = repo.completeCaptureWithBookmark({
      captureId: capture.id,
      canonicalUrl: 'https://example.com/sqlite-wal',
      rawUrl: 'https://example.com/sqlite-wal?utm_source=test',
      resolvedUrl: null,
      domain: 'example.com',
      platform: 'web',
      title: 'SQLite WAL Guide',
      summary: 'Explains WAL mode and busy_timeout.',
      userNote: 'Remember WAL pragmas',
      author: 'Ada Lovelace',
      publishedAt: null,
      completeness: 'full',
      completenessReason: null,
      extractorUsed: 'stage2:http+defuddle',
      tags: ['sqlite', 'databases'],
      nowMs: 1_700_000_005_000,
    });

    const capability: Capability = {
      metadata: {
        id: 'bookmarks',
        name: 'Bookmarks',
        description: 'Bookmarks',
        routePath: '/bookmarks',
      },
      router: createBookmarkRouter({ repository: repo }),
    };

    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [capability],
    });

    const res = await app.request('/api/bookmarks');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: Array<{
        id: number;
        title: string;
        summary: string;
        userNote: string | null;
        completeness: string;
        completenessReason: string | null;
        tags: Array<{ id: number; name: string }>;
      }>;
      totalMatching: number;
      nextCursor: string | null;
      completenessCounts: { all: number; full: number; partial: number; metadata_only: number };
    };

    expect(body.totalMatching).toBe(1);
    expect(body.nextCursor).toBeNull();
    expect(body.completenessCounts).toEqual({
      all: 1,
      full: 1,
      partial: 0,
      metadata_only: 0,
    });
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      id: saved.id,
      title: 'SQLite WAL Guide',
      summary: 'Explains WAL mode and busy_timeout.',
      userNote: 'Remember WAL pragmas',
      completeness: 'full',
      completenessReason: null,
    });
    expect(body.items[0]!.tags.map((t) => t.name).sort()).toEqual(['databases', 'sqlite']);
  });

  it('streams bookmark:created SSE events on GET /api/events with proper headers', async () => {
    const testDb = setupDb();
    const eventBus = createShellEventBus();

    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [],
      eventBus,
      sseHeartbeatMs: 0,
    });

    const controller = new AbortController();
    const res = await app.request('/api/events', { signal: controller.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toContain('no-cache');
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    eventBus.emit('bookmark:created', { bookmarkId: 42, title: 'SQLite WAL Guide' });

    const { value } = await reader.read();
    const chunk = decoder.decode(value);
    expect(chunk).toContain('event: bookmark:created');
    expect(chunk).toContain('"bookmarkId":42');
    expect(chunk).toContain('"title":"SQLite WAL Guide"');

    controller.abort();
    await reader.cancel();
  });

  it('emits ~25s : keepalive heartbeats on GET /api/events via injected interval scheduler and delivers all bookmark:* event types', async () => {
    const testDb = setupDb();
    const eventBus = createShellEventBus();

    let scheduledIntervalMs: number | null = null;
    let triggerHeartbeat: (() => void) | null = null;
    let cleared = false;

    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [],
      eventBus,
      scheduleInterval(callback, intervalMs) {
        scheduledIntervalMs = intervalMs;
        triggerHeartbeat = callback;
        return () => {
          cleared = true;
        };
      },
    });

    const controller = new AbortController();
    const res = await app.request('/api/events', { signal: controller.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-cache');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(scheduledIntervalMs).toBe(25_000);
    expect(triggerHeartbeat).not.toBeNull();

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    triggerHeartbeat!();
    const hbChunk = decoder.decode((await reader.read()).value);
    expect(hbChunk).toBe(': keepalive\n\n');

    const eventTypes = [
      'bookmark:capture_updated',
      'bookmark:created',
      'bookmark:updated',
      'bookmark:deleted',
      'bookmark:tags_updated',
    ] as const;

    for (const type of eventTypes) {
      eventBus.emit(type, { ok: true, type });
      const chunk = decoder.decode((await reader.read()).value);
      expect(chunk).toContain(`event: ${type}`);
      expect(chunk).toContain(`"type":"${type}"`);
    }

    controller.abort();
    await reader.cancel();
    expect(cleared).toBe(true);
  });
});
