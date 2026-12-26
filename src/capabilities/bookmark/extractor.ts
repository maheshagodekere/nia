import { Defuddle } from 'defuddle/node';
import { parseHTML } from 'linkedom';
import type {
  BookmarkPlatform,
  CompletenessReason,
  ExtractionCompleteness,
} from './completeness.js';
import {
  assertSafeUrl,
  canonicalizeUrl,
  defaultDnsLookup,
  type DnsLookup,
} from './url.js';

export const MAX_EXTRACTED_TEXT_CHARS = 100_000;
export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
export const MAX_HTTP_REDIRECTS = 5;
export const MAX_HTTP_BODY_BYTES = 10 * 1024 * 1024;

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

export interface ExtractionHttpRequestOptions {
  readonly headers?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface ExtractionHttpResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export type ExtractionHttpFetch = (
  url: string,
  options?: ExtractionHttpRequestOptions,
) => Promise<ExtractionHttpResponse>;

export interface SubprocessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type SubprocessRunner = (
  command: string,
  args: readonly string[],
  options?: { readonly timeoutMs?: number; readonly cwd?: string; readonly signal?: AbortSignal },
) => Promise<SubprocessResult>;

export interface BrowserFetchResult {
  readonly ok: boolean;
  readonly status: number;
  readonly finalUrl: string;
  readonly html: string;
  readonly error?: string;
}

export type BrowserFetcher = (
  url: string,
  options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
) => Promise<BrowserFetchResult>;

/**
 * Pluggable external I/O boundary for URL extraction (used by Stage 1-3 adapters in #20 and
 * stubbed in the Assistant Shell Composition-Root Test Harness).
 */
export interface ExtractionPorts {
  readonly dnsLookup: DnsLookup;
  readonly httpFetch: ExtractionHttpFetch;
  readonly runSubprocess?: SubprocessRunner;
  readonly fetchWithBrowser?: BrowserFetcher;
}

export interface ExtractInput {
  readonly rawUrl: string;
  readonly userNote?: string | null;
  readonly signal?: AbortSignal;
}

export interface ExtractedContent {
  readonly rawUrl: string;
  readonly canonicalUrl: string;
  readonly resolvedUrl: string | null;
  readonly resolvedCanonicalUrl: string | null;
  readonly domain: string;
  readonly platform: BookmarkPlatform;
  readonly title: string | null;
  readonly description: string | null;
  readonly author: string | null;
  readonly publishedAt: number | null;
  readonly extractedText: string;
  readonly userNote: string | null;
  readonly completeness: ExtractionCompleteness;
  readonly completenessReason: CompletenessReason;
  readonly extractorUsed: string;
}

export interface PlatformExtractorContext {
  readonly rawUrl: string;
  readonly canonicalUrl: string;
  readonly domain: string;
  readonly platform: BookmarkPlatform;
  readonly userNote: string | null;
  readonly ports: ExtractionPorts;
  readonly safeFetch: (
    url: string,
    options?: SafeFetchOptions,
  ) => Promise<SafeFetchOutcome>;
  readonly signal?: AbortSignal;
}

/**
 * Extension seam for Wave 3 Ticket #20 platform adapters (x, youtube, medium, instagram, github).
 * Returning null falls through to Stage 2 generic HTTP extraction.
 */
export type PlatformExtractorAdapter = (
  ctx: PlatformExtractorContext,
) => Promise<ExtractedContent | null>;

export interface UrlExtractor {
  extract(input: ExtractInput): Promise<ExtractedContent>;
}

export interface SafeFetchOptions {
  readonly headers?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly allowJson?: boolean;
  readonly stopOnLoginRedirect?: boolean;
  readonly signal?: AbortSignal;
}

export interface SafeFetchOutcome {
  readonly ok: boolean;
  readonly status: number;
  readonly finalUrl: string;
  readonly contentType: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly ssrfBlocked?: boolean;
  readonly unsupportedContentType?: boolean;
  readonly loginRedirect?: boolean;
  readonly error?: string;
}

function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

function isSupportedTextContentType(contentType: string, allowJson: boolean): boolean {
  const lower = contentType.toLowerCase();
  if (lower === '') return true;
  if (lower.includes('text/html') || lower.includes('application/xhtml+xml')) return true;
  if (lower.includes('text/plain') || lower.includes('text/markdown')) return true;
  if (lower.includes('xml')) return true;
  if (allowJson && lower.includes('json')) return true;
  return false;
}

export const defaultHttpFetch: ExtractionHttpFetch = async (url, options) => {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  options?.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        ...(options?.headers ?? {}),
      },
    });

    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    const contentType = headers['content-type'] ?? '';
    const isRedirect = response.status >= 300 && response.status < 400 && Boolean(headers.location);
    if (!isRedirect && !isSupportedTextContentType(contentType, true)) {
      await response.body?.cancel();
      return {
        status: response.status,
        headers,
        body: '',
      };
    }

    const reader = response.body?.getReader();
    let body = '';
    if (reader) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_HTTP_BODY_BYTES) {
            await reader.cancel();
            break;
          }
          chunks.push(value);
        }
      }
      body = Buffer.concat(chunks).toString('utf-8');
    } else {
      body = await response.text();
    }

    return {
      status: response.status,
      headers,
      body,
    };
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onExternalAbort);
  }
};

export function createDefaultExtractionPorts(
  overrides: Partial<ExtractionPorts> = {},
): ExtractionPorts {
  return {
    dnsLookup: overrides.dnsLookup ?? defaultDnsLookup,
    httpFetch: overrides.httpFetch ?? defaultHttpFetch,
    runSubprocess: overrides.runSubprocess,
    fetchWithBrowser: overrides.fetchWithBrowser,
  };
}

export function capExtractedText(text: string): string {
  const cleaned = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (cleaned.length <= MAX_EXTRACTED_TEXT_CHARS) {
    return cleaned;
  }
  const headLen = Math.floor(MAX_EXTRACTED_TEXT_CHARS * 0.75);
  const marker = '\n\n[... truncated to 100,000-char cap ...]\n\n';
  const tailLen = MAX_EXTRACTED_TEXT_CHARS - headLen - marker.length;
  return cleaned.slice(0, headLen) + marker + cleaned.slice(cleaned.length - tailLen);
}

export async function safeFetchWithSsrfGuard(
  url: string,
  ports: ExtractionPorts,
  options: SafeFetchOptions = {},
): Promise<SafeFetchOutcome> {
  let currentUrl = url;

  for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop++) {
    const ssrf = await assertSafeUrl(currentUrl, ports.dnsLookup);
    if (!ssrf.ok) {
      return {
        ok: false,
        status: 0,
        finalUrl: currentUrl,
        contentType: '',
        headers: {},
        body: '',
        ssrfBlocked: ssrf.isSsrf,
        error: ssrf.reason,
      };
    }

    let rawResponse: ExtractionHttpResponse;
    try {
      rawResponse = await ports.httpFetch(currentUrl, {
        headers: options.headers,
        timeoutMs: options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
        signal: options.signal,
      });
    } catch (error) {
      return {
        ok: false,
        status: 0,
        finalUrl: currentUrl,
        contentType: '',
        headers: {},
        body: '',
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const headers = normalizeHeaders(rawResponse.headers);
    const contentType = headers['content-type'] ?? '';

    if (rawResponse.status >= 300 && rawResponse.status < 400 && headers.location) {
      let nextUrl: string;
      try {
        nextUrl = new URL(headers.location, currentUrl).toString();
      } catch {
        return {
          ok: false,
          status: rawResponse.status,
          finalUrl: currentUrl,
          contentType,
          headers,
          body: '',
          error: 'invalid_redirect_location',
        };
      }

      if (options.stopOnLoginRedirect && /\/accounts\/login/i.test(nextUrl)) {
        return {
          ok: false,
          status: rawResponse.status,
          finalUrl: nextUrl,
          contentType,
          headers,
          body: '',
          loginRedirect: true,
          error: 'login_redirect',
        };
      }

      currentUrl = nextUrl;
      continue;
    }

    if (!isSupportedTextContentType(contentType, options.allowJson ?? false)) {
      return {
        ok: false,
        status: rawResponse.status,
        finalUrl: currentUrl,
        contentType,
        headers,
        body: '',
        unsupportedContentType: true,
        error: `unsupported_content_type:${contentType}`,
      };
    }

    return {
      ok: rawResponse.status >= 200 && rawResponse.status < 300,
      status: rawResponse.status,
      finalUrl: currentUrl,
      contentType,
      headers,
      body: rawResponse.body,
    };
  }

  return {
    ok: false,
    status: 0,
    finalUrl: currentUrl,
    contentType: '',
    headers: {},
    body: '',
    error: 'too_many_redirects',
  };
}

interface ParsedHtmlMetadata {
  readonly title: string | null;
  readonly description: string | null;
  readonly author: string | null;
  readonly publishedAt: number | null;
  readonly bodyText: string;
}

function parseDateToEpochMs(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function extractAuthorName(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractAuthorName(item);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object' && 'name' in value) {
    const name = (value as { name?: unknown }).name;
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return null;
}

function parseHtmlMetadata(html: string): ParsedHtmlMetadata {
  if (!html || !html.trim()) {
    return {
      title: null,
      description: null,
      author: null,
      publishedAt: null,
      bodyText: '',
    };
  }

  // Guard fragment/non-document HTML so linkedom always receives a valid HTML document.
  const normalizedHtml = /<html[\s>]/i.test(html)
    ? html
    : `<!doctype html><html><body>${html}</body></html>`;

  try {
    const { document } = parseHTML(normalizedHtml);
    const getMeta = (attr: 'property' | 'name', val: string): string | null => {
      const el = document.querySelector(`meta[${attr}="${val}"]`);
      return el?.getAttribute('content')?.trim() || null;
    };

    let title =
      getMeta('property', 'og:title') ||
      getMeta('name', 'twitter:title') ||
      document.querySelector('title')?.textContent?.trim() ||
      null;
    let description =
      getMeta('property', 'og:description') ||
      getMeta('name', 'description') ||
      getMeta('name', 'twitter:description') ||
      null;
    let author = getMeta('name', 'author') || getMeta('property', 'article:author') || null;
    let publishedAt =
      parseDateToEpochMs(getMeta('property', 'article:published_time')) ||
      parseDateToEpochMs(getMeta('name', 'pubdate')) ||
      null;

    const ldScripts = [...document.querySelectorAll('script[type="application/ld+json"]')];
    for (const script of ldScripts) {
      const raw = script.textContent?.trim();
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as unknown;
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const record = item as Record<string, unknown>;
          if (!title && typeof record.headline === 'string' && record.headline.trim()) {
            title = record.headline.trim();
          }
          if (!description && typeof record.description === 'string' && record.description.trim()) {
            description = record.description.trim();
          }
          if (!author) {
            author = extractAuthorName(record.author);
          }
          if (publishedAt === null) {
            publishedAt = parseDateToEpochMs(record.datePublished);
          }
        }
      } catch {
        // Ignore malformed JSON-LD
      }
    }

    const bodyClone = document.body?.cloneNode(true) as
      | { querySelectorAll?: (selector: string) => Iterable<{ remove: () => void }>; textContent?: string | null }
      | undefined;
    if (bodyClone?.querySelectorAll) {
      for (const el of bodyClone.querySelectorAll('script, style, noscript, svg')) {
        el.remove();
      }
    }
    const bodyText = (bodyClone?.textContent ?? '').replace(/\s+/g, ' ').trim();

    return { title, description, author, publishedAt, bodyText };
  } catch {
    return {
      title: null,
      description: null,
      author: null,
      publishedAt: null,
      bodyText: '',
    };
  }
}

async function runDefuddleSafely(
  html: string,
  url: string,
): Promise<{ title: string | null; author: string | null; description: string | null; text: string } | null> {
  const trimmed = html.trim();
  if (!trimmed) return null;

  // Guard non-HTML/fragment input before passing to Defuddle/linkedom.
  const safeHtml = /<html[\s>]/i.test(trimmed)
    ? trimmed
    : `<!doctype html><html><body>${trimmed}</body></html>`;

  try {
    // IMPORTANT (ADR-0002): useAsync: false keeps Defuddle strictly local & SSRF-safe.
    const result = await Defuddle(safeHtml, url, { markdown: true, useAsync: false });
    const rawContent =
      (typeof result.content === 'string' ? result.content : '') || '';
    return {
      title: typeof result.title === 'string' && result.title.trim() ? result.title.trim() : null,
      author: typeof result.author === 'string' && result.author.trim() ? result.author.trim() : null,
      description:
        typeof result.description === 'string' && result.description.trim()
          ? result.description.trim()
          : null,
      text: rawContent.trim(),
    };
  } catch {
    return null;
  }
}

function buildStage4Fallback(params: {
  rawUrl: string;
  canonicalUrl: string;
  resolvedUrl: string | null;
  resolvedCanonicalUrl: string | null;
  domain: string;
  platform: BookmarkPlatform;
  title?: string | null;
  description?: string | null;
  author?: string | null;
  publishedAt?: number | null;
  userNote: string | null;
  completenessReason: CompletenessReason;
  extractorUsed: string;
}): ExtractedContent {
  return {
    rawUrl: params.rawUrl,
    canonicalUrl: params.canonicalUrl,
    resolvedUrl: params.resolvedUrl,
    resolvedCanonicalUrl: params.resolvedCanonicalUrl,
    domain: params.domain,
    platform: params.platform,
    title: params.title ?? null,
    description: params.description ?? null,
    author: params.author ?? null,
    publishedAt: params.publishedAt ?? null,
    extractedText: '',
    userNote: params.userNote,
    completeness: 'metadata_only',
    completenessReason: params.completenessReason,
    extractorUsed: params.extractorUsed,
  };
}

export interface CreateUrlExtractorOptions {
  readonly platformAdapters?: Partial<Record<BookmarkPlatform, PlatformExtractorAdapter>>;
}

export function createUrlExtractor(
  portsInput: Partial<ExtractionPorts> = {},
  options: CreateUrlExtractorOptions = {},
): UrlExtractor {
  const ports = createDefaultExtractionPorts(portsInput);
  const platformAdapters = options.platformAdapters ?? {};

  return {
    async extract(input: ExtractInput): Promise<ExtractedContent> {
      const userNote = input.userNote?.trim() ? input.userNote.trim() : null;
      const canonical = canonicalizeUrl(input.rawUrl);

      // Stage 0: SSRF guard before any outbound request
      const initialSsrf = await assertSafeUrl(canonical.rawUrl, ports.dnsLookup);
      if (!initialSsrf.ok) {
        return buildStage4Fallback({
          rawUrl: canonical.rawUrl,
          canonicalUrl: canonical.canonicalUrl,
          resolvedUrl: null,
          resolvedCanonicalUrl: null,
          domain: canonical.domain,
          platform: canonical.platform,
          userNote,
          completenessReason: initialSsrf.isSsrf ? 'ssrf_blocked' : 'unreachable',
          extractorUsed: initialSsrf.isSsrf ? 'stage0:ssrf-guard' : 'stage4:no-denial',
        });
      }

      const safeFetch = (url: string, fetchOpts?: SafeFetchOptions) =>
        safeFetchWithSsrfGuard(url, ports, { signal: input.signal, ...fetchOpts });

      // Stage 1: Pluggable platform adapter hook (populated by Ticket #20)
      const adapter = platformAdapters[canonical.platform];
      if (adapter) {
        const adapted = await adapter({
          rawUrl: canonical.rawUrl,
          canonicalUrl: canonical.canonicalUrl,
          domain: canonical.domain,
          platform: canonical.platform,
          userNote,
          ports,
          safeFetch,
          signal: input.signal,
        });
        if (adapted) {
          return adapted;
        }
      }

      // Stage 2: Fast HTTP + local defuddle/node (useAsync: false) + OpenGraph/JSON-LD
      const response = await safeFetch(canonical.rawUrl);
      const resolvedUrl =
        response.finalUrl && response.finalUrl !== canonical.rawUrl ? response.finalUrl : null;
      let resolvedCanonicalUrl: string | null = null;
      if (resolvedUrl && !/\/accounts\/login/i.test(resolvedUrl)) {
        try {
          resolvedCanonicalUrl = canonicalizeUrl(resolvedUrl).canonicalUrl;
        } catch {
          resolvedCanonicalUrl = null;
        }
      }

      if (response.ssrfBlocked) {
        return buildStage4Fallback({
          rawUrl: canonical.rawUrl,
          canonicalUrl: canonical.canonicalUrl,
          resolvedUrl: null,
          resolvedCanonicalUrl: null,
          domain: canonical.domain,
          platform: canonical.platform,
          userNote,
          completenessReason: 'ssrf_blocked',
          extractorUsed: 'stage0:ssrf-guard',
        });
      }

      if (response.unsupportedContentType) {
        return buildStage4Fallback({
          rawUrl: canonical.rawUrl,
          canonicalUrl: canonical.canonicalUrl,
          resolvedUrl,
          resolvedCanonicalUrl,
          domain: canonical.domain,
          platform: canonical.platform,
          userNote,
          completenessReason: 'unsupported_content_type',
          extractorUsed: 'stage4:unsupported-content-type',
        });
      }

      if (!response.ok) {
        return buildStage4Fallback({
          rawUrl: canonical.rawUrl,
          canonicalUrl: canonical.canonicalUrl,
          resolvedUrl,
          resolvedCanonicalUrl,
          domain: canonical.domain,
          platform: canonical.platform,
          userNote,
          completenessReason: 'unreachable',
          extractorUsed: 'stage4:unreachable',
        });
      }

      const isPlainText = response.contentType.toLowerCase().includes('text/plain');
      if (isPlainText) {
        const text = capExtractedText(response.body);
        if (text.length >= 200) {
          return {
            rawUrl: canonical.rawUrl,
            canonicalUrl: canonical.canonicalUrl,
            resolvedUrl,
            resolvedCanonicalUrl,
            domain: canonical.domain,
            platform: canonical.platform,
            title: null,
            description: null,
            author: null,
            publishedAt: null,
            extractedText: text,
            userNote,
            completeness: 'full',
            completenessReason: null,
            extractorUsed: 'stage2:http-text',
          };
        }
        return buildStage4Fallback({
          rawUrl: canonical.rawUrl,
          canonicalUrl: canonical.canonicalUrl,
          resolvedUrl,
          resolvedCanonicalUrl,
          domain: canonical.domain,
          platform: canonical.platform,
          description: text || null,
          userNote,
          completenessReason: 'unreachable',
          extractorUsed: 'stage4:empty-body',
        });
      }

      const meta = parseHtmlMetadata(response.body);
      const defuddled = await runDefuddleSafely(response.body, response.finalUrl);

      const title = defuddled?.title || meta.title;
      const author = defuddled?.author || meta.author;
      const description = defuddled?.description || meta.description;
      const primaryText = capExtractedText(defuddled?.text || '');
      const fallbackBodyText = capExtractedText(meta.bodyText);

      // Prefer Defuddle content; fall back to visible body text if Defuddle under-extracted
      // a valid non-article page (e.g., index/tag feed)
      const bestText =
        primaryText.length >= 200
          ? primaryText
          : fallbackBodyText.length >= 200
            ? fallbackBodyText
            : primaryText || fallbackBodyText;

      if (bestText.length >= 200) {
        return {
          rawUrl: canonical.rawUrl,
          canonicalUrl: canonical.canonicalUrl,
          resolvedUrl,
          resolvedCanonicalUrl,
          domain: canonical.domain,
          platform: canonical.platform,
          title,
          description,
          author,
          publishedAt: meta.publishedAt,
          extractedText: bestText,
          userNote,
          completeness: 'full',
          completenessReason: null,
          extractorUsed: 'stage2:http+defuddle',
        };
      }

      // If we got meaningful OG/meta description or short visible text, save as partial preview
      const previewText = capExtractedText([description, bestText].filter(Boolean).join('\n\n'));
      if (previewText.length > 0 && (title || description)) {
        return {
          rawUrl: canonical.rawUrl,
          canonicalUrl: canonical.canonicalUrl,
          resolvedUrl,
          resolvedCanonicalUrl,
          domain: canonical.domain,
          platform: canonical.platform,
          title,
          description,
          author,
          publishedAt: meta.publishedAt,
          extractedText: previewText,
          userNote,
          completeness: 'partial',
          completenessReason: 'preview_only',
          extractorUsed: 'stage2:http+metadata',
        };
      }

      // Stage 4 guaranteed No-Denial floor
      return buildStage4Fallback({
        rawUrl: canonical.rawUrl,
        canonicalUrl: canonical.canonicalUrl,
        resolvedUrl,
        resolvedCanonicalUrl,
        domain: canonical.domain,
        platform: canonical.platform,
        title,
        description,
        author,
        publishedAt: meta.publishedAt,
        userNote,
        completenessReason: 'unreachable',
        extractorUsed: 'stage4:no-denial',
      });
    },
  };
}
