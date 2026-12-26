/**
 * Slim Playwright E2E smoke test for Ticket #23:
 * Boots the compiled Tag Dashboard SPA (`dist/web`) against a real loopback Hono server
 * (`127.0.0.1:0`) backed by a temp SQLite + FTS5 database, and verifies end-to-end:
 *   1. Redirect `/` -> `/bookmarks` and initial editorial cards
 *   2. Multi-Tag filtering + URL query-param persistence across full page reload
 *   3. 200 ms debounced FTS5 search
 *   4. Inline `+ Tag` add and `×` remove persisting across reload
 *
 * Run after `npm run build`:
 *   npx tsx tests/e2e/dashboard-smoke.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createBookmarkRepository } from '../../src/capabilities/bookmark/repository.js';
import { createBookmarkRouter } from '../../src/capabilities/bookmark/router.js';
import type { Capability } from '../../src/shell/capability.js';
import { createShellEventBus } from '../../src/shell/events.js';
import { createShellApp } from '../../src/shell/http.js';
import { collectShellStatusReport } from '../../src/shell/ops.js';
import { createTestDatabase } from '../helpers/test-db.js';

interface MinimalPlaywrightPage {
  goto(url: string, options?: { waitUntil?: string }): Promise<unknown>;
  reload(options?: { waitUntil?: string }): Promise<unknown>;
  url(): string;
  waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>;
  getByText(text: string | RegExp): MinimalPlaywrightLocator;
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): MinimalPlaywrightLocator;
  getByPlaceholder(text: string | RegExp): MinimalPlaywrightLocator;
  getByLabel(text: string | RegExp): MinimalPlaywrightLocator;
  locator(selector: string): MinimalPlaywrightLocator;
}

interface MinimalPlaywrightLocator {
  first(): MinimalPlaywrightLocator;
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  press(key: string): Promise<void>;
  waitFor(options?: { state?: 'visible' | 'hidden' | 'detached'; timeout?: number }): Promise<void>;
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): MinimalPlaywrightLocator;
  getByLabel(text: string | RegExp): MinimalPlaywrightLocator;
}

interface MinimalPlaywrightBrowser {
  newPage(): Promise<MinimalPlaywrightPage>;
  close(): Promise<void>;
}

interface MinimalPlaywrightModule {
  chromium: {
    launch(options?: { headless?: boolean }): Promise<MinimalPlaywrightBrowser>;
  };
}

async function loadPlaywright(): Promise<MinimalPlaywrightModule> {
  for (const pkg of ['playwright', 'playwright-core']) {
    try {
      const mod = (await import(pkg)) as unknown as MinimalPlaywrightModule;
      if (typeof mod?.chromium?.launch === 'function') return mod;
    } catch {
      // Try next package name
    }
  }
  throw new Error(
    'Playwright package not installed. Install `playwright` or `playwright-core` to execute the E2E smoke test.',
  );
}

async function runSmokeTest(): Promise<void> {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const staticDir = path.join(repoRoot, 'dist/web');
  if (!fs.existsSync(path.join(staticDir, 'index.html'))) {
    throw new Error('Compiled SPA not found in dist/web. Run `npm run build` first.');
  }

  const testDb = createTestDatabase('nia-e2e-');
  const eventBus = createShellEventBus();
  const repo = createBookmarkRepository(testDb.db, testDb.sqlite);

  const seed = (url: string, title: string, summary: string, tags: string[], createdAt: number) => {
    const cap = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: url,
      canonicalUrl: url,
      nowMs: createdAt - 1000,
    });
    return repo.completeCaptureWithBookmark({
      captureId: cap.id,
      canonicalUrl: url,
      rawUrl: url,
      resolvedUrl: null,
      domain: new URL(url).hostname,
      platform: 'web',
      title,
      summary,
      userNote: null,
      author: null,
      publishedAt: null,
      completeness: 'full',
      completenessReason: null,
      extractorUsed: 'stage2:http+defuddle',
      tags,
      nowMs: createdAt,
    });
  };

  seed(
    'https://systems.example.com/sqlite-wal',
    'SQLite WAL Architecture',
    'Write-ahead logging enables concurrent reads.\n- Atomic commits\n- Fast checkpoints',
    ['sqlite', 'systems'],
    1_700_000_002_000,
  );
  seed(
    'https://rust.example.com/async',
    'Rust Async Runtime Notes',
    'Work-stealing executors and structured concurrency.',
    ['rust'],
    1_700_000_001_000,
  );

  const capability: Capability = {
    metadata: {
      id: 'bookmarks',
      name: 'Bookmarks',
      description: 'Bookmarks',
      routePath: '/bookmarks',
    },
    router: createBookmarkRouter({ repository: repo, eventBus }),
    getStatus: () => ({
      ok: true,
      summary: `${repo.getCounts().bookmarkCount} Bookmarks`,
      metrics: { ...repo.getStatusMetrics() },
    }),
  };

  const shutdownController = new AbortController();
  const app = createShellApp({
    sqlite: testDb.sqlite,
    capabilities: [capability],
    staticDir,
    eventBus,
    sseHeartbeatMs: 0,
    shutdownSignal: shutdownController.signal,
    getStatusReport: () =>
      collectShellStatusReport({
        sqlite: testDb.sqlite,
        capabilities: [capability],
        databasePath: testDb.dbPath,
        getDiskStats: () => ({ totalBytes: 100 * 1024 ** 3, freeBytes: 50 * 1024 ** 3 }),
        getPollerHealth: () => ({
          running: true,
          lastPollAt: Date.now(),
          lastUpdateId: null,
          conflictStreak: 0,
          consecutiveErrors: 0,
          lastError: null,
          lastErrorAt: null,
        }),
      }),
  });

  let server!: ReturnType<typeof serve>;
  const boundPort = await new Promise<number>((resolve, reject) => {
    server = serve(
      {
        fetch: app.fetch,
        hostname: '127.0.0.1',
        port: 0,
      },
      (info) => {
        resolve(info.port);
      },
    );
    server.once('error', reject);
  });

  let browser: MinimalPlaywrightBrowser | null = null;
  try {
    const baseUrl = `http://127.0.0.1:${boundPort}`;

    const playwright = await loadPlaywright();
    browser = await playwright.chromium.launch({ headless: true });
    const page = await browser.newPage();

    // 1. Root redirects to /bookmarks, renders both seeded cards, and hides ops warnings when healthy
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.getByText('SQLite WAL Architecture').waitFor({ state: 'visible', timeout: 10000 });
    await page.getByText('Rust Async Runtime Notes').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('[data-testid="ops-warnings"]').waitFor({ state: 'detached', timeout: 2000 });
    assert.ok(page.url().endsWith('/bookmarks'), `Expected /bookmarks redirect, got ${page.url()}`);

    // 2. Tag filtering syncs to URL and persists across reload
    await page.locator('aside').getByRole('button', { name: /^#sqlite\b/i }).click();
    await page.getByText('Rust Async Runtime Notes').waitFor({ state: 'hidden', timeout: 10000 });
    assert.ok(page.url().includes('tags=sqlite'), `Expected tags=sqlite in URL, got ${page.url()}`);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('SQLite WAL Architecture').waitFor({ state: 'visible', timeout: 10000 });
    await page.getByText('Rust Async Runtime Notes').waitFor({ state: 'hidden', timeout: 10000 });

    // Clear filter and test debounced FTS5 search
    await page.getByRole('button', { name: 'Clear all' }).click();
    await page.getByText('Rust Async Runtime Notes').waitFor({ state: 'visible', timeout: 10000 });
    await page.getByPlaceholder(/Search Bookmarks/i).fill('concurrency');
    await page.getByText('SQLite WAL Architecture').waitFor({ state: 'hidden', timeout: 10000 });
    await page.getByText('Rust Async Runtime Notes').waitFor({ state: 'visible', timeout: 10000 });
    assert.ok(page.url().includes('q=concurrency'), `Expected q=concurrency in URL, got ${page.url()}`);

    // 3. Inline + Tag add and × remove persist across reload
    const rustCard = page.locator('article').first();
    await rustCard.getByRole('button', { name: 'Tag', exact: true }).click();
    await rustCard.getByLabel('Add Tag name').fill('async-io');
    await rustCard.getByRole('button', { name: 'Add', exact: true }).click();
    await rustCard.getByRole('button', { name: '#async-io', exact: true }).waitFor({ state: 'visible', timeout: 10000 });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('article').first().getByRole('button', { name: '#async-io', exact: true }).waitFor({
      state: 'visible',
      timeout: 10000,
    });

    await page.locator('article').first().getByRole('button', { name: 'Remove tag async-io', exact: true }).click();
    await page.locator('article').first().getByRole('button', { name: '#async-io', exact: true }).waitFor({
      state: 'hidden',
      timeout: 10000,
    });

    console.log('Playwright E2E smoke test PASSED');
  } finally {
    shutdownController.abort();
    await browser?.close();
    server.close();
    testDb.cleanup();
  }
}

void runSmokeTest().catch((err) => {
  console.error(err);
  process.exit(1);
});
