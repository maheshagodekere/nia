import { Defuddle } from 'defuddle/node';
import { parseHTML } from 'linkedom';

export interface HtmlSignals {
  readonly title: string | null;
  readonly ogTitle: string | null;
  readonly ogDescription: string | null;
  readonly description: string | null;
  readonly author: string | null;
  readonly publishedAt: number | null;
  readonly bodyText: string;
  readonly isAccessibleForFree: boolean | null;
  readonly readingTimeMinutes: number | null;
  readonly spaMarkers: readonly string[];
  readonly cloudflareChallenge: boolean;
  readonly paywallSignals: readonly string[];
}

export interface DefuddleOutput {
  readonly title: string | null;
  readonly author: string | null;
  readonly description: string | null;
  readonly text: string;
  readonly wordCount: number;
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

export function normalizeHtmlForDocument(html: string): string {
  const trimmed = html.trim();
  return /<html[\s>]/i.test(trimmed)
    ? trimmed
    : `<!doctype html><html><body>${trimmed}</body></html>`;
}

export function stripHtmlToText(html: string): string {
  if (!html || !html.trim()) return '';
  try {
    const { document } = parseHTML(normalizeHtmlForDocument(html));
    for (const el of document.querySelectorAll('script, style, noscript, svg')) {
      el.remove();
    }
    return (document.body?.textContent ?? '').replace(/\s+/g, ' ').trim();
  } catch {
    return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
}

export function inspectHtmlSignals(
  html: string,
  status = 200,
  headers: Record<string, string> = {},
): HtmlSignals {
  const cfHeader = (headers['cf-mitigated'] ?? '').toLowerCase() === 'challenge';

  if (!html || !html.trim()) {
    return {
      title: null,
      ogTitle: null,
      ogDescription: null,
      description: null,
      author: null,
      publishedAt: null,
      bodyText: '',
      isAccessibleForFree: null,
      readingTimeMinutes: null,
      spaMarkers: [],
      cloudflareChallenge: cfHeader,
      paywallSignals: [],
    };
  }

  try {
    const { document } = parseHTML(normalizeHtmlForDocument(html));
    const getMeta = (attr: 'property' | 'name', val: string): string | null => {
      const el = document.querySelector(`meta[${attr}="${val}"]`);
      return el?.getAttribute('content')?.trim() || null;
    };

    const ogTitle = getMeta('property', 'og:title');
    const ogDescription = getMeta('property', 'og:description');
    let title =
      ogTitle ||
      getMeta('name', 'twitter:title') ||
      document.querySelector('title')?.textContent?.trim() ||
      null;
    let description =
      ogDescription ||
      getMeta('name', 'description') ||
      getMeta('name', 'twitter:description') ||
      null;
    let author = getMeta('name', 'author') || getMeta('property', 'article:author') || null;
    let publishedAt =
      parseDateToEpochMs(getMeta('property', 'article:published_time')) ||
      parseDateToEpochMs(getMeta('name', 'pubdate')) ||
      null;

    let isAccessibleForFree: boolean | null = null;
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
          if (typeof record.isAccessibleForFree === 'boolean') {
            isAccessibleForFree = record.isAccessibleForFree;
          } else if (typeof record.isAccessibleForFree === 'string') {
            isAccessibleForFree = record.isAccessibleForFree.toLowerCase() === 'true';
          }
        }
      } catch {
        // Ignore malformed JSON-LD
      }
    }

    let readingTimeMinutes: number | null = null;
    const twitterData1 = getMeta('name', 'twitter:data1');
    const minMatch = (twitterData1 || html).match(/(\d+)\s+min\s+read/i);
    if (minMatch) {
      readingTimeMinutes = Number.parseInt(minMatch[1]!, 10);
    }

    const bodyClone = document.body?.cloneNode(true) as
      | {
          querySelectorAll?: (selector: string) => Iterable<{ remove: () => void }>;
          textContent?: string | null;
        }
      | undefined;
    if (bodyClone?.querySelectorAll) {
      for (const el of bodyClone.querySelectorAll('script, style, noscript, svg')) {
        el.remove();
      }
    }
    const bodyText = (bodyClone?.textContent ?? '').replace(/\s+/g, ' ').trim();

    const spaMarkers: string[] = [];
    if (document.querySelector('#__next')) spaMarkers.push('#__next');
    if (document.querySelector('#root')) spaMarkers.push('#root');
    if (document.querySelector('#app')) spaMarkers.push('#app');
    if (/enable javascript|javascript is required|you need to enable javascript/i.test(html)) {
      spaMarkers.push('enable-js-prompt');
    }

    const cloudflareChallenge =
      cfHeader ||
      ((status === 403 || status === 503) &&
        (/just a moment\.\.\./i.test(html) ||
          html.includes('_cf_chl_opt') ||
          html.includes('challenges.cloudflare.com') ||
          html.includes('cf-browser-verification')));

    const paywallSignals: string[] = [];
    if (isAccessibleForFree === false) {
      paywallSignals.push('jsonld:isAccessibleForFree=false');
    }
    if (
      /meteredContent/i.test(html) ||
      Boolean(document.querySelector('.meteredContent, [data-testid="paywall"]'))
    ) {
      paywallSignals.push('dom:meteredContent');
    }
    if (/member-only story/i.test(html)) {
      paywallSignals.push('text:Member-only story');
    }
    if (/continue reading on medium/i.test(html)) {
      paywallSignals.push('text:Continue reading on Medium');
    }
    if (/read the rest of this story/i.test(html)) {
      paywallSignals.push('text:Read the rest of this story');
    }
    if (/create an account to read the full story/i.test(html)) {
      paywallSignals.push('text:Create an account to read');
    }
    if (/free member-only/i.test(html)) {
      paywallSignals.push('text:Free member-only');
    }

    return {
      title,
      ogTitle,
      ogDescription,
      description,
      author,
      publishedAt,
      bodyText,
      isAccessibleForFree,
      readingTimeMinutes,
      spaMarkers,
      cloudflareChallenge,
      paywallSignals,
    };
  } catch {
    return {
      title: null,
      ogTitle: null,
      ogDescription: null,
      description: null,
      author: null,
      publishedAt: null,
      bodyText: '',
      isAccessibleForFree: null,
      readingTimeMinutes: null,
      spaMarkers: [],
      cloudflareChallenge: cfHeader,
      paywallSignals: [],
    };
  }
}

export async function runDefuddleSafely(
  html: string,
  url: string,
): Promise<DefuddleOutput | null> {
  const trimmed = html.trim();
  if (!trimmed) return null;

  try {
    // ADR-0002: useAsync: false keeps Defuddle strictly local & SSRF-safe.
    const result = await Defuddle(normalizeHtmlForDocument(trimmed), url, {
      markdown: true,
      useAsync: false,
    });
    const rawContent = (typeof result.content === 'string' ? result.content : '').trim();
    const wordCount =
      typeof result.wordCount === 'number' && result.wordCount > 0
        ? result.wordCount
        : rawContent.split(/\s+/).filter(Boolean).length;

    return {
      title: typeof result.title === 'string' && result.title.trim() ? result.title.trim() : null,
      author:
        typeof result.author === 'string' && result.author.trim() ? result.author.trim() : null,
      description:
        typeof result.description === 'string' && result.description.trim()
          ? result.description.trim()
          : null,
      text: rawContent,
      wordCount,
    };
  } catch {
    return null;
  }
}

export function detectPaywallWithReadingTime(
  signals: HtmlSignals,
  wordCount: number,
): { readonly isPaywalled: boolean; readonly reasons: readonly string[] } {
  const reasons = [...signals.paywallSignals];
  if (signals.readingTimeMinutes !== null && signals.readingTimeMinutes >= 3) {
    const expectedMinWords = signals.readingTimeMinutes * 160;
    if (wordCount < expectedMinWords * 0.4) {
      reasons.push(`ratio:readingTime=${signals.readingTimeMinutes}m_vs_words=${wordCount}`);
    }
  }
  const isPaywalled = signals.isAccessibleForFree === false || reasons.length > 0;
  return { isPaywalled, reasons };
}
