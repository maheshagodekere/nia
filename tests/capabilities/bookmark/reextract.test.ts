import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { bookmarks, captures } from '../../../src/db/schema.js';
import {
  createShellTestHarness,
  type ShellTestHarness,
} from '../../helpers/shell-harness.js';

describe('Safe non-downgrading Re-extract (via Composition-Root Harness)', () => {
  const harnesses: ShellTestHarness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      await harnesses.pop()?.cleanup();
    }
  });

  function createHarness(
    options: Parameters<typeof createShellTestHarness>[0] = {},
  ): ShellTestHarness {
    const h = createShellTestHarness(options);
    harnesses.push(h);
    return h;
  }

  it('upgrades metadata_only -> full, preserves user_note verbatim, unions existing Tags first (cap 5), and syncs FTS5', async () => {
    let phase: 'offline' | 'online' = 'offline';
    let llmCalls = 0;

    const harness = createHarness({
      httpFetch: async () => {
        if (phase === 'offline') {
          return { status: 503, headers: { 'content-type': 'text/plain' }, body: 'down' };
        }
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `<!doctype html><html><head><title>SQLite FTS5 Deep Dive</title><meta name="author" content="D. Richard Hipp" /></head><body><article><h1>SQLite FTS5 Deep Dive</h1><p>${'Full technical explanation of inverted indexes, unicode61 tokenizers, prefix indexes, and bm25 ranking in SQLite FTS5. '.repeat(5)}</p></article></body></html>`,
        };
      },
      llmHandler: () => {
        llmCalls += 1;
        if (llmCalls === 1) {
          return {
            title: 'Offline SQLite Link',
            summary: 'Unreachable link saved with user note.',
            tags: ['sqlite', 'databases', 'local-first'],
          };
        }
        return {
          title: 'SQLite FTS5 Deep Dive',
          summary: 'Deep dive into FTS5 inverted indexes, unicode61 tokenization, and BM25 ranking.',
          tags: ['fts5', 'sqlite', 'search', 'indexing', 'performance'],
        };
      },
    });

    // 1. Initial capture lands as metadata_only (unreachable) with user_note + 3 tags
    harness.telegram.enqueueMessage({
      updateId: 901,
      text: 'Important FTS5 reference for Nia https://docs.example.com/fts5',
    });
    await harness.pollOnce();
    await harness.drainCaptures();

    const repo = harness.shell.bookmarkCapability.repository!;
    const initial = repo.findBookmarkByCanonicalUrl('https://docs.example.com/fts5')!;
    expect(initial.completeness).toBe('metadata_only');
    expect(initial.userNote).toBe('Important FTS5 reference for Nia');
    expect(initial.tags.map((t) => t.name).sort()).toEqual(['databases', 'local-first', 'sqlite']);
    expect(llmCalls).toBe(1);

    // 2. Site comes back online -> enqueue Re-extract through unified captures table
    phase = 'online';
    const reextractCapture = repo.enqueueReextract(initial.id, { nowMs: harness.clock.advance(5000) });
    expect(reextractCapture).not.toBeNull();
    expect(reextractCapture!.kind).toBe('reextract');
    expect(reextractCapture!.targetBookmarkId).toBe(initial.id);

    await harness.drainCaptures();

    expect(llmCalls).toBe(2);

    const upgraded = repo.getBookmarkById(initial.id)!;
    expect(upgraded.completeness).toBe('full');
    expect(upgraded.completenessReason).toBeNull();
    expect(upgraded.title).toBe('SQLite FTS5 Deep Dive');
    expect(upgraded.summary).toContain('BM25 ranking');
    expect(upgraded.author).toBe('D. Richard Hipp');
    // Verbatim user_note strictly preserved
    expect(upgraded.userNote).toBe('Important FTS5 reference for Nia');
    // Existing 3 tags kept FIRST, plus first 2 new tags ('fts5', 'search') -> capped at 5
    expect(upgraded.tags).toHaveLength(5);
    expect(upgraded.tags.map((t) => t.name).sort()).toEqual([
      'databases',
      'fts5',
      'local-first',
      'search',
      'sqlite',
    ]);

    // FTS5 index synced with upgraded title, summary, preserved note, and new tags
    const ftsHits = harness.db.all<{ rowid: number }>(
      sql`SELECT rowid FROM bookmarks_fts WHERE bookmarks_fts MATCH '"bm25"* AND "fts5"* AND "nia"*'`,
    );
    expect(ftsHits.map((r) => r.rowid)).toEqual([initial.id]);

    // Capture marked completed and transient payload cleared
    const capRow = repo.getCaptureById(reextractCapture!.id)!;
    expect(capRow.status).toBe('completed');
    expect(capRow.extractedPayloadJson).toBeNull();
  });

  it('never downgrades completeness and skips LLM completely when re-extract yields equal or lower completeness', async () => {
    let phase: 'partial' | 'down' = 'partial';
    let llmCalls = 0;

    const harness = createHarness({
      httpFetch: async () => {
        if (phase === 'partial') {
          return {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: '<!doctype html><html><head><title>Preview Title</title><meta property="og:description" content="Short public preview description of the article." /></head><body><p>Short teaser.</p></body></html>',
          };
        }
        return { status: 404, headers: { 'content-type': 'text/html' }, body: 'Not found' };
      },
      llmHandler: () => {
        llmCalls += 1;
        return {
          title: 'Original Partial Title',
          summary: 'Original grounded partial summary.',
          tags: ['preview-tag'],
        };
      },
    });

    harness.telegram.enqueueMessage({
      updateId: 902,
      text: 'Keep this note https://preview.example.com/post',
    });
    await harness.pollOnce();
    await harness.drainCaptures();

    const repo = harness.shell.bookmarkCapability.repository!;
    const initial = repo.findBookmarkByCanonicalUrl('https://preview.example.com/post')!;
    expect(initial.completeness).toBe('partial');
    expect(llmCalls).toBe(1);

    // 1. Equal completeness (partial -> partial): skip LLM, keep bookmark untouched
    const capEqual = repo.enqueueReextract(initial.id, { nowMs: harness.clock.advance(5000) })!;
    await harness.drainCaptures();
    expect(llmCalls).toBe(1);
    expect(repo.getCaptureById(capEqual.id)?.status).toBe('completed');

    // 2. Lower completeness (partial -> metadata_only): MUST NOT downgrade, skip LLM
    phase = 'down';
    const capLower = repo.enqueueReextract(initial.id, { nowMs: harness.clock.advance(5000) })!;
    await harness.drainCaptures();

    expect(llmCalls).toBe(1);
    const after = repo.getBookmarkById(initial.id)!;
    expect(after.completeness).toBe('partial');
    expect(after.completenessReason).toBe('preview_only');
    expect(after.title).toBe('Original Partial Title');
    expect(after.summary).toBe('Original grounded partial summary.');
    expect(after.userNote).toBe('Keep this note');
    expect(repo.getCaptureById(capLower.id)?.status).toBe('completed');
    expect(repo.getCaptureById(capLower.id)?.extractedPayloadJson).toBeNull();
  });

  it('marks the Re-extract Capture dismissed if the target Bookmark is hard-deleted while in flight', async () => {
    let deleteTargetDuringExtract = false;
    let targetBookmarkId = 0;

    const harness = createHarness({
      httpFetch: async () => {
        if (!deleteTargetDuringExtract) {
          return { status: 404, headers: { 'content-type': 'text/html' }, body: '' };
        }
        // Simulate user hard-deleting the Bookmark while re-extract extraction is in flight
        harness.db.delete(bookmarks).where(eq(bookmarks.id, targetBookmarkId)).run();
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `<!doctype html><html><head><title>Now Online</title></head><body><article><p>${'Full article body returned right as the target bookmark was deleted by the user. '.repeat(5)}</p></article></body></html>`,
        };
      },
      llmHandler: () => ({
        title: 'Temporary Link',
        summary: 'Summary.',
        tags: ['temp'],
      }),
    });

    harness.telegram.enqueueMessage({
      updateId: 903,
      text: 'Note https://ephemeral.example.com/item',
    });
    await harness.pollOnce();
    await harness.drainCaptures();

    const repo = harness.shell.bookmarkCapability.repository!;
    const saved = repo.findBookmarkByCanonicalUrl('https://ephemeral.example.com/item')!;
    targetBookmarkId = saved.id;

    deleteTargetDuringExtract = true;
    const reextractCap = repo.enqueueReextract(saved.id, { nowMs: harness.clock.advance(5000) })!;
    await harness.drainCaptures();

    // Target Bookmark stays deleted (NOT recreated) and Capture is marked dismissed
    expect(repo.getBookmarkById(saved.id)).toBeNull();
    expect(repo.findBookmarkByCanonicalUrl('https://ephemeral.example.com/item')).toBeNull();
    const finalCap = harness.db
      .select()
      .from(captures)
      .where(eq(captures.id, reextractCap.id))
      .get()!;
    expect(finalCap.status).toBe('dismissed');
    expect(finalCap.extractedPayloadJson).toBeNull();
  });

  it('marks the Re-extract Capture dismissed if the target Bookmark is hard-deleted during LLM summarization', async () => {
    let phase: 'initial' | 'reextract' = 'initial';
    let targetBookmarkId = 0;

    const harness = createHarness({
      httpFetch: async () => {
        if (phase === 'initial') {
          return { status: 404, headers: { 'content-type': 'text/html' }, body: '' };
        }
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `<!doctype html><html><head><title>Recovered Page</title></head><body><article><p>${'Full article body recovered before the bookmark was deleted mid-summarization. '.repeat(5)}</p></article></body></html>`,
        };
      },
      llmHandler: () => {
        if (phase === 'reextract') {
          harness.db.delete(bookmarks).where(eq(bookmarks.id, targetBookmarkId)).run();
        }
        return {
          title: 'Recovered Page',
          summary: 'Summary.',
          tags: ['recovered'],
        };
      },
    });

    harness.telegram.enqueueMessage({
      updateId: 904,
      text: 'Note https://ephemeral.example.com/mid-llm',
    });
    await harness.pollOnce();
    await harness.drainCaptures();

    const repo = harness.shell.bookmarkCapability.repository!;
    const saved = repo.findBookmarkByCanonicalUrl('https://ephemeral.example.com/mid-llm')!;
    targetBookmarkId = saved.id;

    phase = 'reextract';
    const reextractCap = repo.enqueueReextract(saved.id, { nowMs: harness.clock.advance(5000) })!;
    await harness.drainCaptures();

    expect(repo.getBookmarkById(saved.id)).toBeNull();
    expect(repo.getCaptureById(reextractCap.id)?.status).toBe('dismissed');
    expect(repo.getCaptureById(reextractCap.id)?.extractedPayloadJson).toBeNull();
  });

  it('emits standardized SSE events (kind=reextract, targetBookmarkId, upgraded flag, bookmark:tags_updated) on unchanged and upgraded Re-extracts', async () => {
    let phase: 'partial' | 'full' = 'partial';
    const harness = createHarness({
      httpFetch: async () => {
        if (phase === 'partial') {
          return {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: '<!doctype html><html><head><title>Preview</title><meta property="og:description" content="Short public preview." /></head><body><p>Teaser.</p></body></html>',
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `<!doctype html><html><head><title>Full Article</title></head><body><article><h1>Full Article</h1><p>${'Detailed technical content exceeding two hundred characters for full extraction. '.repeat(5)}</p></article></body></html>`,
        };
      },
      llmHandler: () => ({
        title: phase === 'full' ? 'Full Article' : 'Preview',
        summary: phase === 'full' ? 'Full summary.' : 'Preview summary.',
        tags: phase === 'full' ? ['sqlite', 'upgrade-tag'] : ['sqlite'],
      }),
    });

    harness.telegram.enqueueMessage({
      updateId: 950,
      text: 'https://sse.example.com/post',
    });
    await harness.pollOnce();
    await harness.drainCaptures();

    const repo = harness.shell.bookmarkCapability.repository!;
    const saved = repo.findBookmarkByCanonicalUrl('https://sse.example.com/post')!;
    expect(saved.completeness).toBe('partial');

    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const unsubscribe = harness.shell.eventBus.subscribe((ev) => {
      events.push({ type: ev.type, data: ev.data as Record<string, unknown> });
    });

    // 1. Unchanged Re-extract emits kind='reextract', targetBookmarkId, upgraded=false
    repo.enqueueReextract(saved.id, { nowMs: harness.clock.advance(1000) });
    await harness.drainCaptures();

    expect(
      events.some(
        (e) =>
          e.type === 'bookmark:capture_updated' &&
          e.data.status === 'extracting' &&
          e.data.kind === 'reextract' &&
          e.data.targetBookmarkId === saved.id,
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === 'bookmark:capture_updated' &&
          e.data.status === 'completed' &&
          e.data.kind === 'reextract' &&
          e.data.targetBookmarkId === saved.id &&
          e.data.upgraded === false,
      ),
    ).toBe(true);

    // 2. Upgraded Re-extract emits bookmark:updated with upgraded=true AND bookmark:tags_updated
    events.length = 0;
    phase = 'full';
    repo.enqueueReextract(saved.id, { nowMs: harness.clock.advance(1000) });
    await harness.drainCaptures();

    expect(
      events.some(
        (e) =>
          e.type === 'bookmark:capture_updated' &&
          e.data.status === 'completed' &&
          e.data.kind === 'reextract' &&
          e.data.targetBookmarkId === saved.id &&
          e.data.upgraded === true,
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === 'bookmark:updated' &&
          e.data.upgraded === true &&
          (e.data.bookmark as { id?: number })?.id === saved.id,
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === 'bookmark:tags_updated')).toBe(true);
    unsubscribe();
  });
});
