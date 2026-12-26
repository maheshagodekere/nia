import { afterEach, describe, expect, it } from 'vitest';
import type {
  CompletenessReason,
  ExtractionCompleteness,
} from '../../../src/capabilities/bookmark/completeness.js';
import { createBookmarkRepository } from '../../../src/capabilities/bookmark/repository.js';
import { createBookmarkRouter } from '../../../src/capabilities/bookmark/router.js';
import type { Capability } from '../../../src/shell/capability.js';
import { FakeClock } from '../../../src/shell/clock.js';
import { createShellEventBus } from '../../../src/shell/events.js';
import { createShellApp } from '../../../src/shell/http.js';
import { createTestDatabase, type TestDatabase } from '../../helpers/test-db.js';

interface SeedBookmarkInput {
  readonly url: string;
  readonly domain?: string;
  readonly title: string;
  readonly summary: string;
  readonly userNote?: string | null;
  readonly completeness?: ExtractionCompleteness;
  readonly completenessReason?: CompletenessReason;
  readonly tags: readonly string[];
  readonly createdAt: number;
}

describe('Tag Dashboard HTTP API (/api/bookmarks/*)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function createHarness() {
    const testDb: TestDatabase = createTestDatabase('nia-dashboard-api-');
    cleanups.push(() => testDb.cleanup());
    const clock = new FakeClock(1_700_000_000_000);
    const eventBus = createShellEventBus();
    const repo = createBookmarkRepository(testDb.db, testDb.sqlite);
    let workerWakeCount = 0;

    const router = createBookmarkRouter({
      repository: repo,
      eventBus,
      clock,
      onWakeWorker: () => {
        workerWakeCount += 1;
      },
    });

    const capability: Capability = {
      metadata: {
        id: 'bookmarks',
        name: 'Bookmarks',
        description: 'Bookmarks',
        routePath: '/bookmarks',
      },
      router,
    };

    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [capability],
      eventBus,
      sseHeartbeatMs: 0,
    });

    function seedBookmark(input: SeedBookmarkInput) {
      const cap = repo.enqueueCapture({
        kind: 'capture',
        rawUrl: input.url,
        canonicalUrl: input.url,
        userNote: input.userNote ?? null,
        nowMs: input.createdAt - 1000,
      });

      const domain = input.domain ?? new URL(input.url).hostname;
      return repo.completeCaptureWithBookmark({
        captureId: cap.id,
        canonicalUrl: input.url,
        rawUrl: input.url,
        resolvedUrl: null,
        domain,
        platform: 'web',
        title: input.title,
        summary: input.summary,
        userNote: input.userNote ?? null,
        author: null,
        publishedAt: null,
        completeness: input.completeness ?? 'full',
        completenessReason: input.completenessReason ?? null,
        extractorUsed: 'stage2:http+defuddle',
        tags: input.tags,
        nowMs: input.createdAt,
      });
    }

    return {
      testDb,
      clock,
      eventBus,
      repo,
      app,
      seedBookmark,
      getWorkerWakeCount: () => workerWakeCount,
    };
  }

  it('filters Bookmarks by multiple Tags using AND (default) and OR modes plus Extraction Completeness', async () => {
    const { app, seedBookmark } = createHarness();

    const bm1 = seedBookmark({
      url: 'https://example.com/1',
      title: 'SQLite & Rust Queue',
      summary: 'Combining SQLite WAL with Rust.',
      completeness: 'full',
      tags: ['sqlite', 'rust'],
      createdAt: 1_700_000_001_000,
    });
    const bm2 = seedBookmark({
      url: 'https://example.com/2',
      title: 'SQLite Internals',
      summary: 'Paywalled preview on B-trees.',
      completeness: 'partial',
      completenessReason: 'paywalled',
      tags: ['sqlite'],
      createdAt: 1_700_000_002_000,
    });
    const bm3 = seedBookmark({
      url: 'https://example.com/3',
      title: 'Rust Async Patterns',
      summary: 'Login wall metadata only.',
      completeness: 'metadata_only',
      completenessReason: 'login_wall',
      tags: ['rust'],
      createdAt: 1_700_000_003_000,
    });

    // Default multi-Tag mode is AND (intersection)
    const andRes = await app.request('/api/bookmarks?tags=sqlite,rust');
    expect(andRes.status).toBe(200);
    const andBody = (await andRes.json()) as {
      items: Array<{ id: number }>;
      totalMatching: number;
      completenessCounts: { all: number; full: number; partial: number; metadata_only: number };
    };
    expect(andBody.items.map((b) => b.id)).toEqual([bm1.id]);
    expect(andBody.totalMatching).toBe(1);
    expect(andBody.completenessCounts).toEqual({
      all: 3,
      full: 1,
      partial: 1,
      metadata_only: 1,
    });

    // Explicit OR mode (union, newest first)
    const orRes = await app.request('/api/bookmarks?tags=sqlite,rust&mode=or');
    expect(orRes.status).toBe(200);
    const orBody = (await orRes.json()) as { items: Array<{ id: number }>; totalMatching: number };
    expect(orBody.items.map((b) => b.id)).toEqual([bm3.id, bm2.id, bm1.id]);
    expect(orBody.totalMatching).toBe(3);

    // Extraction Completeness filter combined with OR tags
    const partialRes = await app.request(
      '/api/bookmarks?tags=sqlite,rust&mode=or&completeness=partial',
    );
    expect(partialRes.status).toBe(200);
    const partialBody = (await partialRes.json()) as {
      items: Array<{ id: number }>;
      totalMatching: number;
    };
    expect(partialBody.items.map((b) => b.id)).toEqual([bm2.id]);
    expect(partialBody.totalMatching).toBe(1);
  });

  it('ranks FTS5 search results by weighted BM25 and handles special punctuation safely', async () => {
    const { app, seedBookmark } = createHarness();

    const summaryOnlyHit = seedBookmark({
      url: 'https://blog.example.com/general',
      title: 'General Engineering Notes',
      summary: 'Mentions kubernetes deployment pipelines briefly.',
      tags: ['devops'],
      createdAt: 1_700_000_002_000,
    });
    const titleHit = seedBookmark({
      url: 'https://k8s.example.com/guide',
      title: 'Kubernetes Architecture Deep Dive',
      summary: 'Cluster scheduling and reconciliation loops.',
      tags: ['kubernetes'],
      createdAt: 1_700_000_001_000,
    });

    const searchRes = await app.request('/api/bookmarks?q=kuber');
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as {
      items: Array<{ id: number }>;
      totalMatching: number;
    };
    // Title (5.0) + tags (4.0) must outrank summary-only (2.0) even though summaryOnlyHit is newer
    expect(searchBody.items.map((b) => b.id)).toEqual([titleHit.id, summaryOnlyHit.id]);
    expect(searchBody.totalMatching).toBe(2);

    // Punctuation-heavy query must not throw FTS5 syntax errors
    const trickyRes = await app.request(
      `/api/bookmarks?q=${encodeURIComponent('title:kuber-netes "unclosed')}`,
    );
    expect(trickyRes.status).toBe(200);
  });

  it('paginates 30 Bookmarks per page with stable keyset cursors and supports newest, oldest, and title sort', async () => {
    const { app, seedBookmark } = createHarness();

    const seededIds: number[] = [];
    for (let i = 1; i <= 35; i++) {
      const bm = seedBookmark({
        url: `https://example.com/item-${i}`,
        title: `Article ${String(i).padStart(2, '0')}`,
        summary: `Summary for item ${i}.`,
        tags: ['reading'],
        createdAt: 1_700_000_000_000 + i * 1000,
      });
      seededIds.push(bm.id);
    }

    // Default limit is 30, newest first
    const page1Res = await app.request('/api/bookmarks');
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      items: Array<{ id: number }>;
      nextCursor: string | null;
      totalMatching: number;
    };
    expect(page1.items).toHaveLength(30);
    expect(page1.totalMatching).toBe(35);
    expect(page1.nextCursor).not.toBeNull();

    const page2Res = await app.request(
      `/api/bookmarks?cursor=${encodeURIComponent(page1.nextCursor!)}`,
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as {
      items: Array<{ id: number }>;
      nextCursor: string | null;
      totalMatching: number;
    };
    expect(page2.items).toHaveLength(5);
    expect(page2.nextCursor).toBeNull();

    const combinedIds = [...page1.items.map((b) => b.id), ...page2.items.map((b) => b.id)];
    expect(combinedIds).toEqual([...seededIds].reverse());

    // Oldest sort
    const oldestRes = await app.request('/api/bookmarks?sort=oldest&limit=3');
    const oldest = (await oldestRes.json()) as { items: Array<{ id: number }> };
    expect(oldest.items.map((b) => b.id)).toEqual(seededIds.slice(0, 3));

    // Title A-Z sort
    const titleRes = await app.request('/api/bookmarks?sort=title&limit=3');
    const titlePage = (await titleRes.json()) as { items: Array<{ title: string }> };
    expect(titlePage.items.map((b) => b.title)).toEqual([
      'Article 01',
      'Article 02',
      'Article 03',
    ]);
  });

  it('lists full-library Tags with counts, adds/removes Tags with normalization, 5-Tag cap, orphan pruning, FTS5 sync, and SSE events', async () => {
    const { app, eventBus, seedBookmark } = createHarness();
    const emitted: Array<{ type: string; data: unknown }> = [];
    eventBus.subscribe((ev) => emitted.push({ type: ev.type, data: ev.data }));

    const bm1 = seedBookmark({
      url: 'https://example.com/a',
      title: 'SQLite Deep Dive',
      summary: 'Storage internals.',
      tags: ['sqlite', 'systems'],
      createdAt: 1_700_000_001_000,
    });
    seedBookmark({
      url: 'https://example.com/b',
      title: 'SQLite Tips',
      summary: 'More tips.',
      tags: ['sqlite'],
      createdAt: 1_700_000_002_000,
    });

    // GET /api/bookmarks/tags returns full-library counts sorted by count desc, name asc
    const tagsRes = await app.request('/api/bookmarks/tags');
    expect(tagsRes.status).toBe(200);
    const tagsBody = (await tagsRes.json()) as {
      tags: Array<{ id: number; name: string; count: number }>;
    };
    expect(tagsBody.tags.map((t) => ({ name: t.name, count: t.count }))).toEqual([
      { name: 'sqlite', count: 2 },
      { name: 'systems', count: 1 },
    ]);

    // Filler Tag rejected with 400
    const badRes = await app.request(`/api/bookmarks/${bm1.id}/tags`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Article' }),
    });
    expect(badRes.status).toBe(400);

    // Add valid normalized Tag + verify FTS5 search immediately finds it
    const addRes = await app.request(`/api/bookmarks/${bm1.id}/tags`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '  #Local_First  ' }),
    });
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as {
      bookmark: { tags: Array<{ id: number; name: string }> };
      tag: string;
    };
    expect(addBody.tag).toBe('local-first');
    expect(addBody.bookmark.tags.map((t) => t.name)).toContain('local-first');

    const ftsHit = await app.request('/api/bookmarks?q=local-first');
    const ftsHitBody = (await ftsHit.json()) as { items: Array<{ id: number }> };
    expect(ftsHitBody.items.map((b) => b.id)).toEqual([bm1.id]);

    // Enforce max 5 Tags per Bookmark
    for (const extra of ['tag-four', 'tag-five']) {
      const res = await app.request(`/api/bookmarks/${bm1.id}/tags`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: extra }),
      });
      expect(res.status).toBe(200);
    }
    const sixthRes = await app.request(`/api/bookmarks/${bm1.id}/tags`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'tag-six' }),
    });
    expect(sixthRes.status).toBe(400);

    // Remove unique Tag -> pruned immediately as orphan & removed from FTS5
    const localFirstTag = addBody.bookmark.tags.find((t) => t.name === 'local-first')!;
    const delTagRes = await app.request(
      `/api/bookmarks/${bm1.id}/tags/${localFirstTag.id}`,
      { method: 'DELETE' },
    );
    expect(delTagRes.status).toBe(200);

    const afterRemoveTags = (await (await app.request('/api/bookmarks/tags')).json()) as {
      tags: Array<{ name: string }>;
    };
    expect(afterRemoveTags.tags.map((t) => t.name)).not.toContain('local-first');

    const ftsMiss = (await (await app.request('/api/bookmarks?q=local-first')).json()) as {
      items: Array<{ id: number }>;
    };
    expect(ftsMiss.items).toEqual([]);
    expect(emitted.some((e) => e.type === 'bookmark:updated')).toBe(true);
    expect(emitted.some((e) => e.type === 'bookmark:tags_updated')).toBe(true);
  });

  it('supports atomic Tag rename, confirmed Tag merge (INSERT OR IGNORE + FTS5 sync), and Bookmark hard delete with orphan pruning', async () => {
    const { app, eventBus, seedBookmark } = createHarness();
    const emitted: Array<{ type: string; data: unknown }> = [];
    eventBus.subscribe((ev) => emitted.push({ type: ev.type, data: ev.data }));

    const bm1 = seedBookmark({
      url: 'https://example.com/1',
      title: 'Agent Architecture',
      summary: 'Multi-agent workflows.',
      tags: ['llm', 'ai-agents', 'orphan-only'],
      createdAt: 1_700_000_001_000,
    });
    const bm2 = seedBookmark({
      url: 'https://example.com/2',
      title: 'LLM Eval',
      summary: 'Benchmarks.',
      tags: ['llm', 'agents'],
      createdAt: 1_700_000_002_000,
    });

    const initialTags = (await (await app.request('/api/bookmarks/tags')).json()) as {
      tags: Array<{ id: number; name: string; count: number }>;
    };
    const aiAgentsTag = initialTags.tags.find((t) => t.name === 'ai-agents')!;
    const agentsTag = initialTags.tags.find((t) => t.name === 'agents')!;

    // Rename #ai-agents -> #agentic-systems (non-existing target)
    const renameRes = await app.request(`/api/bookmarks/tags/${aiAgentsTag.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Agentic Systems' }),
    });
    expect(renameRes.status).toBe(200);
    const renameBody = (await renameRes.json()) as {
      tag: { id: number; name: string };
      merged: boolean;
    };
    expect(renameBody.merged).toBe(false);
    expect(renameBody.tag.name).toBe('agentic-systems');

    // FTS5 immediately matches renamed Tag
    const ftsRenamed = (await (await app.request('/api/bookmarks?q=agentic')).json()) as {
      items: Array<{ id: number }>;
    };
    expect(ftsRenamed.items.map((b) => b.id)).toEqual([bm1.id]);

    // Merging #agentic-systems into existing #agents without confirmMerge (omitted) fails closed with 409
    const omittedConfirmMergeRes = await app.request(`/api/bookmarks/tags/${aiAgentsTag.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'agents' }),
    });
    expect(omittedConfirmMergeRes.status).toBe(409);
    const omittedBody = (await omittedConfirmMergeRes.json()) as {
      error: string;
      targetTag?: { id: number; name: string };
    };
    expect(omittedBody.error).toBe('merge_confirmation_required');
    expect(omittedBody.targetTag).toEqual({ id: agentsTag.id, name: 'agents' });

    // Merging #agentic-systems into existing #agents with confirmMerge: false also returns 409
    const unconfirmedMergeRes = await app.request(`/api/bookmarks/tags/${aiAgentsTag.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'agents', confirmMerge: false }),
    });
    expect(unconfirmedMergeRes.status).toBe(409);

    // Confirmed merge moves bm1 onto #agents (INSERT OR IGNORE) and deletes #agentic-systems
    const mergeRes = await app.request(`/api/bookmarks/tags/${aiAgentsTag.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'agents', confirmMerge: true }),
    });
    expect(mergeRes.status).toBe(200);
    const mergeBody = (await mergeRes.json()) as {
      tag: { id: number; name: string };
      merged: boolean;
    };
    expect(mergeBody.merged).toBe(true);
    expect(mergeBody.tag).toEqual({ id: agentsTag.id, name: 'agents' });

    const afterMergeTags = (await (await app.request('/api/bookmarks/tags')).json()) as {
      tags: Array<{ name: string; count: number }>;
    };
    expect(afterMergeTags.tags.find((t) => t.name === 'agentic-systems')).toBeUndefined();
    expect(afterMergeTags.tags.find((t) => t.name === 'agents')?.count).toBe(2);

    // FTS5 now returns both bm1 and bm2 for "agents" and 0 for "agentic"
    const ftsAfterMerge = (await (await app.request('/api/bookmarks?q=agents')).json()) as {
      items: Array<{ id: number }>;
    };
    expect(ftsAfterMerge.items.map((b) => b.id).sort()).toEqual([bm1.id, bm2.id].sort());

    // Hard delete bm1 -> #orphan-only pruned immediately, #agents drops to 1, FTS5 cleaned
    const deleteRes = await app.request(`/api/bookmarks/${bm1.id}`, { method: 'DELETE' });
    expect(deleteRes.status).toBe(200);
    expect(await app.request(`/api/bookmarks/${bm1.id}`)).toHaveProperty('status', 404);

    const tagsAfterDelete = (await (await app.request('/api/bookmarks/tags')).json()) as {
      tags: Array<{ name: string; count: number }>;
    };
    expect(tagsAfterDelete.tags.find((t) => t.name === 'orphan-only')).toBeUndefined();
    expect(tagsAfterDelete.tags.find((t) => t.name === 'agents')?.count).toBe(1);
    expect(emitted.some((e) => e.type === 'bookmark:deleted')).toBe(true);
  });

  it('enqueues non-downgrading Re-extract Captures and deduplicates active Re-extract requests', async () => {
    const { app, repo, eventBus, seedBookmark, getWorkerWakeCount } = createHarness();
    const emitted: Array<{ type: string; data: unknown }> = [];
    eventBus.subscribe((ev) => emitted.push({ type: ev.type, data: ev.data }));

    const bm = seedBookmark({
      url: 'https://medium.com/paywalled-post',
      title: 'Paywalled Post',
      summary: 'Partial preview.',
      userNote: 'Check later',
      completeness: 'partial',
      completenessReason: 'paywalled',
      tags: ['engineering'],
      createdAt: 1_700_000_001_000,
    });

    const res1 = await app.request(`/api/bookmarks/${bm.id}/reextract`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res1.status).toBe(202);
    const body1 = (await res1.json()) as {
      capture: { id: number; kind: string; targetBookmarkId: number; status: string };
      alreadyActive: boolean;
    };
    expect(body1.alreadyActive).toBe(false);
    expect(body1.capture.kind).toBe('reextract');
    expect(body1.capture.targetBookmarkId).toBe(bm.id);
    expect(body1.capture.status).toBe('queued');
    expect(getWorkerWakeCount()).toBe(1);
    expect(emitted.some((e) => e.type === 'bookmark:capture_updated')).toBe(true);

    // Calling again while queued returns existing active capture without throwing
    const res2 = await app.request(`/api/bookmarks/${bm.id}/reextract`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as {
      capture: { id: number };
      alreadyActive: boolean;
    };
    expect(body2.alreadyActive).toBe(true);
    expect(body2.capture.id).toBe(body1.capture.id);

    const stored = repo.getCaptureById(body1.capture.id);
    expect(stored?.userNote).toBe('Check later');
  });

  it('lists Failed Captures, retries LLM while preserving extracted_payload_json, and dismisses with payload clearing', async () => {
    const { app, repo, eventBus, getWorkerWakeCount } = createHarness();
    const emitted: Array<{ type: string; data: unknown }> = [];
    eventBus.subscribe((ev) => emitted.push({ type: ev.type, data: ev.data }));

    const payloadJson = JSON.stringify({
      canonicalUrl: 'https://example.com/failed-1',
      rawUrl: 'https://example.com/failed-1',
      resolvedUrl: null,
      resolvedCanonicalUrl: null,
      domain: 'example.com',
      platform: 'web',
      title: 'Extracted Title Hint',
      author: null,
      publishedAt: null,
      extractedText: 'Full extracted body saved before LLM outage.',
      userNote: 'Important note',
      completeness: 'full',
      completenessReason: null,
      extractorUsed: 'stage2:http+defuddle',
    });

    const cap1 = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/failed-1',
      canonicalUrl: 'https://example.com/failed-1',
      userNote: 'Important note',
      nowMs: 1_700_000_001_000,
    });
    repo.markCaptureSummarizing(cap1.id, payloadJson, 1_700_000_002_000);
    repo.markCaptureFailed(cap1.id, 'llm_rate_limited', 'Gemini 429 quota exceeded', 1_700_000_003_000);

    const cap2 = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/failed-2',
      canonicalUrl: 'https://example.com/failed-2',
      userNote: null,
      nowMs: 1_700_000_004_000,
    });
    repo.markCaptureSummarizing(cap2.id, payloadJson, 1_700_000_005_000);
    repo.markCaptureFailed(cap2.id, 'llm_auth_error', 'Gemini 401 unauthorized', 1_700_000_006_000);

    // List Failed Captures
    const listRes = await app.request('/api/bookmarks/captures/failed');
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      captures: Array<{
        id: number;
        titleHint: string;
        domain: string;
        completenessPreview: string | null;
        errorCode: string;
        errorMessage: string;
      }>;
    };
    expect(listBody.captures).toHaveLength(2);
    expect(listBody.captures[0]).toMatchObject({
      id: cap2.id,
      titleHint: 'Extracted Title Hint',
      domain: 'example.com',
      completenessPreview: 'full',
      errorCode: 'llm_auth_error',
      errorMessage: 'Gemini 401 unauthorized',
    });

    // Retry LLM on cap1 -> status returns to queued, extracted_payload_json preserved!
    const retryRes = await app.request(`/api/bookmarks/captures/${cap1.id}/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(retryRes.status).toBe(200);
    expect(getWorkerWakeCount()).toBe(1);
    const retriedRow = repo.getCaptureById(cap1.id)!;
    expect(retriedRow.status).toBe('queued');
    expect(retriedRow.errorCode).toBeNull();
    expect(retriedRow.extractedPayloadJson).toBe(payloadJson);

    // Retrying non-failed capture returns 409
    const retryAgainRes = await app.request(`/api/bookmarks/captures/${cap1.id}/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(retryAgainRes.status).toBe(409);

    // Dismiss cap2 -> status becomes dismissed, extracted_payload_json nulled immediately
    const dismissRes = await app.request(`/api/bookmarks/captures/${cap2.id}/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(dismissRes.status).toBe(200);
    const dismissedRow = repo.getCaptureById(cap2.id)!;
    expect(dismissedRow.status).toBe('dismissed');
    expect(dismissedRow.extractedPayloadJson).toBeNull();
    expect(dismissedRow.completedAt).not.toBeNull();

    // Failed list is now empty
    const listAfter = (await (await app.request('/api/bookmarks/captures/failed')).json()) as {
      captures: unknown[];
    };
    expect(listAfter.captures).toEqual([]);
    expect(emitted.filter((e) => e.type === 'bookmark:capture_updated')).toHaveLength(2);
  });
});
