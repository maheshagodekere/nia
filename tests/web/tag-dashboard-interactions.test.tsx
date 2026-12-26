// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBookmarkCapability } from '../../src/capabilities/bookmark/index.js';
import { createBookmarkRepository } from '../../src/capabilities/bookmark/repository.js';
import { createBookmarkRouter } from '../../src/capabilities/bookmark/router.js';
import { createAssistantShell } from '../../src/shell/assistant-shell.js';
import type { Capability } from '../../src/shell/capability.js';
import { FakeClock } from '../../src/shell/clock.js';
import { createShellEventBus, type ShellEventBus } from '../../src/shell/events.js';
import { createShellApp } from '../../src/shell/http.js';
import { FakeLlmClient } from '../../src/shell/llm.js';
import { FakeTelegramApiClient } from '../helpers/shell-harness.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';
import { App } from '../../web/src/App';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  private readonly listeners = new Map<string, Set<(event: MessageEvent<string>) => void>>();
  private unsubscribeBus: (() => void) | null = null;
  closed = false;

  constructor(
    readonly url: string,
    bus?: ShellEventBus,
  ) {
    FakeEventSource.instances.push(this);
    if (bus) {
      this.unsubscribeBus = bus.subscribe((ev) => {
        if (this.closed) return;
        this.dispatch(ev.type, ev.data);
      });
    }
  }

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, payload: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    const messageEvent = new MessageEvent(type, { data: JSON.stringify(payload) });
    for (const listener of [...set]) {
      listener(messageEvent);
    }
  }

  close(): void {
    this.closed = true;
    this.unsubscribeBus?.();
  }
}

describe('Tag Dashboard Variant A — Inline Curation, Failed Captures, Mobile Drawer & Live SSE (Real Hono + SQLite)', () => {
  const originalFetch = globalThis.fetch;
  const originalEventSource = globalThis.EventSource;
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    FakeEventSource.instances = [];
    window.history.replaceState(null, '', '/bookmarks');
    Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true });
    window.scrollTo = vi.fn();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    globalThis.EventSource = originalEventSource;
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    vi.restoreAllMocks();
  });

  function setupRealBackend() {
    const testDb: TestDatabase = createTestDatabase('nia-web-int-');
    cleanups.push(() => testDb.cleanup());

    const clock = new FakeClock(1_700_000_000_000);
    const eventBus = createShellEventBus();
    const repo = createBookmarkRepository(testDb.db, testDb.sqlite);
    const router = createBookmarkRouter({ repository: repo, eventBus, clock });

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

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      const absUrl = urlStr.startsWith('http') ? urlStr : `http://127.0.0.1:3000${urlStr}`;
      // Strip jsdom's AbortSignal before passing into Node's native Request inside Hono
      const { signal: _jsdomSignal, ...rest } = init ?? {};
      return app.request(absUrl, rest);
    }) as typeof fetch;

    globalThis.EventSource = class extends FakeEventSource {
      constructor(url: string) {
        super(url, eventBus);
      }
    } as unknown as typeof EventSource;

    function seedBookmark(opts: {
      url: string;
      title: string;
      summary: string;
      tags: string[];
      createdAt: number;
    }) {
      const cap = repo.enqueueCapture({
        kind: 'capture',
        rawUrl: opts.url,
        canonicalUrl: opts.url,
        nowMs: opts.createdAt - 1000,
      });
      return repo.completeCaptureWithBookmark({
        captureId: cap.id,
        canonicalUrl: opts.url,
        rawUrl: opts.url,
        resolvedUrl: null,
        domain: new URL(opts.url).hostname,
        platform: 'web',
        title: opts.title,
        summary: opts.summary,
        userNote: null,
        author: null,
        publishedAt: null,
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'stage2:http+defuddle',
        tags: opts.tags,
        nowMs: opts.createdAt,
      });
    }

    return { testDb, clock, eventBus, repo, app, seedBookmark };
  }

  it('supports inline + Tag with autocomplete & normalization, instant x Tag removal, confirmed sidebar Tag merge, and two-step inline hard delete', async () => {
    const { seedBookmark } = setupRealBackend();

    seedBookmark({
      url: 'https://example.com/1',
      title: 'SQLite Storage Guide',
      summary: 'Deep dive into SQLite.',
      tags: ['sqlite', 'systems'],
      createdAt: 1_700_000_002_000,
    });
    seedBookmark({
      url: 'https://example.com/2',
      title: 'Distributed Consensus',
      summary: 'Raft and Paxos overview.',
      tags: ['distributed'],
      createdAt: 1_700_000_001_000,
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('SQLite Storage Guide')).toBeTruthy();
    });

    // Conditional Failed Captures panel MUST NOT render when 0 failures exist
    expect(screen.queryByTestId('failed-captures-box')).toBeNull();

    // 1. Inline + Tag with autocomplete & filler rejection
    const card1 = screen.getByText('SQLite Storage Guide').closest('article')!;
    fireEvent.click(within(card1).getByRole('button', { name: 'Tag' }));

    const tagInput = within(card1).getByLabelText('Add Tag name');
    // Autocomplete lists existing active Tag #distributed not yet on card1
    expect(within(card1).getByRole('button', { name: /#distributed/i })).toBeTruthy();

    // Filler tag shows inline error
    fireEvent.change(tagInput, { target: { value: 'article' } });
    fireEvent.submit(tagInput.closest('form')!);
    expect(within(card1).getByText('Invalid or filler Tag')).toBeTruthy();

    // Clicking autocomplete suggestion adds #distributed to card1
    fireEvent.change(tagInput, { target: { value: 'dist' } });
    fireEvent.click(within(card1).getByRole('button', { name: /#distributed/i }));

    await waitFor(() => {
      expect(within(card1).getByRole('button', { name: '#distributed' })).toBeTruthy();
    });

    // 2. Instant × Tag removal
    fireEvent.click(within(card1).getByRole('button', { name: 'Remove tag distributed' }));
    await waitFor(() => {
      expect(within(card1).queryByRole('button', { name: '#distributed' })).toBeNull();
    });

    // 3. Sidebar inline Rename -> Merge with 1-click inline confirmation
    const sidebar = screen.getByRole('complementary');
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Rename or merge #systems' }));
    const renameInput = within(sidebar).getByLabelText('Rename tag systems');
    fireEvent.change(renameInput, { target: { value: 'sqlite' } });
    fireEvent.submit(renameInput.closest('form')!);

    // Inline 1-click merge confirmation appears before mutating
    const confirmMergeBtn = within(sidebar).getByRole('button', { name: 'Confirm Merge' });
    expect(confirmMergeBtn).toBeTruthy();
    fireEvent.click(confirmMergeBtn);

    await waitFor(() => {
      expect(within(sidebar).queryByRole('button', { name: /^#systems\b/i })).toBeNull();
      expect(within(sidebar).getByRole('button', { name: /^#sqlite\b/i })).toBeTruthy();
    });

    // 4. Inline two-step Delete? [Confirm] [Cancel]
    const card2 = screen.getByText('Distributed Consensus').closest('article')!;
    fireEvent.click(within(card2).getByRole('button', { name: 'Delete Bookmark' }));
    expect(within(card2).getByText('Delete?')).toBeTruthy();
    fireEvent.click(within(card2).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Distributed Consensus')).toBeTruthy();

    fireEvent.click(within(card2).getByRole('button', { name: 'Delete Bookmark' }));
    fireEvent.click(within(card2).getByRole('button', { name: 'Confirm' }));

    await waitFor(() => {
      expect(screen.queryByText('Distributed Consensus')).toBeNull();
      // Orphan #distributed tag is immediately pruned from sidebar
      expect(within(sidebar).queryByRole('button', { name: /^#distributed\b/i })).toBeNull();
    });
  });

  it('shows conditional Failed Captures panel with Retry LLM and Dismiss, and opens/closes mobile slide-over drawer', async () => {
    const { repo } = setupRealBackend();

    const payloadJson = JSON.stringify({
      title: 'Checkpoint Saved Article',
      domain: 'blog.example.com',
      completeness: 'full',
    });

    const cap1 = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://blog.example.com/a',
      canonicalUrl: 'https://blog.example.com/a',
      nowMs: 1_700_000_001_000,
    });
    repo.markCaptureSummarizing(cap1.id, payloadJson, 1_700_000_002_000);
    repo.markCaptureFailed(cap1.id, 'llm_rate_limited', 'Gemini 429 rate limited', 1_700_000_003_000);

    const cap2 = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://blog.example.com/b',
      canonicalUrl: 'https://blog.example.com/b',
      nowMs: 1_700_000_004_000,
    });
    repo.markCaptureSummarizing(cap2.id, payloadJson, 1_700_000_005_000);
    repo.markCaptureFailed(cap2.id, 'llm_unavailable', 'Upstream timeout', 1_700_000_006_000);

    render(<App />);

    const failedBox = await screen.findByTestId('failed-captures-box');
    expect(within(failedBox).getByText('2 Failed Captures')).toBeTruthy();

    // Expand failed panel
    fireEvent.click(within(failedBox).getByRole('button', { name: /2 Failed Captures/i }));
    expect(within(failedBox).getByText('Gemini 429 rate limited')).toBeTruthy();

    // Retry first failed Capture -> preserves payload & removes from failed list
    const retryButtons = within(failedBox).getAllByRole('button', { name: /Retry LLM/i });
    fireEvent.click(retryButtons[0]!);

    await waitFor(() => {
      expect(within(failedBox).getByText('1 Failed Capture')).toBeTruthy();
    });

    // Dismiss remaining failed Capture -> box disappears completely!
    fireEvent.click(within(failedBox).getByRole('button', { name: 'Dismiss' }));

    await waitFor(() => {
      expect(screen.queryByTestId('failed-captures-box')).toBeNull();
    });

    // Mobile slide-over drawer opens and closes cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Open Tags drawer' }));
    const drawer = screen.getByRole('dialog', { name: 'Browse and filter Tags' });
    expect(drawer).toBeTruthy();

    fireEvent.click(within(drawer).getByRole('button', { name: 'Close Tags drawer' }));
    expect(screen.queryByRole('dialog', { name: 'Browse and filter Tags' })).toBeNull();
  });

  it('handles non-disruptive SSE live updates: slim active banner, smooth prepend at top unfiltered, and "N new Bookmarks" pill when scrolled or filtered', async () => {
    const { eventBus, seedBookmark } = setupRealBackend();

    seedBookmark({
      url: 'https://example.com/initial',
      title: 'Initial Bookmark',
      summary: 'Already saved.',
      tags: ['sqlite'],
      createdAt: 1_700_000_001_000,
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Initial Bookmark')).toBeTruthy();
    });

    // 1. Slim live banner during active Capture
    eventBus.emit('bookmark:capture_updated', {
      captureId: 500,
      status: 'extracting',
      kind: 'capture',
      targetBookmarkId: null,
      canonicalUrl: 'https://news.example.com/fresh',
    });

    await waitFor(() => {
      expect(screen.getByText(/Capturing news\.example\.com · Extracting…/i)).toBeTruthy();
    });

    // 2. Complete at top of unfiltered Newest first feed -> smoothly prepends!
    const createdAtTop = seedBookmark({
      url: 'https://news.example.com/fresh',
      title: 'Freshly Captured Article',
      summary: 'Arrived live over SSE.',
      tags: ['news'],
      createdAt: 1_700_000_005_000,
    });
    eventBus.emit('bookmark:capture_updated', {
      captureId: 500,
      status: 'completed',
      kind: 'capture',
      targetBookmarkId: createdAtTop.id,
      bookmarkId: createdAtTop.id,
      canonicalUrl: createdAtTop.canonicalUrl,
    });
    eventBus.emit('bookmark:created', { bookmark: createdAtTop });

    await waitFor(() => {
      expect(screen.getByText('Freshly Captured Article')).toBeTruthy();
      expect(screen.queryByText(/Capturing news\.example\.com/i)).toBeNull();
      expect(screen.queryByRole('button', { name: /new Bookmark/i })).toBeNull();
    });

    // 3. When user is scrolled down -> does NOT jump feed; shows clickable "N new Bookmarks" pill
    Object.defineProperty(window, 'scrollY', { value: 450, writable: true, configurable: true });

    const createdWhileScrolled = seedBookmark({
      url: 'https://news.example.com/while-reading',
      title: 'Arrived While Reading Below',
      summary: 'Must wait for user click.',
      tags: ['news'],
      createdAt: 1_700_000_009_000,
    });
    eventBus.emit('bookmark:created', { bookmark: createdWhileScrolled });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '1 new Bookmark' })).toBeTruthy();
    });
    expect(screen.queryByText('Arrived While Reading Below')).toBeNull();

    // Clicking the pill loads the new Bookmark cleanly
    fireEvent.click(screen.getByRole('button', { name: '1 new Bookmark' }));

    await waitFor(() => {
      expect(screen.getByText('Arrived While Reading Below')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /new Bookmark/i })).toBeNull();
    });
  });

  it('shows "N new Bookmarks" pill when filtered or editing inline and updates Re-extract card live on bookmark:updated', async () => {
    const { eventBus, repo, seedBookmark } = setupRealBackend();

    const bm1 = seedBookmark({
      url: 'https://example.com/filtered-base',
      title: 'SQLite Base Article',
      summary: 'Covers WAL mode.',
      tags: ['sqlite'],
      createdAt: 1_700_000_001_000,
    });

    // Seed a Partial bookmark to verify live Re-extract upgrade UX
    const partialCap = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://medium.com/upgrade-me',
      canonicalUrl: 'https://medium.com/upgrade-me',
      nowMs: 1_700_000_002_000,
    });
    const partialBm = repo.completeCaptureWithBookmark({
      captureId: partialCap.id,
      canonicalUrl: 'https://medium.com/upgrade-me',
      rawUrl: 'https://medium.com/upgrade-me',
      resolvedUrl: null,
      domain: 'medium.com',
      platform: 'medium',
      title: 'Upgradeable Essay',
      summary: 'Partial preview only.',
      userNote: null,
      author: null,
      publishedAt: null,
      completeness: 'partial',
      completenessReason: 'paywalled',
      extractorUsed: 'stage1:medium',
      tags: ['sqlite'],
      nowMs: 1_700_000_003_000,
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('SQLite Base Article')).toBeTruthy();
      expect(screen.getByText('Upgradeable Essay')).toBeTruthy();
    });

    // Click Re-extract on Partial card -> shows spinner state ("Re-extracting…")
    const partialCard = screen.getByText('Upgradeable Essay').closest('article')!;
    fireEvent.click(within(partialCard).getByRole('button', { name: 'Re-extract' }));
    await waitFor(() => {
      expect(within(partialCard).getByRole('button', { name: /Re-extracting/i })).toBeTruthy();
      expect(screen.getByText(/Re-extract queued/i)).toBeTruthy();
    });

    // SSE bookmark:updated upgrades card to Full -> badge/button disappear & toast appears
    eventBus.emit('bookmark:updated', {
      bookmark: {
        ...partialBm,
        completeness: 'full',
        completenessReason: null,
        summary: 'Full article summary extracted!',
      },
      upgraded: true,
    });

    await waitFor(() => {
      expect(within(partialCard).queryByText('Partial')).toBeNull();
      expect(within(partialCard).queryByRole('button', { name: /Re-extract/i })).toBeNull();
      expect(screen.getByText(/upgraded Bookmark to Full/i)).toBeTruthy();
    });

    // Activate Tag filter (#sqlite) -> incoming SSE bookmark:created must show pill, not jump feed
    const sidebar = screen.getByRole('complementary');
    fireEvent.click(within(sidebar).getByRole('button', { name: /^#sqlite\b/i }));

    await waitFor(() => {
      expect(window.location.search).toContain('tags=sqlite');
    });

    const newItem = seedBookmark({
      url: 'https://example.com/unrelated',
      title: 'Unrelated New Capture',
      summary: 'New item while filtered.',
      tags: ['rust'],
      createdAt: 1_700_000_009_000,
    });
    eventBus.emit('bookmark:created', { bookmark: newItem });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '1 new Bookmark' })).toBeTruthy();
    });
    expect(screen.queryByText('Unrelated New Capture')).toBeNull();

    // Verify inline Tag input pauses auto-prepend even on unfiltered top feed
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    await waitFor(() => {
      expect(window.location.search).toBe('');
    });

    const baseCard = screen.getByText('SQLite Base Article').closest('article')!;
    fireEvent.click(within(baseCard).getByRole('button', { name: 'Tag' }));
    expect(within(baseCard).getByLabelText('Add Tag name')).toBeTruthy();

    const whileEditingItem = seedBookmark({
      url: 'https://example.com/during-edit',
      title: 'Arrived During Tag Edit',
      summary: 'Must not interrupt inline Tag input.',
      tags: ['notes'],
      createdAt: 1_700_000_012_000,
    });
    eventBus.emit('bookmark:created', { bookmark: whileEditingItem });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '1 new Bookmark' })).toBeTruthy();
    });
    expect(screen.queryByText('Arrived During Tag Edit')).toBeNull();
    expect(bm1.id).toBeGreaterThan(0);
  });

  it('renders subtle sidebar health warnings when /api/status reports stale backup or low disk and hides them completely when healthy', async () => {
    const ONE_HOUR_MS = 60 * 60 * 1000;
    const ONE_GIB = 1024 ** 3;
    const nowMs = Date.parse('2026-05-10T12:00:00Z');
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nia-web-ops-'));
    cleanups.push(() => fs.rmSync(backupDir, { recursive: true, force: true }));

    const testDb = createTestDatabase('nia-web-ops-db-');
    cleanups.push(() => testDb.cleanup());

    // Start healthy: fresh 2h-old backup & 50 GB free / 100 GB total
    fs.writeFileSync(
      path.join(backupDir, 'last-backup.json'),
      JSON.stringify({
        timestamp: new Date(nowMs - 2 * ONE_HOUR_MS).toISOString(),
        status: 'ok',
        sizeBytes: 16_384,
        filename: 'nia-fresh.db.gz',
        remoteSyncStatus: 'skipped',
      }),
    );

    let diskSample = { totalBytes: 100 * ONE_GIB, freeBytes: 50 * ONE_GIB };
    const clock = new FakeClock(nowMs);
    const shell = createAssistantShell({
      db: testDb.db,
      sqlite: testDb.sqlite,
      allowedTelegramUserId: 123_456,
      telegram: new FakeTelegramApiClient(123_456),
      llm: new FakeLlmClient(() => ({ title: 'T', summary: 'S', tags: ['a'] })),
      capabilities: (ctx) => [
        createBookmarkCapability({
          db: ctx.db,
          sqlite: ctx.sqlite,
          llm: ctx.llm,
          eventBus: ctx.eventBus,
          telegram: ctx.telegram,
          statusReplies: ctx.statusReplies,
          clock: ctx.clock,
          autoStartWorker: false,
          onOpsAlert: ctx.recordOpsAlert,
        }),
      ],
      clock,
      autoStartOpsMonitor: false,
      telegramPacer: false,
      sseHeartbeatMs: 0,
      ops: {
        databasePath: testDb.dbPath,
        backupDir,
        dataDir: backupDir,
        getDiskStats: () => diskSample,
      },
    });
    cleanups.push(() => {
      void shell.stop();
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      const absUrl = urlStr.startsWith('http') ? urlStr : `http://127.0.0.1:3000${urlStr}`;
      const { signal: _jsdomSignal, ...rest } = init ?? {};
      return shell.app.request(absUrl, rest);
    }) as typeof fetch;

    globalThis.EventSource = class extends FakeEventSource {
      constructor(url: string) {
        super(url, shell.eventBus);
      }
    } as unknown as typeof EventSource;

    // 1. Healthy state -> ops warnings slot is completely absent from DOM
    const { unmount } = render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/Tag Dashboard/i)).toBeTruthy();
    });
    expect(screen.queryByTestId('ops-warnings')).toBeNull();
    unmount();

    // 2. Degraded state: stale backup (>36h) + low disk (<1 GB) -> subtle sidebar warning renders
    fs.writeFileSync(
      path.join(backupDir, 'last-backup.json'),
      JSON.stringify({
        timestamp: new Date(nowMs - 42 * ONE_HOUR_MS).toISOString(),
        status: 'ok',
        sizeBytes: 16_384,
        filename: 'nia-stale.db.gz',
        remoteSyncStatus: 'skipped',
      }),
    );
    diskSample = { totalBytes: 20 * ONE_GIB, freeBytes: Math.floor(0.6 * ONE_GIB) };

    render(<App />);
    const warningBox = await screen.findByTestId('ops-warnings');
    expect(within(warningBox).getByText(/Backup stale/i)).toBeTruthy();
    expect(within(warningBox).getByText(/Low disk space/i)).toBeTruthy();
  });

  it('clears Re-extracting spinner and fires unchanged/upgrade toasts end-to-end against real Capture worker SSE events', async () => {
    const testDb = createTestDatabase('nia-web-reextract-sse-');
    cleanups.push(() => testDb.cleanup());

    let extractMode: 'partial' | 'full' = 'partial';
    const clock = new FakeClock(1_700_000_000_000);
    let bookmarkCap!: ReturnType<typeof createBookmarkCapability>;

    const shell = createAssistantShell({
      db: testDb.db,
      sqlite: testDb.sqlite,
      allowedTelegramUserId: 123_456,
      telegram: new FakeTelegramApiClient(123_456),
      llm: new FakeLlmClient(() => ({
        title: 'Recovered Full Guide',
        summary: 'Full article body recovered via Re-extract.',
        tags: ['sqlite', 'recovered-tag'],
      })),
      capabilities: (ctx) => {
        bookmarkCap = createBookmarkCapability({
          db: ctx.db,
          sqlite: ctx.sqlite,
          llm: ctx.llm,
          eventBus: ctx.eventBus,
          telegram: ctx.telegram,
          statusReplies: ctx.statusReplies,
          clock: ctx.clock,
          autoStartWorker: false,
          extractionPorts: {
            dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          },
          platformAdapters: {
            medium: async (adapterCtx) => {
              if (extractMode === 'partial') {
                return {
                  rawUrl: adapterCtx.rawUrl,
                  canonicalUrl: adapterCtx.canonicalUrl,
                  resolvedUrl: null,
                  resolvedCanonicalUrl: null,
                  domain: adapterCtx.domain,
                  platform: 'medium',
                  title: 'Preview',
                  description: 'Short preview only.',
                  author: null,
                  publishedAt: null,
                  extractedText: 'Short preview only.',
                  userNote: adapterCtx.userNote,
                  completeness: 'partial',
                  completenessReason: 'paywalled',
                  extractorUsed: 'stage1:medium',
                };
              }
              return {
                rawUrl: adapterCtx.rawUrl,
                canonicalUrl: adapterCtx.canonicalUrl,
                resolvedUrl: null,
                resolvedCanonicalUrl: null,
                domain: adapterCtx.domain,
                platform: 'medium',
                title: 'Recovered Full Guide',
                description: null,
                author: null,
                publishedAt: null,
                extractedText:
                  'Full article body recovered via real Capture worker Re-extract flow. '.repeat(6),
                userNote: adapterCtx.userNote,
                completeness: 'full',
                completenessReason: null,
                extractorUsed: 'stage1:medium',
              };
            },
          },
          onOpsAlert: ctx.recordOpsAlert,
        });
        return [bookmarkCap];
      },
      clock,
      autoStartOpsMonitor: false,
      telegramPacer: false,
      sseHeartbeatMs: 0,
    });
    cleanups.push(() => {
      void shell.stop();
    });

    const repo = bookmarkCap.repository!;
    const initCap = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://medium.com/real-reextract',
      canonicalUrl: 'https://medium.com/real-reextract',
      nowMs: clock.now(),
    });
    repo.completeCaptureWithBookmark({
      captureId: initCap.id,
      canonicalUrl: 'https://medium.com/real-reextract',
      rawUrl: 'https://medium.com/real-reextract',
      resolvedUrl: null,
      domain: 'medium.com',
      platform: 'medium',
      title: 'Partial Essay',
      summary: 'Only preview available.',
      userNote: null,
      author: null,
      publishedAt: null,
      completeness: 'partial',
      completenessReason: 'paywalled',
      extractorUsed: 'stage1:medium',
      tags: ['sqlite'],
      nowMs: clock.advance(1000),
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      const absUrl = urlStr.startsWith('http') ? urlStr : `http://127.0.0.1:3000${urlStr}`;
      const { signal: _jsdomSignal, ...rest } = init ?? {};
      return shell.app.request(absUrl, rest);
    }) as typeof fetch;

    globalThis.EventSource = class extends FakeEventSource {
      constructor(url: string) {
        super(url, shell.eventBus);
      }
    } as unknown as typeof EventSource;

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Partial Essay')).toBeTruthy();
    });

    const card = screen.getByText('Partial Essay').closest('article')!;

    // 1. Unchanged Re-extract: real worker runs -> spinner clears AND unchanged toast fires!
    fireEvent.click(within(card).getByRole('button', { name: 'Re-extract' }));
    await waitFor(() => {
      expect(within(card).getByRole('button', { name: /Re-extracting/i })).toBeTruthy();
    });

    await bookmarkCap.worker!.drain();

    await waitFor(() => {
      expect(within(card).getByRole('button', { name: 'Re-extract' })).toBeTruthy();
      expect(screen.getByText(/Extraction Completeness unchanged/i)).toBeTruthy();
    });

    // 2. Upgraded Re-extract: real worker upgrades partial -> full -> spinner clears, toast fires, tags & card update!
    extractMode = 'full';
    fireEvent.click(within(card).getByRole('button', { name: 'Re-extract' }));
    await waitFor(() => {
      expect(within(card).getByRole('button', { name: /Re-extracting/i })).toBeTruthy();
    });

    await bookmarkCap.worker!.drain();

    await waitFor(() => {
      expect(screen.getByText('Recovered Full Guide')).toBeTruthy();
      expect(screen.getByText(/upgraded Bookmark to Full/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Re-extract/i })).toBeNull();
    });
    const sidebar = screen.getByRole('complementary');
    await waitFor(() => {
      expect(within(sidebar).getByRole('button', { name: /^#recovered-tag\b/i })).toBeTruthy();
    });
  });
});
