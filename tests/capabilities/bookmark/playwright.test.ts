import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../../src/shell/clock.js';
import {
  createLazyPlaywrightManager,
  DEFAULT_PLAYWRIGHT_IDLE_MS,
  DEFAULT_PLAYWRIGHT_MAX_CAPTURES,
  DEFAULT_PLAYWRIGHT_NAV_TIMEOUT_MS,
  type PlaywrightBrowserLike,
  type PlaywrightContextLike,
  type PlaywrightLauncher,
  type PlaywrightPageLike,
  type PlaywrightRouteLike,
  type PlaywrightTimerScheduler,
} from '../../../src/capabilities/bookmark/playwright.js';

interface RecordedRouteAction {
  readonly url: string;
  readonly resourceType: string;
  readonly action: 'continued' | 'aborted';
  readonly abortReason?: string;
}

class FakeScheduler implements PlaywrightTimerScheduler {
  private nextId = 1;
  private readonly timers = new Map<number, { fireAt: number; fn: () => void }>();

  constructor(private readonly clock: FakeClock) {}

  setTimeout(fn: () => void, delayMs: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { fireAt: this.clock.now() + delayMs, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  advanceBy(ms: number): void {
    const target = this.clock.now() + ms;
    while (true) {
      let nextEntry: [number, { fireAt: number; fn: () => void }] | null = null;
      for (const entry of this.timers.entries()) {
        if (entry[1].fireAt <= target) {
          if (!nextEntry || entry[1].fireAt < nextEntry[1].fireAt) {
            nextEntry = entry;
          }
        }
      }
      if (!nextEntry) break;
      const [id, timer] = nextEntry;
      this.timers.delete(id);
      this.clock.set(timer.fireAt);
      timer.fn();
    }
    this.clock.set(target);
  }
}

interface FakeBrowserHarness {
  readonly launcher: PlaywrightLauncher;
  launchCount: number;
  closeCount: number;
  contextCount: number;
  closedContextCount: number;
  activeCaptures: number;
  maxConcurrentCaptures: number;
  readonly gotoCalls: Array<{ url: string; timeout?: number }>;
  readonly routeActions: RecordedRouteAction[];
  setNextNavigation(fn: (url: string, routeHandler: ((route: PlaywrightRouteLike) => Promise<void> | void) | null) => Promise<{
    status: number;
    finalUrl: string;
    html: string;
  }>): void;
}

function createFakeBrowserHarness(): FakeBrowserHarness {
  let nextNav:
    | ((
        url: string,
        routeHandler: ((route: PlaywrightRouteLike) => Promise<void> | void) | null,
      ) => Promise<{ status: number; finalUrl: string; html: string }>)
    | null = null;

  const harness: FakeBrowserHarness = {
    launchCount: 0,
    closeCount: 0,
    contextCount: 0,
    closedContextCount: 0,
    activeCaptures: 0,
    maxConcurrentCaptures: 0,
    gotoCalls: [],
    routeActions: [],
    setNextNavigation(fn) {
      nextNav = fn;
    },
    launcher: async (): Promise<PlaywrightBrowserLike> => {
      harness.launchCount += 1;
      let browserClosed = false;

      return {
        isConnected: () => !browserClosed,
        async newContext(): Promise<PlaywrightContextLike> {
          harness.contextCount += 1;
          harness.activeCaptures += 1;
          harness.maxConcurrentCaptures = Math.max(
            harness.maxConcurrentCaptures,
            harness.activeCaptures,
          );

          let routeHandler: ((route: PlaywrightRouteLike) => Promise<void> | void) | null = null;
          let currentUrl = '';
          let currentHtml = '<html><body><p>Rendered</p></body></html>';

          const page: PlaywrightPageLike = {
            async route(_pattern, handler) {
              routeHandler = handler;
            },
            async goto(url, options) {
              harness.gotoCalls.push({ url, timeout: options?.timeout });
              if (nextNav) {
                const res = await nextNav(url, routeHandler);
                currentUrl = res.finalUrl;
                currentHtml = res.html;
                return { status: () => res.status };
              }
              currentUrl = url;
              return { status: () => 200 };
            },
            async waitForTimeout() {
              // no-op in fake page
            },
            async content() {
              return currentHtml;
            },
            url() {
              return currentUrl;
            },
          };

          return {
            async newPage() {
              return page;
            },
            async close() {
              harness.activeCaptures -= 1;
              harness.closedContextCount += 1;
            },
          };
        },
        async close() {
          if (!browserClosed) {
            browserClosed = true;
            harness.closeCount += 1;
          }
        },
      };
    },
  };

  return harness;
}

describe('LazyPlaywrightManager', () => {
  it('launches lazily, enforces concurrency-1, uses isolated contexts, and passes 20s nav timeout', async () => {
    const clock = new FakeClock(1_000_000);
    const scheduler = new FakeScheduler(clock);
    const fakeBrowser = createFakeBrowserHarness();

    let notifyFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let navIndex = 0;
    fakeBrowser.setNextNavigation(async (url) => {
      navIndex += 1;
      if (navIndex === 1) {
        notifyFirstStarted();
        await firstGate;
      }
      return { status: 200, finalUrl: url, html: `<html><body>${url}</body></html>` };
    });

    const manager = createLazyPlaywrightManager({
      launcher: fakeBrowser.launcher,
      clock,
      scheduler,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      settleDelayMs: 0,
    });

    // Not launched before first use
    expect(fakeBrowser.launchCount).toBe(0);

    const p1 = manager.fetchHtml('https://spa.example.com/1');
    const p2 = manager.fetchHtml('https://spa.example.com/2');

    await firstStarted;
    expect(fakeBrowser.activeCaptures).toBe(1);

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(fakeBrowser.launchCount).toBe(1);
    expect(fakeBrowser.maxConcurrentCaptures).toBe(1);
    expect(fakeBrowser.contextCount).toBe(2);
    expect(fakeBrowser.closedContextCount).toBe(2);
    expect(fakeBrowser.gotoCalls[0]?.timeout).toBe(DEFAULT_PLAYWRIGHT_NAV_TIMEOUT_MS);

    await manager.close();
  });

  it('auto-closes browser cleanly after 3 minutes idle (via injected Clock) and relaunches on next capture', async () => {
    const clock = new FakeClock(5_000_000);
    const scheduler = new FakeScheduler(clock);
    const fakeBrowser = createFakeBrowserHarness();

    const manager = createLazyPlaywrightManager({
      launcher: fakeBrowser.launcher,
      clock,
      scheduler,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      settleDelayMs: 0,
    });

    expect(DEFAULT_PLAYWRIGHT_IDLE_MS).toBe(180_000);

    await manager.fetchHtml('https://spa.example.com/first');
    expect(fakeBrowser.launchCount).toBe(1);
    expect(fakeBrowser.closeCount).toBe(0);

    // 2m59s idle: still open
    scheduler.advanceBy(179_000);
    await Promise.resolve();
    expect(fakeBrowser.closeCount).toBe(0);

    // 3m00s idle: auto-closed
    scheduler.advanceBy(1_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(fakeBrowser.closeCount).toBe(1);

    // Next capture lazily relaunches a fresh browser
    await manager.fetchHtml('https://spa.example.com/second');
    expect(fakeBrowser.launchCount).toBe(2);

    await manager.close();
    expect(fakeBrowser.closeCount).toBe(2);
  });

  it('blocks image, media, font, tracker requests, and SSRF targets/redirects inside route interception', async () => {
    const clock = new FakeClock(1_000_000);
    const scheduler = new FakeScheduler(clock);
    const fakeBrowser = createFakeBrowserHarness();

    const decisions: RecordedRouteAction[] = [];

    fakeBrowser.setNextNavigation(async (url, routeHandler) => {
      const simulateRequest = async (reqUrl: string, resourceType: string, isNav = false) => {
        if (!routeHandler) return;
        await routeHandler({
          request: () => ({
            url: () => reqUrl,
            resourceType: () => resourceType,
            isNavigationRequest: () => isNav,
          }),
          abort: async (reason?: string) => {
            decisions.push({ url: reqUrl, resourceType, action: 'aborted', abortReason: reason });
          },
          continue: async () => {
            decisions.push({ url: reqUrl, resourceType, action: 'continued' });
          },
        });
      };

      await simulateRequest(url, 'document', true);
      await simulateRequest('https://cdn.example.com/hero.png', 'image');
      await simulateRequest('https://cdn.example.com/video.mp4', 'media');
      await simulateRequest('https://cdn.example.com/inter.woff2', 'font');
      await simulateRequest('https://www.googletagmanager.com/gtm.js', 'script');
      await simulateRequest('https://spa.example.com/app.js', 'script');
      await simulateRequest('http://100.64.0.5/tailscale-secret', 'xhr');

      return { status: 200, finalUrl: url, html: '<html><body>ok</body></html>' };
    });

    const manager = createLazyPlaywrightManager({
      launcher: fakeBrowser.launcher,
      clock,
      scheduler,
      dnsLookup: async (host) =>
        host === 'internal.example.com'
          ? [{ address: '192.168.1.5', family: 4 }]
          : [{ address: '93.184.216.34', family: 4 }],
      settleDelayMs: 0,
    });

    await manager.fetchHtml('https://spa.example.com/page');

    expect(decisions).toEqual([
      { url: 'https://spa.example.com/page', resourceType: 'document', action: 'continued' },
      { url: 'https://cdn.example.com/hero.png', resourceType: 'image', action: 'aborted', abortReason: undefined },
      { url: 'https://cdn.example.com/video.mp4', resourceType: 'media', action: 'aborted', abortReason: undefined },
      { url: 'https://cdn.example.com/inter.woff2', resourceType: 'font', action: 'aborted', abortReason: undefined },
      { url: 'https://www.googletagmanager.com/gtm.js', resourceType: 'script', action: 'aborted', abortReason: undefined },
      { url: 'https://spa.example.com/app.js', resourceType: 'script', action: 'continued' },
      { url: 'http://100.64.0.5/tailscale-secret', resourceType: 'xhr', action: 'aborted', abortReason: 'blockedbyclient' },
    ]);

    // Pre-connect SSRF block prevents even launching Playwright
    await manager.close();
    const freshBrowser = createFakeBrowserHarness();
    const ssrfManager = createLazyPlaywrightManager({
      launcher: freshBrowser.launcher,
      clock,
      scheduler,
      dnsLookup: async () => [{ address: '10.0.0.1', family: 4 }],
      settleDelayMs: 0,
    });
    const ssrfRes = await ssrfManager.fetchHtml('https://private.example.com/secret');
    expect(ssrfRes.ok).toBe(false);
    expect(ssrfRes.ssrfBlocked).toBe(true);
    expect(freshBrowser.launchCount).toBe(0);
  });

  it('recycles the browser after 50 Captures', async () => {
    const clock = new FakeClock(1_000_000);
    const scheduler = new FakeScheduler(clock);
    const fakeBrowser = createFakeBrowserHarness();

    expect(DEFAULT_PLAYWRIGHT_MAX_CAPTURES).toBe(50);

    const manager = createLazyPlaywrightManager({
      launcher: fakeBrowser.launcher,
      clock,
      scheduler,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      settleDelayMs: 0,
    });

    for (let i = 1; i <= 50; i++) {
      await manager.fetchHtml(`https://spa.example.com/${i}`);
    }
    expect(fakeBrowser.launchCount).toBe(1);
    expect(fakeBrowser.closeCount).toBe(1);

    // 51st Capture launches a fresh browser
    await manager.fetchHtml('https://spa.example.com/51');
    expect(fakeBrowser.launchCount).toBe(2);
    expect(fakeBrowser.closeCount).toBe(1);

    await manager.close();
    expect(fakeBrowser.closeCount).toBe(2);
  });

  it('resolves installed playwright-core package cleanly for Stage 3 extraction', async () => {
    const mod = (await import('playwright-core')) as {
      chromium?: { launch?: unknown };
    };
    expect(typeof mod.chromium?.launch).toBe('function');
  });
});
