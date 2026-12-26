import type {
  BookmarkPlatform,
  CompletenessReason,
  ExtractionCompleteness,
} from './completeness.js';
import { createDefaultPlatformAdapters } from './extractors/index.js';
import { inspectHtmlSignals, runDefuddleSafely } from './extractors/html-signals.js';
import {
  assertSafeUrl,
  canonicalizeUrl,
  defaultDnsLookup,
  isLoginOrConsentBounceUrl,
  type DnsLookup,
} from './url.js';

export const MAX_EXTRACTED_TEXT_CHARS = 100_000;
export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
export const DEFAULT_EXTRACTION_CEILING_MS = 45_000;
export const DEFAULT_MAX_TRANSIENT_RETRIES = 1;
export const DEFAULT_RETRY_DELAY_MS = 150;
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
  readonly ssrfBlocked?: boolean;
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
  readonly maxTransientRetries?: number;
  readonly retryDelayMs?: number;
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

function isTransientHttpStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function safeFetchSingleAttempt(
  url: string,
  ports: ExtractionPorts,
  options: SafeFetchOptions = {},
): Promise<SafeFetchOutcome> {
  let currentUrl = url;

  for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop++) {
    if (options.signal?.aborted) {
      return {
        ok: false,
        status: 0,
        finalUrl: currentUrl,
        contentType: '',
        headers: {},
        body: '',
        error: 'aborted',
      };
    }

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

export async function safeFetchWithSsrfGuard(
  url: string,
  ports: ExtractionPorts,
  options: SafeFetchOptions = {},
): Promise<SafeFetchOutcome> {
  const maxRetries = options.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  let outcome = await safeFetchSingleAttempt(url, ports, options);

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (options.signal?.aborted) break;
    if (
      outcome.ok ||
      outcome.ssrfBlocked ||
      outcome.unsupportedContentType ||
      outcome.loginRedirect
    ) {
      break;
    }

    const isTransient =
      (outcome.status === 0 && outcome.error !== 'too_many_redirects' && outcome.error !== 'aborted') ||
      isTransientHttpStatus(outcome.status);
    if (!isTransient) break;

    await sleepWithSignal(retryDelayMs * (attempt + 1), options.signal);
    if (options.signal?.aborted) break;
    outcome = await safeFetchSingleAttempt(url, ports, options);
  }

  return outcome;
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
  readonly extractionCeilingMs?: number;
  readonly maxTransientRetries?: number;
  readonly retryDelayMs?: number;
  readonly onYtDlpResult?: (result: { readonly ok: boolean; readonly error?: string }) => void;
}

function resolveCanonicalDomain(
  rawUrl: string,
  finalUrl: string | null,
  fallbackDomain: string,
): {
  readonly resolvedUrl: string | null;
  readonly resolvedCanonicalUrl: string | null;
  readonly effectiveDomain: string;
} {
  const resolvedUrl = finalUrl && finalUrl !== rawUrl ? finalUrl : null;
  if (!resolvedUrl || isLoginOrConsentBounceUrl(resolvedUrl)) {
    return {
      resolvedUrl,
      resolvedCanonicalUrl: null,
      effectiveDomain: fallbackDomain,
    };
  }
  try {
    const parsed = canonicalizeUrl(resolvedUrl);
    return {
      resolvedUrl,
      resolvedCanonicalUrl: parsed.canonicalUrl,
      effectiveDomain: parsed.domain,
    };
  } catch {
    return {
      resolvedUrl,
      resolvedCanonicalUrl: null,
      effectiveDomain: fallbackDomain,
    };
  }
}

export function createUrlExtractor(
  portsInput: Partial<ExtractionPorts> = {},
  options: CreateUrlExtractorOptions = {},
): UrlExtractor {
  const ports = createDefaultExtractionPorts(portsInput);
  const platformAdapters: Partial<Record<BookmarkPlatform, PlatformExtractorAdapter>> = {
    ...createDefaultPlatformAdapters({ onYtDlpResult: options.onYtDlpResult }),
    ...(options.platformAdapters ?? {}),
  };
  const extractionCeilingMs = options.extractionCeilingMs ?? DEFAULT_EXTRACTION_CEILING_MS;
  const maxTransientRetries = options.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  async function extractWithinSignal(
    canonical: ReturnType<typeof canonicalizeUrl>,
    userNote: string | null,
    signal: AbortSignal,
  ): Promise<ExtractedContent> {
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
      safeFetchWithSsrfGuard(url, ports, {
        maxTransientRetries,
        retryDelayMs,
        signal,
        ...fetchOpts,
      });

    // Stage 1: Pluggable platform adapters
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
        signal,
      });
      if (adapted) {
        return adapted;
      }
    }

    // Stage 2: Fast HTTP + local defuddle/node (useAsync: false) + OpenGraph/JSON-LD
    const response = await safeFetch(canonical.rawUrl);
    const { resolvedUrl, resolvedCanonicalUrl, effectiveDomain } = resolveCanonicalDomain(
      canonical.rawUrl,
      response.finalUrl,
      canonical.domain,
    );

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
        domain: effectiveDomain,
        platform: canonical.platform,
        userNote,
        completenessReason: 'unsupported_content_type',
        extractorUsed: 'stage4:unsupported-content-type',
      });
    }

    const isPlainText = response.contentType.toLowerCase().includes('text/plain');
    if (response.ok && isPlainText) {
      const text = capExtractedText(response.body);
      if (text.length >= 200) {
        return {
          rawUrl: canonical.rawUrl,
          canonicalUrl: canonical.canonicalUrl,
          resolvedUrl,
          resolvedCanonicalUrl,
          domain: effectiveDomain,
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
        domain: effectiveDomain,
        platform: canonical.platform,
        description: text || null,
        userNote,
        completenessReason: 'unreachable',
        extractorUsed: 'stage4:empty-body',
      });
    }

    const meta = inspectHtmlSignals(response.body, response.status, response.headers);

    if (!response.ok && !meta.cloudflareChallenge) {
      return buildStage4Fallback({
        rawUrl: canonical.rawUrl,
        canonicalUrl: canonical.canonicalUrl,
        resolvedUrl,
        resolvedCanonicalUrl,
        domain: effectiveDomain,
        platform: canonical.platform,
        userNote,
        completenessReason: 'unreachable',
        extractorUsed: 'stage4:unreachable',
      });
    }

    const defuddled = response.ok
      ? await runDefuddleSafely(response.body, response.finalUrl)
      : null;

    let title = defuddled?.title || meta.title;
    let author = defuddled?.author || meta.author;
    let description = defuddled?.description || meta.description;
    let publishedAt = meta.publishedAt;
    const primaryText = capExtractedText(defuddled?.text || '');
    const fallbackBodyText = capExtractedText(meta.bodyText);

    // Prefer Defuddle content; fall back to visible body text if Defuddle under-extracted
    // a valid non-article page (e.g., index/tag feed)
    let bestText =
      primaryText.length >= 200
        ? primaryText
        : fallbackBodyText.length >= 200
          ? fallbackBodyText
          : primaryText || fallbackBodyText;
    let extractorUsed = 'stage2:http+defuddle';
    let finalResolvedUrl = resolvedUrl;
    let finalResolvedCanonical = resolvedCanonicalUrl;
    let finalDomain = effectiveDomain;
    let stillCloudflareBlocked = meta.cloudflareChallenge;

    // Stage 3: Lazy Playwright Chromium ONLY on thin body (<200 chars) + SPA shell markers
    // or soft Cloudflare JS challenge (never on normal pages, plain 404s, Instagram, or x.com).
    const shouldEscalateToPlaywright =
      Boolean(ports.fetchWithBrowser) &&
      (meta.cloudflareChallenge || (bestText.length < 200 && meta.spaMarkers.length > 0));

    if (shouldEscalateToPlaywright && ports.fetchWithBrowser) {
      const pwRes = await ports.fetchWithBrowser(canonical.rawUrl, { signal });
      if (pwRes.ssrfBlocked) {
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

      const pwMeta = inspectHtmlSignals(pwRes.html, pwRes.status, {});
      stillCloudflareBlocked = pwMeta.cloudflareChallenge || (meta.cloudflareChallenge && !pwRes.ok);

      if (pwRes.html.trim().length > 0 && !pwMeta.cloudflareChallenge) {
        const pwDefuddled = await runDefuddleSafely(pwRes.html, pwRes.finalUrl || canonical.rawUrl);
        const pwPrimary = capExtractedText(pwDefuddled?.text || '');
        const pwFallback = capExtractedText(pwMeta.bodyText);
        const pwBest =
          pwPrimary.length >= 200
            ? pwPrimary
            : pwFallback.length >= 200
              ? pwFallback
              : pwPrimary || pwFallback;

        if (pwBest.length > bestText.length) {
          bestText = pwBest;
          title = pwDefuddled?.title || pwMeta.title || title;
          author = pwDefuddled?.author || pwMeta.author || author;
          description = pwDefuddled?.description || pwMeta.description || description;
          publishedAt = pwMeta.publishedAt ?? publishedAt;
          extractorUsed = 'stage3:playwright+defuddle';
          const pwResolved = resolveCanonicalDomain(
            canonical.rawUrl,
            pwRes.finalUrl,
            canonical.domain,
          );
          finalResolvedUrl = pwResolved.resolvedUrl;
          finalResolvedCanonical = pwResolved.resolvedCanonicalUrl;
          finalDomain = pwResolved.effectiveDomain;
        }
      }
    }

    if (bestText.length >= 200 && !stillCloudflareBlocked) {
      return {
        rawUrl: canonical.rawUrl,
        canonicalUrl: canonical.canonicalUrl,
        resolvedUrl: finalResolvedUrl,
        resolvedCanonicalUrl: finalResolvedCanonical,
        domain: finalDomain,
        platform: canonical.platform,
        title,
        description,
        author,
        publishedAt,
        extractedText: bestText,
        userNote,
        completeness: 'full',
        completenessReason: null,
        extractorUsed,
      };
    }

    if (stillCloudflareBlocked) {
      return buildStage4Fallback({
        rawUrl: canonical.rawUrl,
        canonicalUrl: canonical.canonicalUrl,
        resolvedUrl: finalResolvedUrl,
        resolvedCanonicalUrl: finalResolvedCanonical,
        domain: finalDomain,
        platform: canonical.platform,
        title,
        description,
        author,
        publishedAt,
        userNote,
        completenessReason: 'bot_blocked',
        extractorUsed: 'stage4:bot-blocked',
      });
    }

    // If we got meaningful OG/meta description or short visible text, save as partial preview
    const previewText = capExtractedText([description, bestText].filter(Boolean).join('\n\n'));
    if (previewText.length > 0 && (title || description)) {
      return {
        rawUrl: canonical.rawUrl,
        canonicalUrl: canonical.canonicalUrl,
        resolvedUrl: finalResolvedUrl,
        resolvedCanonicalUrl: finalResolvedCanonical,
        domain: finalDomain,
        platform: canonical.platform,
        title,
        description,
        author,
        publishedAt,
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
      resolvedUrl: finalResolvedUrl,
      resolvedCanonicalUrl: finalResolvedCanonical,
      domain: finalDomain,
      platform: canonical.platform,
      title,
      description,
      author,
      publishedAt,
      userNote,
      completenessReason: 'unreachable',
      extractorUsed: 'stage4:no-denial',
    });
  }

  return {
    async extract(input: ExtractInput): Promise<ExtractedContent> {
      const userNote = input.userNote?.trim() ? input.userNote.trim() : null;
      const canonical = canonicalizeUrl(input.rawUrl);

      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      input.signal?.addEventListener('abort', onExternalAbort, { once: true });

      let ceilingTimer: ReturnType<typeof setTimeout> | null = null;
      const ceilingPromise = new Promise<ExtractedContent>((resolve) => {
        ceilingTimer = setTimeout(() => {
          controller.abort();
          resolve(
            buildStage4Fallback({
              rawUrl: canonical.rawUrl,
              canonicalUrl: canonical.canonicalUrl,
              resolvedUrl: null,
              resolvedCanonicalUrl: null,
              domain: canonical.domain,
              platform: canonical.platform,
              userNote,
              completenessReason: 'unreachable',
              extractorUsed: 'stage4:ceiling-timeout',
            }),
          );
        }, extractionCeilingMs);
      });

      try {
        return await Promise.race([
          extractWithinSignal(canonical, userNote, controller.signal),
          ceilingPromise,
        ]);
      } finally {
        if (ceilingTimer) clearTimeout(ceilingTimer);
        input.signal?.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}
