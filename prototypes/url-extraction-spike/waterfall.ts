/**
 * THROWAWAY PROTOTYPE — Issue #14 (https://github.com/maheshagodekere/nia/issues/14)
 * NEVER merge to main.
 *
 * Question being answered:
 * Do our provisional Stage 1/2/3 URL extractors and paywall/login-wall/SPA detectors
 * (from ADR-0002) actually work in practice against the 11 real-world URLs in
 * docs/fixtures/sample-urls.json?
 */

import dns from 'node:dns/promises';
import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { Defuddle } from 'defuddle/node';
import { parseHTML } from 'linkedom';
import { chromium } from 'playwright-core';
import type { Browser } from 'playwright-core';

export type ExtractionCompleteness = 'Full' | 'Partial' | 'Metadata-Only';

export type CompletenessReason =
  | null
  | 'paywalled'
  | 'no_captions'
  | 'thread_unexpanded'
  | 'preview_only'
  | 'login_wall'
  | 'bot_blocked'
  | 'unreachable'
  | 'unsupported_content_type'
  | 'ssrf_blocked';

export type PlatformKind = 'x' | 'youtube' | 'medium' | 'instagram' | 'github-repo' | 'web';

export interface ExtractionSample {
  id: string;
  category: string;
  url: string;
  label: string;
  telegramNote: string | null;
  exercises: string[];
}

export interface DiagnosticProbe {
  name: string;
  ok: boolean;
  status?: number | string;
  latencyMs: number;
  detail: string;
}

export interface ExtractionResult {
  id: string;
  originalUrl: string;
  canonicalUrl: string;
  strippedParams: string[];
  platform: PlatformKind;
  stageUsed: string;
  adapterChainTried: string[];
  completeness: ExtractionCompleteness;
  reason: CompletenessReason;
  title: string | null;
  author: string | null;
  contentChars: number;
  rawContentChars: number;
  truncatedTo100k: boolean;
  excerpt: string;
  userNote: string | null;
  waterfallLatencyMs: number;
  totalWithProbesMs: number;
  playwrightUsed: boolean;
  signals: Record<string, unknown>;
  fallbackProbes: DiagnosticProbe[];
  pitfalls: string[];
}

const MAX_TEXT_CHARS = 100_000;
const HTTP_TIMEOUT_MS = 10_000;
const YTDLP_TIMEOUT_MS = 30_000;
const PLAYWRIGHT_NAV_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 10 * 1024 * 1024;

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'igsh',
  'igshid',
  'avpt',
  'lqvp',
  'si',
  's',
  'ref',
  'ref_src',
  'ref_url',
  'source',
  'sk',
]);

// ---------- Stage 0: Normalization, SSRF Guard & Routing ----------

export function canonicalizeUrl(rawUrl: string): { canonicalUrl: string; strippedParams: string[] } {
  const parsed = new URL(rawUrl);
  const strippedParams: string[] = [];
  for (const key of [...parsed.searchParams.keys()]) {
    const lower = key.toLowerCase();
    // Keep YouTube video id & timestamp
    if ((parsed.hostname.includes('youtube.com') || parsed.hostname === 'youtu.be') && (lower === 'v' || lower === 't')) {
      continue;
    }
    if (TRACKING_PARAMS.has(lower) || lower.startsWith('utm_')) {
      strippedParams.push(key);
      parsed.searchParams.delete(key);
    }
  }
  // Remove trailing empty query or hash-only clutter
  parsed.hash = '';
  return { canonicalUrl: parsed.toString(), strippedParams };
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 Tailscale / CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isBlockedIp(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (net.isIPv4(lower)) return isBlockedIpv4(lower);
  if (net.isIPv6(lower)) {
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe80:') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
      return true; // link-local fe80::/10
    }
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA fc00::/7
    if (lower.startsWith('::ffff:')) {
      const mapped = lower.slice('::ffff:'.length);
      if (net.isIPv4(mapped)) return isBlockedIpv4(mapped);
    }
    return false;
  }
  return true;
}

export async function assertSafeUrl(rawUrl: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `unsupported_protocol:${parsed.protocol}` };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, reason: `blocked_host:${host}` };
  }
  if (net.isIP(host)) {
    return isBlockedIp(host) ? { ok: false, reason: `blocked_ip:${host}` } : { ok: true };
  }
  try {
    const records = await dns.lookup(host, { all: true });
    if (records.length === 0) return { ok: false, reason: 'dns_empty' };
    for (const rec of records) {
      if (isBlockedIp(rec.address)) {
        return { ok: false, reason: `blocked_resolved_ip:${rec.address}` };
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `dns_error:${(err as Error).message}` };
  }
}

export function routePlatform(rawUrl: string): PlatformKind {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const segs = parsed.pathname.split('/').filter(Boolean);

  if ((host === 'x.com' || host === 'twitter.com' || host === 'mobile.twitter.com') && segs.includes('status')) {
    return 'x';
  }
  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtu.be') {
    if (host === 'youtu.be' || parsed.searchParams.has('v') || segs[0] === 'shorts') {
      return 'youtube';
    }
  }
  if (host === 'medium.com' || host.endsWith('.medium.com')) {
    return 'medium';
  }
  if (host === 'instagram.com' && (segs[0] === 'p' || segs[0] === 'reel' || segs[0] === 'reels')) {
    return 'instagram';
  }
  if (host === 'github.com' && segs.length === 2) {
    const reserved = new Set(['orgs', 'topics', 'explore', 'settings', 'marketplace', 'sponsors', 'features', 'about']);
    if (!reserved.has(segs[0].toLowerCase())) {
      return 'github-repo';
    }
  }
  return 'web';
}

// ---------- Safe Redirect-Checking HTTP Fetch ----------

interface SafeFetchResult {
  ok: boolean;
  status: number;
  finalUrl: string;
  redirectChain: string[];
  contentType: string;
  headers: Record<string, string>;
  body: string;
  error?: string;
  ssrfBlocked?: boolean;
  unsupportedContentType?: boolean;
}

async function safeFetchText(
  url: string,
  options?: {
    headers?: Record<string, string>;
    timeoutMs?: number;
    allowJson?: boolean;
    stopOnLoginRedirect?: boolean;
  },
): Promise<SafeFetchResult> {
  const timeoutMs = options?.timeoutMs ?? HTTP_TIMEOUT_MS;
  const redirectChain: string[] = [];
  let currentUrl = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const ssrf = await assertSafeUrl(currentUrl);
    if (!ssrf.ok) {
      return {
        ok: false,
        status: 0,
        finalUrl: currentUrl,
        redirectChain,
        contentType: '',
        headers: {},
        body: '',
        error: ssrf.reason,
        ssrfBlocked: true,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: options?.allowJson
            ? 'application/json, text/html;q=0.9, */*;q=0.8'
            : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          ...(options?.headers ?? {}),
        },
      });
      clearTimeout(timer);

      const headerMap: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headerMap[k.toLowerCase()] = v;
      });

      if (res.status >= 300 && res.status < 400 && headerMap.location) {
        const nextUrl = new URL(headerMap.location, currentUrl).toString();
        redirectChain.push(`${res.status} -> ${nextUrl}`);
        if (options?.stopOnLoginRedirect && /\/accounts\/login/i.test(nextUrl)) {
          return {
            ok: false,
            status: res.status,
            finalUrl: nextUrl,
            redirectChain,
            contentType: headerMap['content-type'] ?? '',
            headers: headerMap,
            body: '',
            error: 'login_redirect',
          };
        }
        currentUrl = nextUrl;
        continue;
      }

      const contentType = (headerMap['content-type'] ?? '').toLowerCase();
      const isTextLike =
        contentType === '' ||
        contentType.includes('text/') ||
        contentType.includes('html') ||
        contentType.includes('xml') ||
        (options?.allowJson && contentType.includes('json')) ||
        contentType.includes('json');

      if (!isTextLike) {
        await res.body?.cancel();
        return {
          ok: false,
          status: res.status,
          finalUrl: currentUrl,
          redirectChain,
          contentType,
          headers: headerMap,
          body: '',
          error: `unsupported_content_type:${contentType}`,
          unsupportedContentType: true,
        };
      }

      // Bounded stream read up to MAX_BODY_BYTES
      const reader = res.body?.getReader();
      let body = '';
      if (reader) {
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > MAX_BODY_BYTES) {
              await reader.cancel();
              break;
            }
            chunks.push(value);
          }
        }
        body = Buffer.concat(chunks).toString('utf-8');
      } else {
        body = await res.text();
      }

      return {
        ok: res.ok,
        status: res.status,
        finalUrl: currentUrl,
        redirectChain,
        contentType,
        headers: headerMap,
        body,
      };
    } catch (err) {
      clearTimeout(timer);
      return {
        ok: false,
        status: 0,
        finalUrl: currentUrl,
        redirectChain,
        contentType: '',
        headers: {},
        body: '',
        error: (err as Error).name === 'AbortError' ? `timeout_${timeoutMs}ms` : (err as Error).message,
      };
    }
  }

  return {
    ok: false,
    status: 0,
    finalUrl: currentUrl,
    redirectChain,
    contentType: '',
    headers: {},
    body: '',
    error: 'too_many_redirects',
  };
}

// ---------- Text & HTML Helpers ----------

function capText(text: string): { text: string; rawChars: number; truncated: boolean } {
  const cleaned = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const rawChars = cleaned.length;
  if (rawChars <= MAX_TEXT_CHARS) {
    return { text: cleaned, rawChars, truncated: false };
  }
  const headLen = Math.floor(MAX_TEXT_CHARS * 0.75);
  const tailLen = MAX_TEXT_CHARS - headLen - 40;
  const combined =
    cleaned.slice(0, headLen) +
    '\n\n[... truncated to 100,000-char cap ...]\n\n' +
    cleaned.slice(cleaned.length - tailLen);
  return { text: combined, rawChars, truncated: true };
}

function makeExcerpt(text: string, maxLen = 220): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= maxLen ? oneLine : oneLine.slice(0, maxLen - 1) + '…';
}

interface HtmlMetaSummary {
  title: string | null;
  ogTitle: string | null;
  ogDescription: string | null;
  metaDescription: string | null;
  author: string | null;
  siteName: string | null;
  jsonLdCount: number;
  isAccessibleForFree: boolean | null;
  bodyTextChars: number;
  spaMarkers: string[];
  cloudflareChallenge: boolean;
  paywallSignals: string[];
  readingTimeMinutes: number | null;
}

function inspectHtmlSignals(html: string, status: number, headers: Record<string, string>): HtmlMetaSummary {
  if (!html || !html.trim()) {
    return {
      title: null,
      ogTitle: null,
      ogDescription: null,
      metaDescription: null,
      author: null,
      siteName: null,
      jsonLdCount: 0,
      isAccessibleForFree: null,
      bodyTextChars: 0,
      spaMarkers: [],
      cloudflareChallenge: headers['cf-mitigated'] === 'challenge',
      paywallSignals: [],
      readingTimeMinutes: null,
    };
  }
  const normalizedHtml = /<html[\s>]/i.test(html) ? html : `<!doctype html><html><body>${html}</body></html>`;
  const { document } = parseHTML(normalizedHtml);
  const getMeta = (attr: 'property' | 'name', val: string): string | null => {
    const el = document.querySelector(`meta[${attr}="${val}"]`);
    return el?.getAttribute('content')?.trim() || null;
  };

  const ogTitle = getMeta('property', 'og:title');
  const ogDescription = getMeta('property', 'og:description');
  const metaDescription = getMeta('name', 'description');
  const author = getMeta('name', 'author') || getMeta('property', 'article:author');
  const siteName = getMeta('property', 'og:site_name');
  const title = ogTitle || document.querySelector('title')?.textContent?.trim() || null;

  // JSON-LD inspection
  let isAccessibleForFree: boolean | null = null;
  const ldScripts = [...document.querySelectorAll('script[type="application/ld+json"]')];
  for (const sc of ldScripts) {
    try {
      const raw = sc.textContent?.trim();
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (typeof item?.isAccessibleForFree === 'boolean') {
          isAccessibleForFree = item.isAccessibleForFree;
        } else if (typeof item?.isAccessibleForFree === 'string') {
          isAccessibleForFree = item.isAccessibleForFree.toLowerCase() === 'true';
        }
      }
    } catch {
      // ignore malformed JSON-LD in spike
    }
  }

  // Reading time meta (Medium sets twitter:data1 = "7 min read")
  let readingTimeMinutes: number | null = null;
  const twitterData1 = getMeta('name', 'twitter:data1');
  const minMatch = (twitterData1 || html).match(/(\d+)\s+min\s+read/i);
  if (minMatch) readingTimeMinutes = Number(minMatch[1]);

  // Visible-ish text size (strip script/style)
  const clone = document.body?.cloneNode(true) as any;
  if (clone) {
    for (const s of clone.querySelectorAll?.('script, style, noscript, svg') ?? []) {
      s.remove();
    }
  }
  const bodyText = (clone?.textContent ?? '').replace(/\s+/g, ' ').trim();

  // SPA shell markers
  const spaMarkers: string[] = [];
  if (document.querySelector('#__next')) spaMarkers.push('#__next');
  if (document.querySelector('#root')) spaMarkers.push('#root');
  if (document.querySelector('#app')) spaMarkers.push('#app');
  if (/enable javascript|javascript is required|you need to enable javascript/i.test(html)) {
    spaMarkers.push('enable-js-prompt');
  }

  // Cloudflare JS challenge markers
  const cloudflareChallenge =
    headers['cf-mitigated'] === 'challenge' ||
    ((status === 403 || status === 503) &&
      (/just a moment\.\.\./i.test(html) ||
        html.includes('_cf_chl_opt') ||
        html.includes('challenges.cloudflare.com') ||
        html.includes('cf-browser-verification')));

  // Medium / generic paywall markers
  const paywallSignals: string[] = [];
  if (isAccessibleForFree === false) paywallSignals.push('jsonld:isAccessibleForFree=false');
  if (/member-only story/i.test(html)) paywallSignals.push('text:Member-only story');
  if (/meteredContent/i.test(html)) paywallSignals.push('dom:meteredContent');
  if (/continue reading on medium/i.test(html)) paywallSignals.push('text:Continue reading on Medium');
  if (/read the rest of this story/i.test(html)) paywallSignals.push('text:Read the rest of this story');
  if (/create an account to read the full story/i.test(html)) paywallSignals.push('text:Create an account to read');
  if (/free member-only/i.test(html)) paywallSignals.push('text:Free member-only');

  return {
    title,
    ogTitle,
    ogDescription,
    metaDescription,
    author,
    siteName,
    jsonLdCount: ldScripts.length,
    isAccessibleForFree,
    bodyTextChars: bodyText.length,
    spaMarkers,
    cloudflareChallenge,
    paywallSignals,
    readingTimeMinutes,
  };
}

// ---------- Stage 3: Lazy Playwright Manager (Concurrency 1) ----------

class LazyPlaywright {
  private browser: Browser | null = null;
  public launchCount = 0;
  public launchLatencyMs = 0;
  private executablePathCache: string | null | undefined = undefined;

  private async resolveExecutablePath(): Promise<string | undefined> {
    if (this.executablePathCache !== undefined) return this.executablePathCache ?? undefined;
    const candidates = [
      path.join(
        os.homedir(),
        'Library/Caches/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-mac-arm64/chrome-headless-shell',
      ),
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ];
    for (const p of candidates) {
      try {
        await fs.access(p);
        this.executablePathCache = p;
        return p;
      } catch {
        // continue
      }
    }
    this.executablePathCache = null;
    return undefined;
  }

  async renderHtml(url: string): Promise<{ ok: boolean; html: string; finalUrl: string; status: number; latencyMs: number; error?: string }> {
    const start = performance.now();
    try {
      if (!this.browser) {
        const launchStart = performance.now();
        const executablePath = await this.resolveExecutablePath();
        this.browser = await chromium.launch({
          headless: true,
          executablePath,
          args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
        });
        this.launchCount++;
        this.launchLatencyMs = Math.round(performance.now() - launchStart);
      }

      const context = await this.browser.newContext({
        userAgent: BROWSER_UA,
        locale: 'en-US',
        viewport: { width: 1280, height: 800 },
      });
      const page = await context.newPage();

      // Block heavy media/fonts + enforce SSRF on top-level requests
      await page.route('**/*', async (route) => {
        const req = route.request();
        const type = req.resourceType();
        if (type === 'image' || type === 'media' || type === 'font') {
          await route.abort();
          return;
        }
        const reqUrl = req.url();
        if (reqUrl.startsWith('http://') || reqUrl.startsWith('https://')) {
          const safe = await assertSafeUrl(reqUrl);
          if (!safe.ok) {
            await route.abort('blockedbyclient');
            return;
          }
        }
        await route.continue();
      });

      const response = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: PLAYWRIGHT_NAV_TIMEOUT_MS,
      });

      // Give Cloudflare JS challenge or SPA hydration a brief window to settle
      await page.waitForTimeout(2500);
      const html = await page.content();
      const finalUrl = page.url();
      const status = response?.status() ?? 0;
      await context.close();

      return {
        ok: status >= 200 && status < 400,
        html,
        finalUrl,
        status,
        latencyMs: Math.round(performance.now() - start),
      };
    } catch (err) {
      return {
        ok: false,
        html: '',
        finalUrl: url,
        status: 0,
        latencyMs: Math.round(performance.now() - start),
        error: (err as Error).message,
      };
    }
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
  }
}

// ---------- Stage 2: Generic HTML + Defuddle + Optional Stage 3 ----------

async function runDefuddle(html: string, url: string) {
  // IMPORTANT: useAsync: false keeps Defuddle strictly local/SSRF-safe on the fetched HTML
  return Defuddle(html, url, { markdown: true, useAsync: false });
}

// ---------- Stage 1 Platform Adapters ----------

// 1. x.com Adapter (FxEmbed -> Syndication CDN -> X oEmbed -> Floor)
async function extractX(
  sample: ExtractionSample,
  canonicalUrl: string,
  strippedParams: string[],
  startTime: number,
): Promise<ExtractionResult> {
  const chain: string[] = [];
  const probes: DiagnosticProbe[] = [];
  const pitfalls: string[] = [];
  const parsed = new URL(canonicalUrl);
  const segs = parsed.pathname.split('/').filter(Boolean);
  const statusIdx = segs.indexOf('status');
  const tweetId = statusIdx >= 0 ? segs[statusIdx + 1] : '';
  const userHandle = statusIdx > 0 ? segs[statusIdx - 1] : 'i';

  // Primary: FxEmbed API
  chain.push('stage1:x:fxembed');
  const fxUrl = `https://api.fxtwitter.com/${userHandle}/status/${tweetId}`;
  const fxStart = performance.now();
  const fxRes = await safeFetchText(fxUrl, { allowJson: true });
  const fxLatencyMs = Math.round(performance.now() - fxStart);
  let fxOk = false;
  let fxTweet: any = null;
  if (fxRes.ok) {
    try {
      const json = JSON.parse(fxRes.body);
      fxTweet = json?.tweet ?? null;
      fxOk = Boolean(fxTweet?.text || fxTweet?.raw_text?.text);
    } catch (e) {
      pitfalls.push(`FxEmbed JSON parse error: ${(e as Error).message}`);
    }
  }
  probes.push({
    name: 'FxEmbed (/user/status/id)',
    ok: fxOk,
    status: fxRes.status || fxRes.error,
    latencyMs: fxLatencyMs,
    detail: fxOk
      ? `text=${(fxTweet.text ?? '').length}c, quote=${Boolean(fxTweet.quote)}, replying_to=${fxTweet.replying_to ?? 'none'}, media=${fxTweet.media?.all?.length ?? 0}, article=${Boolean(fxTweet.article)}`
      : `failed: ${fxRes.error ?? fxRes.status}`,
  });

  // Also test FxEmbed /2/status/{id} endpoint mentioned in ADR-0002 to verify if it exists/differs!
  const fx2Start = performance.now();
  const fx2Res = await safeFetchText(`https://api.fxtwitter.com/2/status/${tweetId}`, { allowJson: true });
  probes.push({
    name: 'FxEmbed (/2/status/id)',
    ok: fx2Res.ok,
    status: fx2Res.status || fx2Res.error,
    latencyMs: Math.round(performance.now() - fx2Start),
    detail: fx2Res.ok ? `body=${fx2Res.body.length}c` : `failed: ${fx2Res.error ?? fx2Res.status}`,
  });

  // Fallback Probe A: Syndication CDN
  const synToken = ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
  const synStart = performance.now();
  const synRes = await safeFetchText(
    `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&lang=en&token=${synToken}`,
    { allowJson: true },
  );
  let synText = '';
  let synOk = false;
  if (synRes.ok) {
    try {
      const synJson = JSON.parse(synRes.body);
      synText = synJson?.text ?? '';
      synOk = synText.length > 0;
    } catch {
      // ignore
    }
  }
  probes.push({
    name: 'Syndication CDN (fallback A)',
    ok: synOk,
    status: synRes.status || synRes.error,
    latencyMs: Math.round(performance.now() - synStart),
    detail: synOk ? `text=${synText.length}c` : `failed: ${synRes.error ?? synRes.status} (${synRes.body.slice(0, 80)})`,
  });

  // Fallback Probe B: X oEmbed
  const oeStart = performance.now();
  const oeRes = await safeFetchText(
    `https://publish.twitter.com/oembed?url=${encodeURIComponent(canonicalUrl)}`,
    { allowJson: true },
  );
  let oeOk = false;
  let oeHtmlLen = 0;
  let oeAuthor = '';
  if (oeRes.ok) {
    try {
      const oeJson = JSON.parse(oeRes.body);
      oeHtmlLen = (oeJson?.html ?? '').length;
      oeAuthor = oeJson?.author_name ?? '';
      oeOk = oeHtmlLen > 0;
    } catch {
      // ignore
    }
  }
  probes.push({
    name: 'X oEmbed (fallback B)',
    ok: oeOk,
    status: oeRes.status || oeRes.error,
    latencyMs: Math.round(performance.now() - oeStart),
    detail: oeOk ? `author=${oeAuthor}, html=${oeHtmlLen}c` : `failed: ${oeRes.error ?? oeRes.status}`,
  });

  if (fxOk && fxTweet) {
    const parts: string[] = [];
    const authorStr = `${fxTweet.author?.name ?? ''} (@${fxTweet.author?.screen_name ?? userHandle})`.trim();
    parts.push(`Author: ${authorStr}`);
    if (fxTweet.created_at) parts.push(`Date: ${fxTweet.created_at}`);
    if (fxTweet.replying_to) {
      parts.push(`Replying to: @${fxTweet.replying_to} (status ${fxTweet.replying_to_status ?? 'unknown'})`);
      pitfalls.push('Post is a reply; parent tweet not auto-expanded by single FxEmbed call.');
    }
    parts.push('\n' + (fxTweet.text ?? ''));
    if (fxTweet.quote) {
      parts.push(
        `\n--- Quoted Post by ${fxTweet.quote.author?.name ?? ''} (@${fxTweet.quote.author?.screen_name ?? ''}) ---\n${fxTweet.quote.text ?? ''}`,
      );
    }
    if (fxTweet.media?.all?.length) {
      const alts = fxTweet.media.all
        .map((m: any, i: number) => m.altText || `[media ${i + 1}: ${m.type}]`)
        .join('\n');
      parts.push(`\n--- Media ---\n${alts}`);
    }
    const capped = capText(parts.join('\n'));
    return {
      id: sample.id,
      originalUrl: sample.url,
      canonicalUrl,
      strippedParams,
      platform: 'x',
      stageUsed: 'Stage 1 (FxEmbed)',
      adapterChainTried: chain,
      completeness: fxTweet.replying_to ? 'Partial' : 'Full',
      reason: fxTweet.replying_to ? 'thread_unexpanded' : null,
      title: `${authorStr}: ${makeExcerpt(fxTweet.text ?? '', 80)}`,
      author: authorStr,
      contentChars: capped.text.length,
      rawContentChars: capped.rawChars,
      truncatedTo100k: capped.truncated,
      excerpt: makeExcerpt(fxTweet.text ?? ''),
      userNote: sample.telegramNote,
      waterfallLatencyMs: fxLatencyMs,
      totalWithProbesMs: Math.round(performance.now() - startTime),
      playwrightUsed: false,
      signals: {
        hasQuote: Boolean(fxTweet.quote),
        quotedAuthor: fxTweet.quote?.author?.screen_name ?? null,
        replyingTo: fxTweet.replying_to ?? null,
        isNoteTweet: Boolean(fxTweet.is_note_tweet),
        likes: fxTweet.likes,
        views: fxTweet.views,
      },
      fallbackProbes: probes,
      pitfalls,
    };
  }

  // Fallback execution if FxEmbed had failed
  if (synOk) {
    chain.push('stage1:x:syndication');
    const capped = capText(synText);
    return {
      id: sample.id,
      originalUrl: sample.url,
      canonicalUrl,
      strippedParams,
      platform: 'x',
      stageUsed: 'Stage 1 (Syndication CDN)',
      adapterChainTried: chain,
      completeness: 'Full',
      reason: null,
      title: `@${userHandle}: ${makeExcerpt(synText, 80)}`,
      author: `@${userHandle}`,
      contentChars: capped.text.length,
      rawContentChars: capped.rawChars,
      truncatedTo100k: capped.truncated,
      excerpt: makeExcerpt(synText),
      userNote: sample.telegramNote,
      waterfallLatencyMs: Math.round(performance.now() - startTime),
      totalWithProbesMs: Math.round(performance.now() - startTime),
      playwrightUsed: false,
      signals: { fallbackUsed: 'syndication' },
      fallbackProbes: probes,
      pitfalls,
    };
  }

  // Floor
  chain.push('stage4:floor');
  return {
    id: sample.id,
    originalUrl: sample.url,
    canonicalUrl,
    strippedParams,
    platform: 'x',
    stageUsed: 'Stage 4 (Floor)',
    adapterChainTried: chain,
    completeness: 'Metadata-Only',
    reason: 'unreachable',
    title: `X post by @${userHandle}`,
    author: `@${userHandle}`,
    contentChars: 0,
    rawContentChars: 0,
    truncatedTo100k: false,
    excerpt: sample.telegramNote ?? canonicalUrl,
    userNote: sample.telegramNote,
    waterfallLatencyMs: Math.round(performance.now() - startTime),
    totalWithProbesMs: Math.round(performance.now() - startTime),
    playwrightUsed: false,
    signals: {},
    fallbackProbes: probes,
    pitfalls,
  };
}

// 2. YouTube Adapter (yt-dlp subprocess -> YouTube oEmbed -> Floor)
function parseVttToCleanText(vtt: string): string {
  const lines = vtt.split(/\r?\n/);
  const out: string[] = [];
  let prev = '';
  for (const raw of lines) {
    const line = raw
      .replace(/<\d{2}:\d{2}:\d{2}\.\d{3}>/g, '')
      .replace(/<\/?c[^>]*>/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .trim();
    if (!line) continue;
    if (
      line === 'WEBVTT' ||
      line.startsWith('Kind:') ||
      line.startsWith('Language:') ||
      line.startsWith('NOTE') ||
      /^\d{2}:\d{2}:\d{2}\.\d{3}\s+-->/.test(line) ||
      /^\d{2}:\d{2}\.\d{3}\s+-->/.test(line) ||
      /^\d+$/.test(line)
    ) {
      continue;
    }
    if (line === prev) continue;
    // Rolling auto-captions often repeat the previous line as a prefix of the next
    if (prev && line.startsWith(prev)) {
      const delta = line.slice(prev.length).trim();
      if (delta) out.push(delta);
    } else {
      out.push(line);
    }
    prev = line;
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

function runYtDlp(args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const proc = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGKILL');
    }, timeoutMs);

    proc.stdout.on('data', (d) => (stdout += d.toString('utf-8')));
    proc.stderr.on('data', (d) => (stderr += d.toString('utf-8')));
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message, timedOut });
    });
  });
}

async function extractYouTube(
  sample: ExtractionSample,
  canonicalUrl: string,
  strippedParams: string[],
  startTime: number,
): Promise<ExtractionResult> {
  const chain = ['stage1:youtube:yt-dlp'];
  const probes: DiagnosticProbe[] = [];
  const pitfalls: string[] = [];

  // Fallback Probe: YouTube oEmbed
  const oeStart = performance.now();
  const oeRes = await safeFetchText(
    `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`,
    { allowJson: true },
  );
  let oeTitle: string | null = null;
  let oeAuthor: string | null = null;
  if (oeRes.ok) {
    try {
      const j = JSON.parse(oeRes.body);
      oeTitle = j.title ?? null;
      oeAuthor = j.author_name ?? null;
    } catch {
      // ignore
    }
  }
  probes.push({
    name: 'YouTube oEmbed (fallback)',
    ok: Boolean(oeTitle),
    status: oeRes.status || oeRes.error,
    latencyMs: Math.round(performance.now() - oeStart),
    detail: oeTitle ? `title="${oeTitle}", author="${oeAuthor}"` : `failed: ${oeRes.error ?? oeRes.status}`,
  });

  // Primary: yt-dlp metadata + subtitles (no cookies!)
  // NOTE: --no-simulate is REQUIRED alongside --dump-single-json or yt-dlp skips writing .vtt files!
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nia-ytdlp-'));
  const ytdlpStart = performance.now();
  try {
    const args = [
      '--skip-download',
      '--no-simulate',
      '--dump-single-json',
      '--write-subs',
      '--write-auto-subs',
      '--sub-langs',
      'en,en-orig,en-US',
      '--sub-format',
      'vtt/best',
      '--no-playlist',
      '--no-warnings',
      '-o',
      path.join(tmpDir, '%(id)s'),
      canonicalUrl,
    ];
    const res = await runYtDlp(args, YTDLP_TIMEOUT_MS);
    const ytdlpMs = Math.round(performance.now() - ytdlpStart);

    if (res.timedOut) {
      pitfalls.push(`yt-dlp exceeded ${YTDLP_TIMEOUT_MS}ms timeout and was SIGKILLed.`);
    }

    let meta: any = null;
    if (res.stdout.trim()) {
      try {
        meta = JSON.parse(res.stdout);
      } catch (e) {
        pitfalls.push(`yt-dlp JSON parse failed: ${(e as Error).message}`);
      }
    }

    const files = await fs.readdir(tmpDir);
    const vttFiles = files.filter((f) => f.endsWith('.vtt')).sort();
    // Prefer manual English sub if available over auto-sub (yt-dlp names both *.en.vtt; check meta.subtitles)
    let rawVttChars = 0;
    let cleanTranscript = '';
    let chosenSubFile: string | null = null;
    if (vttFiles.length > 0) {
      chosenSubFile = vttFiles[0];
      const rawVtt = await fs.readFile(path.join(tmpDir, chosenSubFile), 'utf-8');
      rawVttChars = rawVtt.length;
      cleanTranscript = parseVttToCleanText(rawVtt);
    }

    const manualLangs = meta?.subtitles ? Object.keys(meta.subtitles).filter((k) => k.startsWith('en')) : [];
    const autoLangs = meta?.automatic_captions ? Object.keys(meta.automatic_captions).filter((k) => k.startsWith('en')) : [];
    const chapters: Array<{ title: string; start_time: number }> = meta?.chapters ?? [];

    if (res.stderr.trim()) {
      const stderrSnippet = res.stderr.trim().slice(0, 240);
      if (/429|too many requests|sign in|bot|po_token|rate/i.test(stderrSnippet)) {
        pitfalls.push(`yt-dlp stderr warning/block: ${stderrSnippet}`);
      } else if (res.code !== 0) {
        pitfalls.push(`yt-dlp exit=${res.code}: ${stderrSnippet}`);
      }
    }

    if (meta) {
      const sections: string[] = [];
      sections.push(`Title: ${meta.title ?? oeTitle ?? ''}`);
      sections.push(`Channel: ${meta.channel ?? meta.uploader ?? oeAuthor ?? ''}`);
      if (meta.duration_string) sections.push(`Duration: ${meta.duration_string}`);
      if (chapters.length > 0) {
        sections.push(
          `Chapters (${chapters.length}):\n` +
            chapters.map((c) => `- [${Math.floor(c.start_time / 60)}:${String(Math.floor(c.start_time % 60)).padStart(2, '0')}] ${c.title}`).join('\n'),
        );
      }
      if (meta.description) sections.push(`Description:\n${meta.description}`);
      if (cleanTranscript) sections.push(`Transcript:\n${cleanTranscript}`);

      const capped = capText(sections.join('\n\n'));
      const hasTranscript = cleanTranscript.length > 100;
      if (capped.truncated) {
        pitfalls.push(`Transcript+metadata (${capped.rawChars} chars) exceeded 100,000-char cap and was head+tail truncated.`);
      }

      probes.unshift({
        name: 'yt-dlp (metadata + subs)',
        ok: hasTranscript,
        status: res.code ?? 'killed',
        latencyMs: ytdlpMs,
        detail: `manualEn=${manualLangs.join(',') || 'none'}, autoEn=${autoLangs.length}, chapters=${chapters.length}, subFile=${chosenSubFile ?? 'none'}, rawVtt=${rawVttChars}c, cleanTranscript=${cleanTranscript.length}c`,
      });

      return {
        id: sample.id,
        originalUrl: sample.url,
        canonicalUrl,
        strippedParams,
        platform: 'youtube',
        stageUsed: 'Stage 1 (yt-dlp)',
        adapterChainTried: chain,
        completeness: hasTranscript ? 'Full' : 'Partial',
        reason: hasTranscript ? null : 'no_captions',
        title: meta.title ?? oeTitle,
        author: meta.channel ?? meta.uploader ?? oeAuthor,
        contentChars: capped.text.length,
        rawContentChars: capped.rawChars,
        truncatedTo100k: capped.truncated,
        excerpt: makeExcerpt(cleanTranscript || meta.description || meta.title || ''),
        userNote: sample.telegramNote,
        waterfallLatencyMs: ytdlpMs,
        totalWithProbesMs: Math.round(performance.now() - startTime),
        playwrightUsed: false,
        signals: {
          ytdlpMs,
          duration: meta.duration_string,
          chaptersCount: chapters.length,
          manualEnSubs: manualLangs,
          autoEnSubsCount: autoLangs.length,
          rawVttChars,
          cleanTranscriptChars: cleanTranscript.length,
          subFilesDownloaded: vttFiles,
        },
        fallbackProbes: probes,
        pitfalls,
      };
    }

    probes.unshift({
      name: 'yt-dlp (metadata + subs)',
      ok: false,
      status: res.timedOut ? 'TIMEOUT' : (res.code ?? 'err'),
      latencyMs: ytdlpMs,
      detail: res.stderr.trim().slice(0, 180) || 'no JSON output',
    });

    // Fallback to YouTube oEmbed
    if (oeTitle) {
      chain.push('stage1:youtube:oembed');
      const fallbackText = `YouTube Video: ${oeTitle}\nChannel: ${oeAuthor ?? 'unknown'}`;
      return {
        id: sample.id,
        originalUrl: sample.url,
        canonicalUrl,
        strippedParams,
        platform: 'youtube',
        stageUsed: 'Stage 1 (YouTube oEmbed fallback)',
        adapterChainTried: chain,
        completeness: 'Metadata-Only',
        reason: /bot|sign in|429/i.test(res.stderr) ? 'bot_blocked' : 'unreachable',
        title: oeTitle,
        author: oeAuthor,
        contentChars: fallbackText.length,
        rawContentChars: fallbackText.length,
        truncatedTo100k: false,
        excerpt: makeExcerpt(fallbackText),
        userNote: sample.telegramNote,
        waterfallLatencyMs: Math.round(performance.now() - startTime),
        totalWithProbesMs: Math.round(performance.now() - startTime),
        playwrightUsed: false,
        signals: { ytdlpError: res.stderr.trim().slice(0, 200) },
        fallbackProbes: probes,
        pitfalls,
      };
    }

    chain.push('stage4:floor');
    return {
      id: sample.id,
      originalUrl: sample.url,
      canonicalUrl,
      strippedParams,
      platform: 'youtube',
      stageUsed: 'Stage 4 (Floor)',
      adapterChainTried: chain,
      completeness: 'Metadata-Only',
      reason: 'unreachable',
      title: sample.label,
      author: null,
      contentChars: 0,
      rawContentChars: 0,
      truncatedTo100k: false,
      excerpt: sample.telegramNote ?? canonicalUrl,
      userNote: sample.telegramNote,
      waterfallLatencyMs: Math.round(performance.now() - startTime),
      totalWithProbesMs: Math.round(performance.now() - startTime),
      playwrightUsed: false,
      signals: {},
      fallbackProbes: probes,
      pitfalls,
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// 3. Medium Adapter (Fast HTTP + Defuddle + Paywall/Cloudflare detector -> Single Playwright on CF -> RSS fallback)
async function extractMedium(
  sample: ExtractionSample,
  canonicalUrl: string,
  strippedParams: string[],
  startTime: number,
  pw: LazyPlaywright,
): Promise<ExtractionResult> {
  const chain = ['stage1:medium:http'];
  const probes: DiagnosticProbe[] = [];
  const pitfalls: string[] = [];

  const httpStart = performance.now();
  const httpRes = await safeFetchText(canonicalUrl);
  const httpMs = Math.round(performance.now() - httpStart);
  const httpSignals = inspectHtmlSignals(httpRes.body, httpRes.status, httpRes.headers);

  probes.push({
    name: 'Medium Fast HTTP',
    ok: httpRes.ok && !httpSignals.cloudflareChallenge,
    status: httpRes.status || httpRes.error,
    latencyMs: httpMs,
    detail: `cfChallenge=${httpSignals.cloudflareChallenge}, html=${httpRes.body.length}c, isAccessibleForFree=${httpSignals.isAccessibleForFree}, paywall=[${httpSignals.paywallSignals.join('; ')}]`,
  });

  // Also probe Medium public RSS feed for diagnostic comparison
  const parsed = new URL(canonicalUrl);
  let rssUrl: string | null = null;
  const segs = parsed.pathname.split('/').filter(Boolean);
  if (parsed.hostname === 'medium.com' && segs[0]?.startsWith('@')) {
    rssUrl = `https://medium.com/feed/${segs[0]}`;
  } else if (parsed.hostname.endsWith('.medium.com')) {
    rssUrl = `https://${parsed.hostname}/feed`;
  }
  if (rssUrl) {
    const rssStart = performance.now();
    const rssRes = await safeFetchText(rssUrl);
    const slug = segs[segs.length - 1] ?? '';
    const hasSlug = slug.length > 8 && rssRes.body.includes(slug.slice(-12));
    probes.push({
      name: 'Medium Public RSS (fallback)',
      ok: rssRes.ok && rssRes.body.includes('<rss'),
      status: rssRes.status || rssRes.error,
      latencyMs: Math.round(performance.now() - rssStart),
      detail: rssRes.ok
        ? `rssBytes=${rssRes.body.length}, containsTargetPost=${hasSlug}`
        : `failed: ${rssRes.error ?? rssRes.status}`,
    });
  }

  let activeHtml = httpRes.body;
  let activeUrl = httpRes.finalUrl;
  let activeSignals = httpSignals;
  let stageUsed = 'Stage 1 (Medium HTTP + Defuddle)';
  let playwrightUsed = false;
  let pwLatencyMs = 0;

  // Single Playwright attempt ONLY if Cloudflare JS challenge blocked Fast HTTP
  if (!httpRes.ok || httpSignals.cloudflareChallenge) {
    if (httpSignals.cloudflareChallenge || httpRes.status === 403 || httpRes.status === 503) {
      chain.push('stage3:playwright(cf-challenge)');
      playwrightUsed = true;
      const pwRes = await pw.renderHtml(canonicalUrl);
      pwLatencyMs = pwRes.latencyMs;
      const pwSignals = inspectHtmlSignals(pwRes.html, pwRes.status, {});
      probes.push({
        name: 'Stage 3 Playwright (CF retry)',
        ok: pwRes.ok && !pwSignals.cloudflareChallenge,
        status: pwRes.status || pwRes.error,
        latencyMs: pwRes.latencyMs,
        detail: `cfChallenge=${pwSignals.cloudflareChallenge}, html=${pwRes.html.length}c, isAccessibleForFree=${pwSignals.isAccessibleForFree}, paywall=[${pwSignals.paywallSignals.join('; ')}]`,
      });
      if (pwRes.html.length > 0 && !pwSignals.cloudflareChallenge) {
        activeHtml = pwRes.html;
        activeUrl = pwRes.finalUrl;
        activeSignals = pwSignals;
        stageUsed = 'Stage 3 (Medium Playwright + Defuddle)';
      } else {
        pitfalls.push(
          `Cloudflare/bot block persisted even after Stage 3 Playwright (status=${pwRes.status}, cfChallenge=${pwSignals.cloudflareChallenge}).`,
        );
      }
    }
  }

  if (activeHtml && !activeSignals.cloudflareChallenge) {
    const defuddled = await runDefuddle(activeHtml, activeUrl);
    const extracted = (defuddled.contentMarkdown || defuddled.content || '').trim();
    const wordCount = defuddled.wordCount || extracted.split(/\s+/).filter(Boolean).length;

    // Reading-time vs extracted word count heuristic (e.g. 6 min read ~= 1200+ words; < 40% suggests paywall truncation)
    const paywallSignals = [...activeSignals.paywallSignals];
    if (activeSignals.readingTimeMinutes && activeSignals.readingTimeMinutes >= 3) {
      const expectedMinWords = activeSignals.readingTimeMinutes * 160;
      if (wordCount < expectedMinWords * 0.4) {
        paywallSignals.push(`ratio:readingTime=${activeSignals.readingTimeMinutes}m_vs_words=${wordCount}`);
      }
    }

    const isPaywalled =
      activeSignals.isAccessibleForFree === false ||
      paywallSignals.some((s) => s.startsWith('text:') || s.startsWith('dom:') || s.startsWith('ratio:'));

    const capped = capText(extracted || activeSignals.ogDescription || '');

    return {
      id: sample.id,
      originalUrl: sample.url,
      canonicalUrl,
      strippedParams,
      platform: 'medium',
      stageUsed,
      adapterChainTried: chain,
      completeness: extracted.length < 150 ? 'Metadata-Only' : isPaywalled ? 'Partial' : 'Full',
      reason: extracted.length < 150 ? 'bot_blocked' : isPaywalled ? 'paywalled' : null,
      title: defuddled.title || activeSignals.title,
      author: defuddled.author || activeSignals.author,
      contentChars: capped.text.length,
      rawContentChars: capped.rawChars,
      truncatedTo100k: capped.truncated,
      excerpt: makeExcerpt(capped.text),
      userNote: sample.telegramNote,
      waterfallLatencyMs: httpMs + pwLatencyMs,
      totalWithProbesMs: Math.round(performance.now() - startTime),
      playwrightUsed,
      signals: {
        httpStatus: httpRes.status,
        cloudflareOnHttp: httpSignals.cloudflareChallenge,
        isAccessibleForFree: activeSignals.isAccessibleForFree,
        readingTimeMinutes: activeSignals.readingTimeMinutes,
        extractedWordCount: wordCount,
        paywallSignals,
      },
      fallbackProbes: probes,
      pitfalls,
    };
  }

  // Fallback to Stage 4 floor (Metadata-Only)
  chain.push('stage4:floor');
  const floorText = [activeSignals.ogTitle, activeSignals.ogDescription, sample.telegramNote].filter(Boolean).join('\n');
  return {
    id: sample.id,
    originalUrl: sample.url,
    canonicalUrl,
    strippedParams,
    platform: 'medium',
    stageUsed: 'Stage 4 (Floor)',
    adapterChainTried: chain,
    completeness: 'Metadata-Only',
    reason: 'bot_blocked',
    title: activeSignals.ogTitle || activeSignals.title || sample.label,
    author: activeSignals.author,
    contentChars: floorText.length,
    rawContentChars: floorText.length,
    truncatedTo100k: false,
    excerpt: makeExcerpt(floorText || canonicalUrl),
    userNote: sample.telegramNote,
    waterfallLatencyMs: httpMs + pwLatencyMs,
    totalWithProbesMs: Math.round(performance.now() - startTime),
    playwrightUsed,
    signals: {
      httpStatus: httpRes.status,
      cloudflareOnHttp: httpSignals.cloudflareChallenge,
    },
    fallbackProbes: probes,
    pitfalls,
  };
}

// 4. Instagram Adapter (Public HTML OG rejecting /accounts/login/ + Tokenless oEmbed -> Stage 4 Floor; NEVER Playwright)
async function extractInstagram(
  sample: ExtractionSample,
  canonicalUrl: string,
  strippedParams: string[],
  startTime: number,
): Promise<ExtractionResult> {
  const chain = ['stage1:instagram:public-html-og'];
  const probes: DiagnosticProbe[] = [];
  const pitfalls: string[] = [];

  // Step 1: Public HTML fetch with explicit /accounts/login/ rejection
  const htmlStart = performance.now();
  const htmlRes = await safeFetchText(canonicalUrl, { stopOnLoginRedirect: true });
  const htmlMs = Math.round(performance.now() - htmlStart);
  const htmlSignals = htmlRes.body ? inspectHtmlSignals(htmlRes.body, htmlRes.status, htmlRes.headers) : null;

  const isGenericTitle =
    !htmlSignals?.ogTitle ||
    /^instagram$/i.test(htmlSignals.ogTitle.trim()) ||
    /^login\s*[•·-]\s*instagram$/i.test(htmlSignals.ogTitle.trim());
  const hasRealOg = Boolean(
    htmlRes.ok &&
      htmlSignals &&
      ((htmlSignals.ogDescription && htmlSignals.ogDescription.length > 25 && !/create an account or log in to instagram/i.test(htmlSignals.ogDescription)) ||
        (!isGenericTitle && (htmlSignals.ogTitle?.length ?? 0) > 15)),
  );

  probes.push({
    name: 'Instagram Public HTML OG',
    ok: hasRealOg,
    status: htmlRes.status || htmlRes.error,
    latencyMs: htmlMs,
    detail: htmlRes.error
      ? `blocked: ${htmlRes.error} (redirects=${htmlRes.redirectChain.join(', ')})`
      : `title="${htmlSignals?.title ?? ''}", ogTitle="${htmlSignals?.ogTitle ?? ''}", ogDesc="${(htmlSignals?.ogDescription ?? '').slice(0, 120)}"`,
  });

  // Step 1b (diagnostic): Check whether Instagram returns og:title/og:description to a generic crawler UA vs Chrome UA
  const botStart = performance.now();
  const botHtmlRes = await safeFetchText(canonicalUrl, {
    stopOnLoginRedirect: true,
    headers: { 'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)' },
  });
  const botSignals = botHtmlRes.body ? inspectHtmlSignals(botHtmlRes.body, botHtmlRes.status, botHtmlRes.headers) : null;
  probes.push({
    name: 'Instagram Public HTML (link-preview UA diagnostic)',
    ok: Boolean(botSignals?.ogDescription && botSignals.ogDescription.length > 25),
    status: botHtmlRes.status || botHtmlRes.error,
    latencyMs: Math.round(performance.now() - botStart),
    detail: `ogTitle="${(botSignals?.ogTitle ?? '').slice(0, 80)}", ogDesc="${(botSignals?.ogDescription ?? '').slice(0, 120)}"`,
  });

  // Step 2: Probe Meta tokenless instagram_oembed (both graph.facebook.com and legacy api.instagram.com)
  chain.push('stage1:instagram:oembed');
  const oe1Start = performance.now();
  const oe1 = await safeFetchText(
    `https://graph.facebook.com/v22.0/instagram_oembed?url=${encodeURIComponent(canonicalUrl)}`,
    { allowJson: true },
  );
  const oe1Ms = Math.round(performance.now() - oe1Start);
  let oe1Json: Record<string, unknown> | null = null;
  if (oe1.ok) {
    try {
      oe1Json = JSON.parse(oe1.body);
    } catch {
      // ignore
    }
  }
  probes.push({
    name: 'Meta graph.facebook.com instagram_oembed (tokenless)',
    ok: oe1.ok && Boolean(oe1Json),
    status: oe1.status || oe1.error,
    latencyMs: oe1Ms,
    detail: oe1Json
      ? `keys=[${Object.keys(oe1Json).join(',')}] author=${JSON.stringify(oe1Json.author_name ?? null)} title=${JSON.stringify(oe1Json.title ?? null)} thumb=${Boolean(oe1Json.thumbnail_url)} htmlLen=${String(oe1Json.html ?? '').length}`
      : oe1.body.slice(0, 140) || oe1.error || 'empty',
  });

  const oe2Start = performance.now();
  const oe2 = await safeFetchText(
    `https://api.instagram.com/oembed/?url=${encodeURIComponent(canonicalUrl)}`,
    { allowJson: true },
  );
  const oe2IsJson = oe2.contentType.includes('json');
  probes.push({
    name: 'Legacy api.instagram.com/oembed (tokenless)',
    ok: oe2.ok && oe2IsJson,
    status: oe2.status || oe2.error,
    latencyMs: Math.round(performance.now() - oe2Start),
    detail: oe2IsJson ? oe2.body.slice(0, 140) : `returned HTML shell (${oe2.contentType}), NOT JSON`,
  });

  if (oe1Json && !oe1Json.title && !oe1Json.author_name) {
    pitfalls.push(
      `Meta tokenless instagram_oembed returned HTTP 200 JSON, but ONLY a bare blockquote shell (no title, no author_name, no caption, no thumbnail_url)! Keys: [${Object.keys(oe1Json).join(', ')}].`,
    );
  }
  if (!oe2IsJson) {
    pitfalls.push('Legacy api.instagram.com/oembed returns HTTP 200 HTML shell instead of JSON.');
  }

  if (hasRealOg && htmlSignals) {
    const pieces = [
      htmlSignals.ogTitle ? `Title: ${htmlSignals.ogTitle}` : null,
      htmlSignals.ogDescription ? `Caption/OG: ${htmlSignals.ogDescription}` : null,
      sample.telegramNote ? `User Note: ${sample.telegramNote}` : null,
    ].filter(Boolean);
    const capped = capText(pieces.join('\n\n'));
    return {
      id: sample.id,
      originalUrl: sample.url,
      canonicalUrl,
      strippedParams,
      platform: 'instagram',
      stageUsed: 'Stage 1 (Instagram Public OG)',
      adapterChainTried: chain,
      completeness: 'Partial',
      reason: 'preview_only',
      title: htmlSignals.ogTitle || htmlSignals.title,
      author: null,
      contentChars: capped.text.length,
      rawContentChars: capped.rawChars,
      truncatedTo100k: capped.truncated,
      excerpt: makeExcerpt(capped.text),
      userNote: sample.telegramNote,
      waterfallLatencyMs: htmlMs,
      totalWithProbesMs: Math.round(performance.now() - startTime),
      playwrightUsed: false,
      signals: {
        ogTitle: htmlSignals.ogTitle,
        ogDescription: htmlSignals.ogDescription,
        redirectChain: htmlRes.redirectChain,
      },
      fallbackProbes: probes,
      pitfalls,
    };
  }

  // Stage 4 No-Denial Floor
  chain.push('stage4:floor');
  const floorParts = [
    `URL: ${canonicalUrl}`,
    sample.telegramNote ? `User Note: ${sample.telegramNote}` : null,
  ].filter(Boolean);
  const floorText = floorParts.join('\n');
  pitfalls.push(
    sample.telegramNote
      ? 'Public HTML returned no usable OG caption; Stage 4 No-Denial floor relied on canonical URL + verbatim Telegram userNote.'
      : 'Public HTML returned no usable OG caption and no userNote was present; Stage 4 floor has only the canonical URL.',
  );

  return {
    id: sample.id,
    originalUrl: sample.url,
    canonicalUrl,
    strippedParams,
    platform: 'instagram',
    stageUsed: 'Stage 4 (No-Denial Floor)',
    adapterChainTried: chain,
    completeness: 'Metadata-Only',
    reason: 'login_wall',
    title: htmlSignals?.title && !isGenericTitle ? htmlSignals.title : `Instagram Reel (${new URL(canonicalUrl).pathname})`,
    author: null,
    contentChars: floorText.length,
    rawContentChars: floorText.length,
    truncatedTo100k: false,
    excerpt: makeExcerpt(floorText),
    userNote: sample.telegramNote,
    waterfallLatencyMs: htmlMs + oe1Ms,
    totalWithProbesMs: Math.round(performance.now() - startTime),
    playwrightUsed: false,
    signals: {
      httpStatus: htmlRes.status,
      htmlError: htmlRes.error ?? null,
      redirectChain: htmlRes.redirectChain,
      ogTitle: htmlSignals?.ogTitle ?? null,
      ogDescription: htmlSignals?.ogDescription ?? null,
      oembedKeys: oe1Json ? Object.keys(oe1Json) : null,
      oembedAuthor: oe1Json?.author_name ?? null,
      oembedTitle: oe1Json?.title ?? null,
    },
    fallbackProbes: probes,
    pitfalls,
  };
}

// 5. GitHub Repo Adapter (Public REST API repo + README -> Stage 2 HTML fallback)
async function extractGitHubRepo(
  sample: ExtractionSample,
  canonicalUrl: string,
  strippedParams: string[],
  startTime: number,
): Promise<ExtractionResult> {
  const chain = ['stage1:github:rest-api'];
  const probes: DiagnosticProbe[] = [];
  const pitfalls: string[] = [];

  const parsed = new URL(canonicalUrl);
  const [owner, repo] = parsed.pathname.split('/').filter(Boolean);

  const apiStart = performance.now();
  const [repoRes, readmeRes] = await Promise.all([
    safeFetchText(`https://api.github.com/repos/${owner}/${repo}`, {
      allowJson: true,
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    }),
    safeFetchText(`https://api.github.com/repos/${owner}/${repo}/readme`, {
      headers: { Accept: 'application/vnd.github.raw+json', 'X-GitHub-Api-Version': '2022-11-28' },
    }),
  ]);
  const apiMs = Math.round(performance.now() - apiStart);
  const rateRemaining = repoRes.headers['x-ratelimit-remaining'] ?? 'unknown';

  // Diagnostic probe: Stage 2 HTML + Defuddle fallback
  const htmlStart = performance.now();
  const htmlRes = await safeFetchText(canonicalUrl);
  let htmlDefuddleChars = 0;
  if (htmlRes.ok) {
    const d = await runDefuddle(htmlRes.body, htmlRes.finalUrl);
    htmlDefuddleChars = (d.contentMarkdown || d.content || '').length;
  }
  probes.push({
    name: 'GitHub Stage 2 HTML + Defuddle (fallback)',
    ok: htmlRes.ok && htmlDefuddleChars > 200,
    status: htmlRes.status || htmlRes.error,
    latencyMs: Math.round(performance.now() - htmlStart),
    detail: `defuddleChars=${htmlDefuddleChars}`,
  });

  if (repoRes.ok) {
    const meta = JSON.parse(repoRes.body);
    const readme = readmeRes.ok ? readmeRes.body : '';
    const sections = [
      `Repository: ${meta.full_name}`,
      meta.description ? `Description: ${meta.description}` : null,
      `Stars: ${meta.stargazers_count ?? 0} | Forks: ${meta.forks_count ?? 0} | Language: ${meta.language ?? 'n/a'}`,
      meta.topics?.length ? `Topics: ${meta.topics.join(', ')}` : null,
      meta.homepage ? `Homepage: ${meta.homepage}` : null,
      readme ? `\n--- README ---\n${readme}` : null,
    ].filter(Boolean);
    const capped = capText(sections.join('\n'));

    probes.unshift({
      name: 'GitHub REST API (repo + raw README)',
      ok: true,
      status: `${repoRes.status}/${readmeRes.status}`,
      latencyMs: apiMs,
      detail: `stars=${meta.stargazers_count}, readmeChars=${readme.length}, rateRemaining=${rateRemaining}/60`,
    });

    if (Number(rateRemaining) < 15) {
      pitfalls.push(`Unauthenticated GitHub API rate limit is low (${rateRemaining}/60 remaining).`);
    }

    return {
      id: sample.id,
      originalUrl: sample.url,
      canonicalUrl,
      strippedParams,
      platform: 'github-repo',
      stageUsed: 'Stage 1 (GitHub REST API)',
      adapterChainTried: chain,
      completeness: readme ? 'Full' : 'Partial',
      reason: readme ? null : 'preview_only',
      title: `${meta.full_name}${meta.description ? ` — ${meta.description}` : ''}`,
      author: meta.owner?.login ?? owner,
      contentChars: capped.text.length,
      rawContentChars: capped.rawChars,
      truncatedTo100k: capped.truncated,
      excerpt: makeExcerpt(meta.description ? `${meta.description} — ${readme}` : readme),
      userNote: sample.telegramNote,
      waterfallLatencyMs: apiMs,
      totalWithProbesMs: Math.round(performance.now() - startTime),
      playwrightUsed: false,
      signals: {
        stars: meta.stargazers_count,
        language: meta.language,
        topics: meta.topics,
        readmeChars: readme.length,
        rateRemaining,
      },
      fallbackProbes: probes,
      pitfalls,
    };
  }

  // Fallback to Stage 2 HTML
  chain.push('stage2:http+defuddle');
  if (htmlRes.ok) {
    const d = await runDefuddle(htmlRes.body, htmlRes.finalUrl);
    const capped = capText(d.contentMarkdown || d.content || '');
    return {
      id: sample.id,
      originalUrl: sample.url,
      canonicalUrl,
      strippedParams,
      platform: 'github-repo',
      stageUsed: 'Stage 2 (GitHub HTML fallback)',
      adapterChainTried: chain,
      completeness: capped.text.length > 200 ? 'Full' : 'Partial',
      reason: capped.text.length > 200 ? null : 'preview_only',
      title: d.title || `${owner}/${repo}`,
      author: owner,
      contentChars: capped.text.length,
      rawContentChars: capped.rawChars,
      truncatedTo100k: capped.truncated,
      excerpt: makeExcerpt(capped.text),
      userNote: sample.telegramNote,
      waterfallLatencyMs: Math.round(performance.now() - startTime),
      totalWithProbesMs: Math.round(performance.now() - startTime),
      playwrightUsed: false,
      signals: { apiStatus: repoRes.status },
      fallbackProbes: probes,
      pitfalls,
    };
  }

  chain.push('stage4:floor');
  return {
    id: sample.id,
    originalUrl: sample.url,
    canonicalUrl,
    strippedParams,
    platform: 'github-repo',
    stageUsed: 'Stage 4 (Floor)',
    adapterChainTried: chain,
    completeness: 'Metadata-Only',
    reason: 'unreachable',
    title: `${owner}/${repo}`,
    author: owner,
    contentChars: 0,
    rawContentChars: 0,
    truncatedTo100k: false,
    excerpt: canonicalUrl,
    userNote: sample.telegramNote,
    waterfallLatencyMs: Math.round(performance.now() - startTime),
    totalWithProbesMs: Math.round(performance.now() - startTime),
    playwrightUsed: false,
    signals: {},
    fallbackProbes: probes,
    pitfalls,
  };
}

// 6. Generic Web Adapter (Stage 2 HTTP + Defuddle -> Stage 3 Lazy Playwright ONLY on thin+SPA or CF -> Stage 4 Floor)
async function extractGenericWeb(
  sample: ExtractionSample,
  canonicalUrl: string,
  strippedParams: string[],
  startTime: number,
  pw: LazyPlaywright,
): Promise<ExtractionResult> {
  const chain = ['stage2:http+defuddle'];
  const probes: DiagnosticProbe[] = [];
  const pitfalls: string[] = [];

  const httpStart = performance.now();
  const httpRes = await safeFetchText(canonicalUrl);
  const httpMs = Math.round(performance.now() - httpStart);

  if (httpRes.ssrfBlocked) {
    return {
      id: sample.id,
      originalUrl: sample.url,
      canonicalUrl,
      strippedParams,
      platform: 'web',
      stageUsed: 'Stage 0 (SSRF Guard -> Floor)',
      adapterChainTried: ['stage0:ssrf'],
      completeness: 'Metadata-Only',
      reason: 'ssrf_blocked',
      title: canonicalUrl,
      author: null,
      contentChars: 0,
      rawContentChars: 0,
      truncatedTo100k: false,
      excerpt: sample.telegramNote ?? canonicalUrl,
      userNote: sample.telegramNote,
      waterfallLatencyMs: Math.round(performance.now() - startTime),
      totalWithProbesMs: Math.round(performance.now() - startTime),
      playwrightUsed: false,
      signals: { ssrfError: httpRes.error },
      fallbackProbes: probes,
      pitfalls,
    };
  }

  if (httpRes.unsupportedContentType) {
    return {
      id: sample.id,
      originalUrl: sample.url,
      canonicalUrl,
      strippedParams,
      platform: 'web',
      stageUsed: 'Stage 2 (Header Abort -> Floor)',
      adapterChainTried: chain,
      completeness: 'Metadata-Only',
      reason: 'unsupported_content_type',
      title: canonicalUrl,
      author: null,
      contentChars: 0,
      rawContentChars: 0,
      truncatedTo100k: false,
      excerpt: sample.telegramNote ?? canonicalUrl,
      userNote: sample.telegramNote,
      waterfallLatencyMs: Math.round(performance.now() - startTime),
      totalWithProbesMs: Math.round(performance.now() - startTime),
      playwrightUsed: false,
      signals: { contentType: httpRes.contentType },
      fallbackProbes: probes,
      pitfalls,
    };
  }

  const signals = inspectHtmlSignals(httpRes.body, httpRes.status, httpRes.headers);
  let defuddled = httpRes.body ? await runDefuddle(httpRes.body, httpRes.finalUrl) : null;
  let extracted = (defuddled?.contentMarkdown || defuddled?.content || '').trim();

  probes.push({
    name: 'Stage 2 Fast HTTP + Defuddle',
    ok: httpRes.ok && extracted.length >= 200,
    status: httpRes.status || httpRes.error,
    latencyMs: httpMs,
    detail: `defuddleChars=${extracted.length}, rawBodyChars=${signals.bodyTextChars}, spaMarkers=[${signals.spaMarkers.join(',')}], cfChallenge=${signals.cloudflareChallenge}`,
  });

  // Check if Defuddle severely under-extracted compared to raw body (common on non-article tag/index feeds!)
  if (httpRes.ok && extracted.length < 400 && signals.bodyTextChars > 1500) {
    pitfalls.push(
      `Defuddle extracted only ${extracted.length} chars while raw visible DOM body has ${signals.bodyTextChars} chars (non-article/index page under-extraction risk!).`,
    );
  }

  // Stage 3 trigger rule from ADR-0002:
  // ONLY trigger Playwright on thin extracted body (< 200 chars) + SPA shell markers OR soft Cloudflare JS challenge
  const shouldTriggerPlaywright =
    signals.cloudflareChallenge || (extracted.length < 200 && signals.spaMarkers.length > 0);

  let playwrightUsed = false;
  let stageUsed = 'Stage 2 (HTTP + Defuddle)';

  if (shouldTriggerPlaywright) {
    chain.push('stage3:playwright');
    playwrightUsed = true;
    const pwRes = await pw.renderHtml(canonicalUrl);
    const pwSignals = inspectHtmlSignals(pwRes.html, pwRes.status, {});
    const pwDefuddle = pwRes.html ? await runDefuddle(pwRes.html, pwRes.finalUrl) : null;
    const pwExtracted = (pwDefuddle?.contentMarkdown || pwDefuddle?.content || '').trim();

    probes.push({
      name: 'Stage 3 Lazy Playwright + Defuddle',
      ok: pwRes.ok && pwExtracted.length >= 200,
      status: pwRes.status || pwRes.error,
      latencyMs: pwRes.latencyMs,
      detail: `defuddleChars=${pwExtracted.length}, rawBodyChars=${pwSignals.bodyTextChars}`,
    });

    if (pwExtracted.length > extracted.length) {
      defuddled = pwDefuddle;
      extracted = pwExtracted;
      stageUsed = 'Stage 3 (Playwright + Defuddle)';
    }
  }

  if (extracted.length >= 200) {
    const capped = capText(extracted);
    return {
      id: sample.id,
      originalUrl: sample.url,
      canonicalUrl,
      strippedParams,
      platform: 'web',
      stageUsed,
      adapterChainTried: chain,
      completeness: 'Full',
      reason: null,
      title: defuddled?.title || signals.title,
      author: defuddled?.author || signals.author,
      contentChars: capped.text.length,
      rawContentChars: capped.rawChars,
      truncatedTo100k: capped.truncated,
      excerpt: makeExcerpt(capped.text),
      userNote: sample.telegramNote,
      waterfallLatencyMs: Math.round(performance.now() - startTime),
      totalWithProbesMs: Math.round(performance.now() - startTime),
      playwrightUsed,
      signals: {
        httpStatus: httpRes.status,
        rawBodyChars: signals.bodyTextChars,
        defuddleChars: extracted.length,
        spaMarkers: signals.spaMarkers,
        wouldTriggerPlaywright: shouldTriggerPlaywright,
        extractorType: defuddled?.extractorType ?? null,
      },
      fallbackProbes: probes,
      pitfalls,
    };
  }

  // Fallback to Stage 4 floor
  chain.push('stage4:floor');
  const floorText = [signals.ogTitle, signals.ogDescription || signals.metaDescription, sample.telegramNote]
    .filter(Boolean)
    .join('\n');
  return {
    id: sample.id,
    originalUrl: sample.url,
    canonicalUrl,
    strippedParams,
    platform: 'web',
    stageUsed: 'Stage 4 (Floor)',
    adapterChainTried: chain,
    completeness: 'Metadata-Only',
    reason: signals.cloudflareChallenge ? 'bot_blocked' : 'unreachable',
    title: signals.title || canonicalUrl,
    author: signals.author,
    contentChars: floorText.length,
    rawContentChars: floorText.length,
    truncatedTo100k: false,
    excerpt: makeExcerpt(floorText || canonicalUrl),
    userNote: sample.telegramNote,
    waterfallLatencyMs: Math.round(performance.now() - startTime),
    totalWithProbesMs: Math.round(performance.now() - startTime),
    playwrightUsed,
    signals: {
      httpStatus: httpRes.status,
      rawBodyChars: signals.bodyTextChars,
      defuddleChars: extracted.length,
      spaMarkers: signals.spaMarkers,
    },
    fallbackProbes: probes,
    pitfalls,
  };
}

// ---------- Main Waterfall Entry Point ----------

export async function runWaterfallOnSamples(samples: ExtractionSample[]): Promise<{
  results: ExtractionResult[];
  playwrightStats: { launchCount: number; launchLatencyMs: number };
}> {
  const pw = new LazyPlaywright();
  const results: ExtractionResult[] = [];
  try {
    for (const sample of samples) {
      const startTime = performance.now();
      const { canonicalUrl, strippedParams } = canonicalizeUrl(sample.url);
      const platform = routePlatform(canonicalUrl);

      let result: ExtractionResult;
      switch (platform) {
        case 'x':
          result = await extractX(sample, canonicalUrl, strippedParams, startTime);
          break;
        case 'youtube':
          result = await extractYouTube(sample, canonicalUrl, strippedParams, startTime);
          break;
        case 'medium':
          result = await extractMedium(sample, canonicalUrl, strippedParams, startTime, pw);
          break;
        case 'instagram':
          result = await extractInstagram(sample, canonicalUrl, strippedParams, startTime);
          break;
        case 'github-repo':
          result = await extractGitHubRepo(sample, canonicalUrl, strippedParams, startTime);
          break;
        default:
          result = await extractGenericWeb(sample, canonicalUrl, strippedParams, startTime, pw);
          break;
      }
      results.push(result);
    }
    return {
      results,
      playwrightStats: {
        launchCount: pw.launchCount,
        launchLatencyMs: pw.launchLatencyMs,
      },
    };
  } finally {
    await pw.close();
  }
}
