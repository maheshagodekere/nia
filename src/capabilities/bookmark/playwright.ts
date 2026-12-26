import { systemClock, type Clock } from '../../shell/clock.js';
import { assertSafeUrl, defaultDnsLookup, type DnsLookup } from './url.js';

export const DEFAULT_PLAYWRIGHT_IDLE_MS = 180_000; // 3 minutes
export const DEFAULT_PLAYWRIGHT_NAV_TIMEOUT_MS = 20_000;
export const DEFAULT_PLAYWRIGHT_MAX_CAPTURES = 50;
export const DEFAULT_PLAYWRIGHT_SETTLE_DELAY_MS = 2_500;

const PLAYWRIGHT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const BLOCKED_RESOURCE_TYPES = new Set(['image', 'media', 'font']);

const TRACKER_HOST_SUFFIXES = [
  'google-analytics.com',
  'googletagmanager.com',
  'doubleclick.net',
  'googlesyndication.com',
  'adservice.google.com',
  'connect.facebook.net',
  'hotjar.com',
  'mixpanel.com',
  'segment.io',
  'segment.com',
  'sentry.io',
  'clarity.ms',
  'fullstory.com',
  'amplitude.com',
];

export interface PlaywrightRequestLike {
  url(): string;
  resourceType(): string;
  isNavigationRequest?(): boolean;
}

export interface PlaywrightRouteLike {
  request(): PlaywrightRequestLike;
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
}

export interface PlaywrightResponseLike {
  status(): number;
}

export interface PlaywrightPageLike {
  route(
    url: string,
    handler: (route: PlaywrightRouteLike) => Promise<void> | void,
  ): Promise<void>;
  goto(
    url: string,
    options?: { readonly waitUntil?: 'domcontentloaded' | 'load' | 'networkidle'; readonly timeout?: number },
  ): Promise<PlaywrightResponseLike | null>;
  waitForTimeout(timeout: number): Promise<void>;
  content(): Promise<string>;
  url(): string;
}

export interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

export interface PlaywrightBrowserLike {
  newContext(options?: {
    readonly userAgent?: string;
    readonly locale?: string;
    readonly viewport?: { readonly width: number; readonly height: number };
  }): Promise<PlaywrightContextLike>;
  isConnected?(): boolean;
  close(): Promise<void>;
}

export type PlaywrightLauncher = () => Promise<PlaywrightBrowserLike>;

export interface PlaywrightTimerScheduler {
  setTimeout(fn: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface LazyPlaywrightFetchResult {
  readonly ok: boolean;
  readonly status: number;
  readonly finalUrl: string;
  readonly html: string;
  readonly ssrfBlocked?: boolean;
  readonly error?: string;
}

export interface LazyPlaywrightManager {
  fetchHtml(
    url: string,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<LazyPlaywrightFetchResult>;
  close(): Promise<void>;
  getStats(): {
    readonly launchCount: number;
    readonly capturesSinceLaunch: number;
    readonly isRunning: boolean;
  };
}

export interface LazyPlaywrightManagerOptions {
  readonly launcher?: PlaywrightLauncher;
  readonly clock?: Clock;
  readonly scheduler?: PlaywrightTimerScheduler;
  readonly dnsLookup?: DnsLookup;
  readonly idleTimeoutMs?: number;
  readonly navTimeoutMs?: number;
  readonly maxCapturesPerBrowser?: number;
  readonly settleDelayMs?: number;
}

const defaultScheduler: PlaywrightTimerScheduler = {
  setTimeout(fn, delayMs) {
    const handle = setTimeout(fn, delayMs);
    if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
      (handle as { unref?: () => void }).unref?.();
    }
    return handle;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

function isTrackerUrl(rawUrl: string): boolean {
  let host: string;
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return TRACKER_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

async function defaultChromiumLauncher(): Promise<PlaywrightBrowserLike> {
  // Dynamically import playwright-core or playwright so unit tests and fast installs
  // never require Chromium binaries to be downloaded at npm ci time.
  const moduleNames = ['playwright-core', 'playwright'];
  let chromium:
    | {
        launch(options: {
          readonly headless: boolean;
          readonly args: readonly string[];
        }): Promise<PlaywrightBrowserLike>;
      }
    | undefined;

  for (const modName of moduleNames) {
    try {
      const loaded = (await import(modName)) as { chromium?: typeof chromium };
      if (loaded?.chromium) {
        chromium = loaded.chromium;
        break;
      }
    } catch {
      // Try next candidate
    }
  }

  if (!chromium) {
    throw new Error(
      'Playwright Chromium is not installed (install playwright-core or playwright to enable Stage 3 browser fallback).',
    );
  }

  return chromium.launch({
    headless: true,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
  });
}

export function createLazyPlaywrightManager(
  options: LazyPlaywrightManagerOptions = {},
): LazyPlaywrightManager {
  const launcher = options.launcher ?? defaultChromiumLauncher;
  const clock = options.clock ?? systemClock;
  const scheduler = options.scheduler ?? defaultScheduler;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_PLAYWRIGHT_IDLE_MS;
  const navTimeoutMs = options.navTimeoutMs ?? DEFAULT_PLAYWRIGHT_NAV_TIMEOUT_MS;
  const maxCapturesPerBrowser = options.maxCapturesPerBrowser ?? DEFAULT_PLAYWRIGHT_MAX_CAPTURES;
  const settleDelayMs = options.settleDelayMs ?? DEFAULT_PLAYWRIGHT_SETTLE_DELAY_MS;

  let browser: PlaywrightBrowserLike | null = null;
  let launchCount = 0;
  let capturesSinceLaunch = 0;
  let idleTimer: unknown = null;
  let lastActivityAt = 0;

  // Concurrency-1 FIFO mutex chain
  let queueTail: Promise<void> = Promise.resolve();
  let activeCount = 0;

  function clearIdleTimer(): void {
    if (idleTimer !== null) {
      scheduler.clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  async function closeBrowserInternal(): Promise<void> {
    clearIdleTimer();
    const current = browser;
    browser = null;
    capturesSinceLaunch = 0;
    if (current) {
      await current.close().catch(() => {});
    }
  }

  function scheduleIdleClose(): void {
    clearIdleTimer();
    if (!browser || activeCount > 0 || idleTimeoutMs <= 0) return;
    lastActivityAt = clock.now();
    idleTimer = scheduler.setTimeout(() => {
      idleTimer = null;
      if (activeCount === 0 && browser && clock.now() - lastActivityAt >= idleTimeoutMs) {
        void closeBrowserInternal();
      }
    }, idleTimeoutMs);
  }

  async function withConcurrencyOne<T>(fn: () => Promise<T>): Promise<T> {
    const previous = queueTail;
    let release!: () => void;
    queueTail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    activeCount += 1;
    clearIdleTimer();
    try {
      return await fn();
    } finally {
      activeCount -= 1;
      release();
      scheduleIdleClose();
    }
  }

  return {
    async fetchHtml(
      url: string,
      fetchOptions?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
    ): Promise<LazyPlaywrightFetchResult> {
      // Pre-connect SSRF guard before launching or acquiring browser
      const initialSafe = await assertSafeUrl(url, dnsLookup);
      if (!initialSafe.ok) {
        return {
          ok: false,
          status: 0,
          finalUrl: url,
          html: '',
          ssrfBlocked: initialSafe.isSsrf,
          error: initialSafe.reason,
        };
      }

      if (fetchOptions?.signal?.aborted) {
        return {
          ok: false,
          status: 0,
          finalUrl: url,
          html: '',
          error: 'aborted',
        };
      }

      return withConcurrencyOne(async () => {
        if (fetchOptions?.signal?.aborted) {
          scheduleIdleClose();
          return {
            ok: false,
            status: 0,
            finalUrl: url,
            html: '',
            error: 'aborted',
          };
        }

        let context: PlaywrightContextLike | null = null;
        let navigationSsrfBlocked = false;
        let ssrfError: string | undefined;

        try {
          if (!browser || (browser.isConnected && !browser.isConnected())) {
            browser = await launcher();
            launchCount += 1;
            capturesSinceLaunch = 0;
          }

          context = await browser.newContext({
            userAgent: PLAYWRIGHT_USER_AGENT,
            locale: 'en-US',
            viewport: { width: 1280, height: 800 },
          });
          const page = await context.newPage();

          await page.route('**/*', async (route) => {
            const req = route.request();
            const type = req.resourceType();
            const reqUrl = req.url();

            if (BLOCKED_RESOURCE_TYPES.has(type) || isTrackerUrl(reqUrl)) {
              await route.abort();
              return;
            }

            if (reqUrl.startsWith('http://') || reqUrl.startsWith('https://')) {
              const safe = await assertSafeUrl(reqUrl, dnsLookup);
              if (!safe.ok) {
                if (req.isNavigationRequest?.()) {
                  navigationSsrfBlocked = safe.isSsrf;
                  ssrfError = safe.reason;
                }
                await route.abort('blockedbyclient');
                return;
              }
            }

            await route.continue();
          });

          const effectiveNavTimeout = Math.min(
            fetchOptions?.timeoutMs ?? navTimeoutMs,
            navTimeoutMs,
          );

          const response = await page.goto(url, {
            waitUntil: 'domcontentloaded',
            timeout: effectiveNavTimeout,
          });

          if (navigationSsrfBlocked) {
            return {
              ok: false,
              status: 0,
              finalUrl: page.url() || url,
              html: '',
              ssrfBlocked: true,
              error: ssrfError ?? 'ssrf_blocked',
            };
          }

          if (settleDelayMs > 0 && !fetchOptions?.signal?.aborted) {
            await page.waitForTimeout(settleDelayMs);
          }

          const finalUrl = page.url() || url;
          const finalSafe = await assertSafeUrl(finalUrl, dnsLookup);
          if (!finalSafe.ok) {
            return {
              ok: false,
              status: 0,
              finalUrl,
              html: '',
              ssrfBlocked: finalSafe.isSsrf,
              error: finalSafe.reason,
            };
          }

          const html = await page.content();
          const status = response?.status() ?? 0;

          return {
            ok: status >= 200 && status < 400,
            status,
            finalUrl,
            html,
          };
        } catch (error) {
          if (navigationSsrfBlocked) {
            return {
              ok: false,
              status: 0,
              finalUrl: url,
              html: '',
              ssrfBlocked: true,
              error: ssrfError ?? 'ssrf_blocked',
            };
          }
          return {
            ok: false,
            status: 0,
            finalUrl: url,
            html: '',
            error: error instanceof Error ? error.message : String(error),
          };
        } finally {
          if (context) {
            await context.close().catch(() => {});
          }
          capturesSinceLaunch += 1;
          if (capturesSinceLaunch >= maxCapturesPerBrowser) {
            await closeBrowserInternal();
          }
        }
      });
    },

    async close(): Promise<void> {
      await closeBrowserInternal();
    },

    getStats() {
      return {
        launchCount,
        capturesSinceLaunch,
        isRunning: browser !== null,
      };
    },
  };
}
