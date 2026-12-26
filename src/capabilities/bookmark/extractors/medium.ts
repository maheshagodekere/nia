import {
  capExtractedText,
  type ExtractedContent,
  type PlatformExtractorAdapter,
} from '../extractor.js';
import { canonicalizeUrl, isLoginOrConsentBounceUrl } from '../url.js';
import {
  detectPaywallWithReadingTime,
  inspectHtmlSignals,
  runDefuddleSafely,
  stripHtmlToText,
} from './html-signals.js';

function resolveMediumRssUrl(canonicalUrl: string): { rssUrl: string; slugHint: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(canonicalUrl);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const segs = parsed.pathname.split('/').filter(Boolean);
  const lastSeg = segs[segs.length - 1] ?? '';
  const slugHint = lastSeg.length >= 8 ? lastSeg.slice(-12) : lastSeg;

  if (host === 'medium.com' || host === 'www.medium.com') {
    if (segs[0]?.startsWith('@')) {
      return { rssUrl: `https://medium.com/feed/${segs[0]}`, slugHint };
    }
    if (segs.length >= 2 && segs[0] && segs[0] !== 'p') {
      return { rssUrl: `https://medium.com/feed/${segs[0]}`, slugHint };
    }
    return null;
  }

  if (host.endsWith('.medium.com')) {
    return { rssUrl: `https://${host}/feed`, slugHint };
  }

  return null;
}

function unwrapCdata(raw: string): string {
  return raw.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
}

function extractXmlTag(block: string, tagName: string): string | null {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = block.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i'));
  if (!match || !match[1]) return null;
  return unwrapCdata(match[1]);
}

function findMatchingRssItem(
  rssXml: string,
  canonicalUrl: string,
  slugHint: string,
): {
  readonly title: string | null;
  readonly author: string | null;
  readonly publishedAt: number | null;
  readonly contentHtml: string;
} | null {
  const itemMatches = rssXml.match(/<item\b[\s\S]*?<\/item>/gi);
  if (!itemMatches) return null;

  for (const itemXml of itemMatches) {
    const link = extractXmlTag(itemXml, 'link') ?? '';
    const guid = extractXmlTag(itemXml, 'guid') ?? '';
    const matchesTarget =
      (slugHint.length >= 6 && (link.includes(slugHint) || guid.includes(slugHint))) ||
      link.startsWith(canonicalUrl);

    if (!matchesTarget) continue;

    const title = extractXmlTag(itemXml, 'title');
    const author = extractXmlTag(itemXml, 'dc:creator') || extractXmlTag(itemXml, 'author');
    const pubDateRaw = extractXmlTag(itemXml, 'pubDate');
    const parsedDate = pubDateRaw ? Date.parse(pubDateRaw) : Number.NaN;
    const contentHtml =
      extractXmlTag(itemXml, 'content:encoded') || extractXmlTag(itemXml, 'description') || '';

    return {
      title: title ? stripHtmlToText(title) : null,
      author: author ? stripHtmlToText(author) : null,
      publishedAt: Number.isNaN(parsedDate) ? null : parsedDate,
      contentHtml,
    };
  }

  return null;
}

function computeResolvedCanonical(rawUrl: string, finalUrl: string | null): {
  readonly resolvedUrl: string | null;
  readonly resolvedCanonicalUrl: string | null;
} {
  if (!finalUrl || finalUrl === rawUrl) {
    return { resolvedUrl: null, resolvedCanonicalUrl: null };
  }
  if (isLoginOrConsentBounceUrl(finalUrl)) {
    return { resolvedUrl: finalUrl, resolvedCanonicalUrl: null };
  }
  try {
    return {
      resolvedUrl: finalUrl,
      resolvedCanonicalUrl: canonicalizeUrl(finalUrl).canonicalUrl,
    };
  } catch {
    return { resolvedUrl: finalUrl, resolvedCanonicalUrl: null };
  }
}

/**
 * Stage 1 Medium adapter (ADR-0002) for `medium.com` & `*.medium.com`:
 * Fast HTTP + Defuddle on `raw_url` (preserving Friend Links `?sk=...`) ->
 * single lazy Playwright attempt on Cloudflare 403/503/JS challenge + 4-signal paywall detection ->
 * public Medium RSS emergency fallback -> Stage 4 floor. Never attempts paywall bypass.
 */
export const mediumPlatformAdapter: PlatformExtractorAdapter = async (
  ctx,
): Promise<ExtractedContent> => {
  // 1. Fast HTTP fetch on raw_url (keeps Friend Link ?sk=... functional)
  const httpRes = await ctx.safeFetch(ctx.rawUrl);
  if (httpRes.ssrfBlocked) {
    return {
      rawUrl: ctx.rawUrl,
      canonicalUrl: ctx.canonicalUrl,
      resolvedUrl: null,
      resolvedCanonicalUrl: null,
      domain: ctx.domain,
      platform: 'medium',
      title: null,
      description: null,
      author: null,
      publishedAt: null,
      extractedText: '',
      userNote: ctx.userNote,
      completeness: 'metadata_only',
      completenessReason: 'ssrf_blocked',
      extractorUsed: 'stage0:ssrf-guard',
    };
  }

  const httpSignals = inspectHtmlSignals(httpRes.body, httpRes.status, httpRes.headers);
  let activeHtml = httpRes.body;
  let activeFinalUrl = httpRes.finalUrl;
  let activeSignals = httpSignals;
  let extractorUsed = 'stage1:medium:http+defuddle';
  let sawBotBlock =
    httpSignals.cloudflareChallenge || httpRes.status === 403 || httpRes.status === 503;

  // 2. Single lazy Playwright attempt ONLY on Cloudflare 403/503/JS challenge
  if ((!httpRes.ok || httpSignals.cloudflareChallenge) && sawBotBlock && ctx.ports.fetchWithBrowser) {
    const pwRes = await ctx.ports.fetchWithBrowser(ctx.rawUrl, { signal: ctx.signal });
    if (pwRes.ssrfBlocked) {
      return {
        rawUrl: ctx.rawUrl,
        canonicalUrl: ctx.canonicalUrl,
        resolvedUrl: null,
        resolvedCanonicalUrl: null,
        domain: ctx.domain,
        platform: 'medium',
        title: null,
        description: null,
        author: null,
        publishedAt: null,
        extractedText: '',
        userNote: ctx.userNote,
        completeness: 'metadata_only',
        completenessReason: 'ssrf_blocked',
        extractorUsed: 'stage0:ssrf-guard',
      };
    }

    const pwSignals = inspectHtmlSignals(pwRes.html, pwRes.status, {});
    if (pwRes.html.trim().length > 0 && !pwSignals.cloudflareChallenge) {
      activeHtml = pwRes.html;
      activeFinalUrl = pwRes.finalUrl || ctx.rawUrl;
      activeSignals = pwSignals;
      extractorUsed = 'stage3:medium:playwright+defuddle';
    } else if (pwSignals.cloudflareChallenge || pwRes.status === 403 || pwRes.status === 503) {
      sawBotBlock = true;
    }
  }

  // 3. Defuddle + 4-signal paywall detection on retrieved HTML
  if (activeHtml.trim().length > 0 && !activeSignals.cloudflareChallenge) {
    const defuddled = await runDefuddleSafely(activeHtml, activeFinalUrl);
    const extracted = (defuddled?.text || activeSignals.bodyText).trim();
    const wordCount =
      defuddled && defuddled.wordCount > 0
        ? defuddled.wordCount
        : extracted.split(/\s+/).filter(Boolean).length;

    if (extracted.length >= 150) {
      const { isPaywalled } = detectPaywallWithReadingTime(activeSignals, wordCount);
      const { resolvedUrl, resolvedCanonicalUrl } = computeResolvedCanonical(
        ctx.rawUrl,
        activeFinalUrl,
      );

      return {
        rawUrl: ctx.rawUrl,
        canonicalUrl: ctx.canonicalUrl,
        resolvedUrl,
        resolvedCanonicalUrl,
        domain: ctx.domain,
        platform: 'medium',
        title: defuddled?.title || activeSignals.title,
        description: defuddled?.description || activeSignals.description,
        author: defuddled?.author || activeSignals.author,
        publishedAt: activeSignals.publishedAt,
        extractedText: capExtractedText(extracted),
        userNote: ctx.userNote,
        completeness: isPaywalled ? 'partial' : 'full',
        completenessReason: isPaywalled ? 'paywalled' : null,
        extractorUsed,
      };
    }
  }

  // 4. Emergency public Medium RSS fallback (latest ~10 posts)
  const rssTarget = resolveMediumRssUrl(ctx.canonicalUrl);
  if (rssTarget) {
    const rssRes = await ctx.safeFetch(rssTarget.rssUrl);
    if (rssRes.ok && rssRes.body.includes('<rss')) {
      const item = findMatchingRssItem(rssRes.body, ctx.canonicalUrl, rssTarget.slugHint);
      if (item && item.contentHtml.trim().length > 0) {
        const rssSignals = inspectHtmlSignals(item.contentHtml, 200, {});
        const rssDefuddled = await runDefuddleSafely(item.contentHtml, ctx.canonicalUrl);
        const rssText = (rssDefuddled?.text || stripHtmlToText(item.contentHtml)).trim();
        const isPaywalled =
          rssSignals.paywallSignals.length > 0 ||
          /continue reading on medium/i.test(item.contentHtml);

        if (rssText.length >= 150) {
          return {
            rawUrl: ctx.rawUrl,
            canonicalUrl: ctx.canonicalUrl,
            resolvedUrl: null,
            resolvedCanonicalUrl: null,
            domain: ctx.domain,
            platform: 'medium',
            title: item.title || rssDefuddled?.title || activeSignals.title,
            description: rssDefuddled?.description || activeSignals.description,
            author: item.author || activeSignals.author,
            publishedAt: item.publishedAt ?? activeSignals.publishedAt,
            extractedText: capExtractedText(rssText),
            userNote: ctx.userNote,
            completeness: isPaywalled ? 'partial' : 'full',
            completenessReason: isPaywalled ? 'paywalled' : null,
            extractorUsed: 'stage1:medium:rss',
          };
        }
      }
    }
  }

  // 5. Stage 4 guaranteed No-Denial floor
  return {
    rawUrl: ctx.rawUrl,
    canonicalUrl: ctx.canonicalUrl,
    resolvedUrl: null,
    resolvedCanonicalUrl: null,
    domain: ctx.domain,
    platform: 'medium',
    title: activeSignals.ogTitle || activeSignals.title,
    description: activeSignals.ogDescription || activeSignals.description,
    author: activeSignals.author,
    publishedAt: activeSignals.publishedAt,
    extractedText: '',
    userNote: ctx.userNote,
    completeness: 'metadata_only',
    completenessReason: sawBotBlock ? 'bot_blocked' : 'unreachable',
    extractorUsed: 'stage4:medium-floor',
  };
};
