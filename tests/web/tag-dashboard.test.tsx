// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../web/src/App';

interface MockApiState {
  bookmarks: Array<{
    id: number;
    canonicalUrl: string;
    rawUrl: string;
    resolvedUrl: string | null;
    domain: string;
    platform: string;
    title: string;
    summary: string;
    userNote: string | null;
    author: string | null;
    publishedAt: number | null;
    completeness: 'full' | 'partial' | 'metadata_only';
    completenessReason: string | null;
    extractorUsed: string;
    tags: Array<{ id: number; name: string }>;
    createdAt: number;
    updatedAt: number;
  }>;
  tags: Array<{ id: number; name: string; count: number }>;
  failedCaptures: Array<{
    id: number;
    kind: 'capture' | 'reextract';
    targetBookmarkId: number | null;
    rawUrl: string;
    canonicalUrl: string;
    domain: string;
    titleHint: string;
    userNote: string | null;
    completenessPreview: 'full' | 'partial' | 'metadata_only' | null;
    errorCode: string | null;
    errorMessage: string | null;
    attemptCount: number;
    createdAt: number;
    updatedAt: number;
  }>;
  nextCursor?: string | null;
}

function makeDefaultState(): MockApiState {
  return {
    bookmarks: [
      {
        id: 10,
        canonicalUrl: 'https://systems.example.com/sqlite-wal',
        rawUrl: 'https://systems.example.com/sqlite-wal',
        resolvedUrl: null,
        domain: 'systems.example.com',
        platform: 'web',
        title: 'SQLite WAL Deep Dive',
        summary: 'WAL enables concurrent readers.\n- Uses write-ahead log\n- Avoids reader blocking',
        userNote: 'Check checkpoint pragma',
        author: 'Ada',
        publishedAt: null,
        completeness: 'full',
        completenessReason: null,
        extractorUsed: 'stage2:http+defuddle',
        tags: [
          { id: 1, name: 'sqlite' },
          { id: 2, name: 'systems' },
        ],
        createdAt: 1_700_000_002_000,
        updatedAt: 1_700_000_002_000,
      },
      {
        id: 11,
        canonicalUrl: 'https://medium.com/paywalled-essay',
        rawUrl: 'https://medium.com/paywalled-essay',
        resolvedUrl: null,
        domain: 'medium.com',
        platform: 'medium',
        title: 'Paywalled Architecture Essay',
        summary: 'Only the opening teaser was accessible.',
        userNote: null,
        author: null,
        publishedAt: null,
        completeness: 'partial',
        completenessReason: 'paywalled',
        extractorUsed: 'stage1:medium',
        tags: [{ id: 1, name: 'sqlite' }],
        createdAt: 1_700_000_001_000,
        updatedAt: 1_700_000_001_000,
      },
      {
        id: 12,
        canonicalUrl: 'https://instagram.com/reel/abc',
        rawUrl: 'https://instagram.com/reel/abc',
        resolvedUrl: null,
        domain: 'instagram.com',
        platform: 'instagram',
        title: 'Instagram Reel',
        summary: 'Saved URL and note only.',
        userNote: 'Great CSS animation trick',
        author: null,
        publishedAt: null,
        completeness: 'metadata_only',
        completenessReason: 'login_wall',
        extractorUsed: 'stage4:no-denial',
        tags: [{ id: 3, name: 'css' }],
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    ],
    tags: [
      { id: 1, name: 'sqlite', count: 2 },
      { id: 2, name: 'systems', count: 1 },
      { id: 3, name: 'css', count: 1 },
    ],
    failedCaptures: [],
    nextCursor: null,
  };
}

function createMockFetch(state: MockApiState) {
  const requests: Array<{ url: string; method: string; body?: unknown }> = [];

  const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    const parsedBody =
      typeof init?.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) : undefined;
    requests.push({ url: urlStr, method, body: parsedBody });

    const parsedUrl = new URL(urlStr, 'http://127.0.0.1:3000');
    const { pathname, searchParams } = parsedUrl;

    if (pathname === '/api/capabilities') {
      return new Response(
        JSON.stringify({
          capabilities: [
            {
              id: 'bookmarks',
              name: 'Bookmarks',
              description: 'Bookmarks',
              routePath: '/bookmarks',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (pathname === '/api/status') {
      return new Response(JSON.stringify({ ok: true, capabilities: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (pathname === '/api/bookmarks/tags' && method === 'GET') {
      return new Response(JSON.stringify({ tags: state.tags }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (pathname === '/api/bookmarks/captures/failed' && method === 'GET') {
      return new Response(JSON.stringify({ captures: state.failedCaptures }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    const reextractMatch = pathname.match(/^\/api\/bookmarks\/(\d+)\/reextract$/);
    if (reextractMatch && method === 'POST') {
      const bmId = Number(reextractMatch[1]);
      return new Response(
        JSON.stringify({
          capture: { id: 901, kind: 'reextract', targetBookmarkId: bmId, status: 'queued' },
          alreadyActive: false,
        }),
        { status: 202, headers: { 'content-type': 'application/json' } },
      );
    }

    const singleMatch = pathname.match(/^\/api\/bookmarks\/(\d+)$/);
    if (singleMatch && method === 'GET') {
      const bmId = Number(singleMatch[1]);
      const found = state.bookmarks.find((b) => b.id === bmId);
      if (!found) return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
      return new Response(JSON.stringify({ bookmark: found }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (pathname === '/api/bookmarks' && method === 'GET') {
      const cursor = searchParams.get('cursor');
      let items = [...state.bookmarks];
      const tagsParam = searchParams.get('tags');
      const mode = searchParams.get('mode') ?? 'and';
      const completeness = searchParams.get('completeness') ?? 'all';
      const q = searchParams.get('q')?.trim().toLowerCase() ?? '';

      if (completeness !== 'all') {
        items = items.filter((b) => b.completeness === completeness);
      }
      if (tagsParam) {
        const wanted = tagsParam.split(',').filter(Boolean);
        items = items.filter((b) => {
          const names = b.tags.map((t) => t.name);
          return mode === 'or'
            ? wanted.some((w) => names.includes(w))
            : wanted.every((w) => names.includes(w));
        });
      }
      if (q) {
        items = items.filter(
          (b) =>
            b.title.toLowerCase().includes(q) ||
            b.summary.toLowerCase().includes(q) ||
            (b.userNote?.toLowerCase().includes(q) ?? false) ||
            b.tags.some((t) => t.name.includes(q)),
        );
      }

      if (cursor === 'page-2') {
        return new Response(
          JSON.stringify({
            items: [
              {
                ...state.bookmarks[0]!,
                id: 99,
                title: 'Loaded Page Two Bookmark',
              },
            ],
            nextCursor: null,
            totalMatching: items.length + 1,
            completenessCounts: {
              all: state.bookmarks.length + 1,
              full: 2,
              partial: 1,
              metadata_only: 1,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({
          items,
          nextCursor: state.nextCursor ?? null,
          totalMatching: items.length,
          completenessCounts: {
            all: state.bookmarks.length,
            full: state.bookmarks.filter((b) => b.completeness === 'full').length,
            partial: state.bookmarks.filter((b) => b.completeness === 'partial').length,
            metadata_only: state.bookmarks.filter((b) => b.completeness === 'metadata_only').length,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
  });

  return { mockFetch, requests };
}

describe('Tag Dashboard Variant A UI — Core Layout, Filtering, Deep Links & Debounced Search', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.history.replaceState(null, '', '/bookmarks');
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('keeps Full cards visually quiet while showing Partial/Metadata-Only badges, reasons, inline Re-extract, parsed bullets, and verbatim userNote', async () => {
    const state = makeDefaultState();
    const { mockFetch, requests } = createMockFetch(state);
    globalThis.fetch = mockFetch as typeof fetch;

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('SQLite WAL Deep Dive')).toBeTruthy();
    });

    // Full card stays visually quiet (no Full badge clutter, no Re-extract button)
    const fullCard = screen.getByText('SQLite WAL Deep Dive').closest('article')!;
    expect(within(fullCard).queryByText('Full')).toBeNull();
    expect(within(fullCard).queryByRole('button', { name: /Re-extract/i })).toBeNull();
    // Parsed summary bullets & verbatim userNote render cleanly
    expect(within(fullCard).getByText('Uses write-ahead log')).toBeTruthy();
    expect(within(fullCard).getByText('Avoids reader blocking')).toBeTruthy();
    expect(within(fullCard).getByText(/Check checkpoint pragma/)).toBeTruthy();

    // Partial card shows amber badge, human-readable reason, and Re-extract trigger
    const partialCard = screen.getByText('Paywalled Architecture Essay').closest('article')!;
    expect(within(partialCard).getByText('Partial')).toBeTruthy();
    expect(within(partialCard).getByText('Paywalled preview only')).toBeTruthy();
    const reextractBtn = within(partialCard).getByRole('button', { name: /Re-extract/i });
    fireEvent.click(reextractBtn);

    await waitFor(() => {
      expect(
        requests.some(
          (r) => r.method === 'POST' && r.url.endsWith('/api/bookmarks/11/reextract'),
        ),
      ).toBe(true);
    });

    // Metadata-Only card shows rose badge, human-readable reason, and Re-extract button
    const metaCard = screen.getByText('Instagram Reel').closest('article')!;
    expect(within(metaCard).getByText('Metadata-Only')).toBeTruthy();
    expect(within(metaCard).getByText('Login wall — URL & note saved')).toBeTruthy();
    expect(within(metaCard).getByRole('button', { name: /Re-extract/i })).toBeTruthy();
  });

  it('syncs multi-Tag AND/OR toggle and Extraction Completeness filters to URL query params and refetches', async () => {
    const state = makeDefaultState();
    const { mockFetch } = createMockFetch(state);
    globalThis.fetch = mockFetch as typeof fetch;

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('SQLite WAL Deep Dive')).toBeTruthy();
    });

    const sidebar = screen.getByRole('complementary');
    // Select #sqlite and #css -> default mode is AND -> 0 matches
    fireEvent.click(within(sidebar).getByRole('button', { name: /^#sqlite\b/i }));
    fireEvent.click(within(sidebar).getByRole('button', { name: /^#css\b/i }));

    await waitFor(() => {
      expect(window.location.search).toContain('tags=sqlite%2Ccss');
      expect(screen.getByText(/No Bookmarks match/i)).toBeTruthy();
    });

    // Toggle to OR -> both #sqlite and #css Bookmarks appear
    fireEvent.click(within(sidebar).getByRole('button', { name: 'OR' }));

    await waitFor(() => {
      expect(window.location.search).toContain('mode=or');
      expect(screen.getByText('SQLite WAL Deep Dive')).toBeTruthy();
      expect(screen.getByText('Instagram Reel')).toBeTruthy();
    });
  });

  it('debounces FTS5 search by ~200 ms and syncs q to URL query string', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = makeDefaultState();
    const { mockFetch, requests } = createMockFetch(state);
    globalThis.fetch = mockFetch as typeof fetch;

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('SQLite WAL Deep Dive')).toBeTruthy();
    });

    const initialBookmarkFetches = requests.filter((r) =>
      r.url.startsWith('/api/bookmarks?'),
    ).length;

    const searchInput = screen.getByPlaceholderText(/Search Bookmarks/i);
    fireEvent.change(searchInput, { target: { value: 's' } });
    fireEvent.change(searchInput, { target: { value: 'sq' } });
    fireEvent.change(searchInput, { target: { value: 'sqlite' } });

    // Before 200ms debounce expires, no new search request should have fired
    await act(async () => {
      vi.advanceTimersByTime(120);
    });
    const duringDebounce = requests.filter((r) =>
      r.url.includes('q=sqlite'),
    ).length;
    expect(duringDebounce).toBe(0);

    // After 200ms debounce, exactly one debounced request fires and URL syncs
    await act(async () => {
      vi.advanceTimersByTime(120);
    });

    await waitFor(() => {
      expect(requests.filter((r) => r.url.includes('q=sqlite')).length).toBe(1);
      expect(window.location.search).toContain('q=sqlite');
    });
    expect(initialBookmarkFetches).toBeGreaterThanOrEqual(0);
  });

  it('supports /bookmarks/:id deep-link focus and cursor Load more pagination', async () => {
    const state = makeDefaultState();
    state.nextCursor = 'page-2';
    const { mockFetch } = createMockFetch(state);
    globalThis.fetch = mockFetch as typeof fetch;

    // Deep-link to /bookmarks/11
    window.history.replaceState(null, '', '/bookmarks/11');
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Paywalled Architecture Essay')).toBeTruthy();
      expect(screen.getByRole('button', { name: /Back to all Bookmarks/i })).toBeTruthy();
    });
    expect(screen.queryByText('SQLite WAL Deep Dive')).toBeNull();

    // Navigate back to full feed and click Load more
    fireEvent.click(screen.getByRole('button', { name: /Back to all Bookmarks/i }));

    await waitFor(() => {
      expect(window.location.pathname).toBe('/bookmarks');
      expect(screen.getByRole('button', { name: /Load more/i })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /Load more/i }));

    await waitFor(() => {
      expect(screen.getByText('Loaded Page Two Bookmark')).toBeTruthy();
    });
  });
});
