// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../web/src/App';

describe('Tag Dashboard SPA (Tracer Bullet)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('redirects / to /bookmarks, hides multi-Capability navigation when only Bookmark is registered, and renders Bookmarks from GET /api/bookmarks', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/capabilities') {
        return new Response(
          JSON.stringify({
            capabilities: [
              {
                id: 'bookmarks',
                name: 'Bookmarks',
                description: 'Capture URLs into concise summaries and normalized Tags for recall.',
                routePath: '/bookmarks',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === '/api/bookmarks') {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 1,
                canonicalUrl: 'https://systems.example.com/sqlite-queues',
                rawUrl: 'https://systems.example.com/sqlite-queues',
                resolvedUrl: null,
                domain: 'systems.example.com',
                platform: 'web',
                title: 'Designing Durable SQLite Queues',
                summary: 'Atomic BEGIN IMMEDIATE transactions keep single-process queues crash-safe.',
                userNote: 'Must read for Nia architecture',
                author: 'Grace Hopper',
                publishedAt: null,
                completeness: 'full',
                completenessReason: null,
                extractorUsed: 'stage2:http+defuddle',
                tags: [
                  { id: 1, name: 'sqlite' },
                  { id: 2, name: 'local-first' },
                ],
                createdAt: 1_700_000_000_000,
                updatedAt: 1_700_000_000_000,
              },
              {
                id: 2,
                canonicalUrl: 'http://192.168.1.1/dns',
                rawUrl: 'http://192.168.1.1/dns',
                resolvedUrl: null,
                domain: '192.168.1.1',
                platform: 'web',
                title: 'Home Router Settings',
                summary: 'Saved local router DNS settings page.',
                userNote: 'DNS settings',
                author: null,
                publishedAt: null,
                completeness: 'metadata_only',
                completenessReason: 'ssrf_blocked',
                extractorUsed: 'stage0:ssrf-guard',
                tags: [{ id: 3, name: 'homelab' }],
                createdAt: 1_700_000_001_000,
                updatedAt: 1_700_000_001_000,
              },
            ],
            nextCursor: null,
            totalMatching: 2,
            completenessCounts: { all: 2, full: 1, partial: 0, metadata_only: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    });

    globalThis.fetch = fetchMock as typeof fetch;

    render(<App />);

    await waitFor(() => {
      expect(window.location.pathname).toBe('/bookmarks');
      expect(screen.getByText('Designing Durable SQLite Queues')).toBeTruthy();
    });

    // Multi-Capability navigation chrome stays hidden when only Bookmark is registered
    expect(screen.queryByRole('navigation', { name: 'Capabilities' })).toBeNull();

    // Renders summary, userNote, Tags, and non-Full Extraction Completeness badge
    expect(
      screen.getByText('Atomic BEGIN IMMEDIATE transactions keep single-process queues crash-safe.'),
    ).toBeTruthy();
    expect(screen.getByText(/Must read for Nia architecture/)).toBeTruthy();
    expect(screen.getByText('#sqlite')).toBeTruthy();
    expect(screen.getByText('#local-first')).toBeTruthy();
    const routerCard = screen.getByText('Home Router Settings').closest('article')!;
    expect(within(routerCard).getByText('Metadata-Only')).toBeTruthy();
  });

  it('shows multi-Capability navigation chrome when more than one Capability is registered', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/capabilities') {
        return new Response(
          JSON.stringify({
            capabilities: [
              { id: 'bookmarks', name: 'Bookmarks', description: 'Bookmarks', routePath: '/bookmarks' },
              { id: 'notes', name: 'Notes', description: 'Notes', routePath: '/notes' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === '/api/bookmarks') {
        return new Response(
          JSON.stringify({
            items: [],
            nextCursor: null,
            totalMatching: 0,
            completenessCounts: { all: 0, full: 0, partial: 0, metadata_only: 0 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    });

    globalThis.fetch = fetchMock as typeof fetch;

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('navigation', { name: 'Capabilities' })).toBeTruthy();
    });
    expect(screen.getByText('Bookmarks')).toBeTruthy();
    expect(screen.getByText('Notes')).toBeTruthy();
  });
});
