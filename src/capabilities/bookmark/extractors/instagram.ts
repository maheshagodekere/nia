import {
  capExtractedText,
  type ExtractedContent,
  type PlatformExtractorAdapter,
} from '../extractor.js';
import { inspectHtmlSignals } from './html-signals.js';

export const INSTAGRAM_LINK_PREVIEW_UA =
  'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

function extractInstagramCreator(
  ogTitle: string | null,
  ogDescription: string | null,
): string | null {
  if (ogTitle) {
    const titleMatch = ogTitle.match(/^(.+?)\s+on\s+Instagram(?::|\s|$)/i);
    if (titleMatch?.[1]?.trim()) {
      return titleMatch[1].trim();
    }
  }
  if (ogDescription) {
    // Pattern: "12K likes, 180 comments - aibuilder on March 10, 2026: ..."
    const descMatch = ogDescription.match(/-\s*([A-Za-z0-9._]+)\s+on\s+/);
    if (descMatch?.[1]?.trim()) {
      return `@${descMatch[1].trim()}`;
    }
  }
  return null;
}

function isGenericInstagramShell(ogTitle: string | null, ogDescription: string | null): boolean {
  const genericTitle =
    !ogTitle ||
    /^instagram$/i.test(ogTitle.trim()) ||
    /^login\s*[•·-]\s*instagram$/i.test(ogTitle.trim());
  const genericDesc =
    !ogDescription ||
    ogDescription.trim().length <= 20 ||
    /create an account or log in to instagram/i.test(ogDescription);

  return genericTitle && genericDesc;
}

/**
 * Stage 1 Instagram adapter (ADR-0002):
 * Opportunistic public HTML OpenGraph fetch using link-preview UA (`facebookexternalhit/1.1`)
 * rejecting `/accounts/login/` redirects -> upgrades public Reels/posts to `partial` (`preview_only`),
 * otherwise falls through cleanly to Stage 4 `metadata_only` (`login_wall`) + verbatim `userNote`.
 * Never calls tokenless `instagram_oembed`, never launches Playwright, never uses personal cookies.
 */
export const instagramPlatformAdapter: PlatformExtractorAdapter = async (
  ctx,
): Promise<ExtractedContent> => {
  const res = await ctx.safeFetch(ctx.rawUrl, {
    stopOnLoginRedirect: true,
    headers: { 'User-Agent': INSTAGRAM_LINK_PREVIEW_UA },
  });

  if (res.ssrfBlocked) {
    return {
      rawUrl: ctx.rawUrl,
      canonicalUrl: ctx.canonicalUrl,
      resolvedUrl: null,
      resolvedCanonicalUrl: null,
      domain: ctx.domain,
      platform: 'instagram',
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

  if (res.ok && !res.loginRedirect && res.body.trim().length > 0) {
    const signals = inspectHtmlSignals(res.body, res.status, res.headers);
    const ogTitle = signals.ogTitle;
    const ogDescription = signals.ogDescription;

    if (!isGenericInstagramShell(ogTitle, ogDescription)) {
      const creator = extractInstagramCreator(ogTitle, ogDescription);
      const pieces = [
        creator ? `Creator: ${creator}` : null,
        ogTitle ? `Title: ${ogTitle}` : null,
        ogDescription ? `Caption: ${ogDescription}` : null,
      ].filter(Boolean);

      return {
        rawUrl: ctx.rawUrl,
        canonicalUrl: ctx.canonicalUrl,
        resolvedUrl: null,
        resolvedCanonicalUrl: null,
        domain: ctx.domain,
        platform: 'instagram',
        title: ogTitle || signals.title,
        description: ogDescription || signals.description,
        author: creator,
        publishedAt: signals.publishedAt,
        extractedText: capExtractedText(pieces.join('\n\n')),
        userNote: ctx.userNote,
        completeness: 'partial',
        completenessReason: 'preview_only',
        extractorUsed: 'stage1:instagram:public-og',
      };
    }
  }

  // Stage 4 guaranteed No-Denial floor (login_wall)
  return {
    rawUrl: ctx.rawUrl,
    canonicalUrl: ctx.canonicalUrl,
    resolvedUrl: null,
    resolvedCanonicalUrl: null,
    domain: ctx.domain,
    platform: 'instagram',
    title: null,
    description: null,
    author: null,
    publishedAt: null,
    extractedText: '',
    userNote: ctx.userNote,
    completeness: 'metadata_only',
    completenessReason: 'login_wall',
    extractorUsed: 'stage4:instagram-login-wall',
  };
};
