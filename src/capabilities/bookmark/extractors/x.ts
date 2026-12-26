import {
  capExtractedText,
  type ExtractedContent,
  type PlatformExtractorAdapter,
} from '../extractor.js';
import { stripHtmlToText } from './html-signals.js';

interface FxEmbedAuthor {
  readonly name?: string;
  readonly screen_name?: string;
}

interface FxEmbedMediaItem {
  readonly type?: string;
  readonly altText?: string;
}

interface FxEmbedTweet {
  readonly text?: string;
  readonly raw_text?: { readonly text?: string };
  readonly author?: FxEmbedAuthor;
  readonly created_at?: string;
  readonly replying_to?: string | null;
  readonly replying_to_status?: string | null;
  readonly quote?: FxEmbedTweet;
  readonly media?: { readonly all?: readonly FxEmbedMediaItem[] };
}

interface FxEmbedResponse {
  readonly tweet?: FxEmbedTweet;
}

interface XOEmbedResponse {
  readonly author_name?: string;
  readonly html?: string;
}

function makeSnippet(text: string, maxLen = 80): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen - 1)}…`;
}

function parseDateMs(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Stage 1 x.com adapter (ADR-0002):
 * FxEmbed (api.fxtwitter.com) -> X oEmbed (publish.twitter.com/oembed) -> Stage 4 floor.
 * Never uses Syndication CDN, never launches Playwright, never uses paid X API.
 */
export const xPlatformAdapter: PlatformExtractorAdapter = async (ctx): Promise<ExtractedContent> => {
  const parsed = new URL(ctx.canonicalUrl);
  const segs = parsed.pathname.split('/').filter(Boolean);
  const handle = segs[0] ?? 'i';
  const statusId = segs[2] ?? '';

  // 1. Primary: FxEmbed API (supports full Note Tweets + quoted posts + media alt text)
  const fxUrl = `https://api.fxtwitter.com/${encodeURIComponent(handle)}/status/${encodeURIComponent(statusId)}`;
  const fxRes = await ctx.safeFetch(fxUrl, { allowJson: true });
  if (fxRes.ok) {
    try {
      const payload = JSON.parse(fxRes.body) as FxEmbedResponse;
      const tweet = payload.tweet;
      const mainText = (tweet?.text ?? tweet?.raw_text?.text ?? '').trim();
      if (tweet && mainText) {
        const screenName = tweet.author?.screen_name || handle;
        const authorName = tweet.author?.name
          ? `${tweet.author.name} (@${screenName})`
          : `@${screenName}`;

        const sections: string[] = [`Author: ${authorName}`];
        if (tweet.created_at) {
          sections.push(`Date: ${tweet.created_at}`);
        }
        if (tweet.replying_to) {
          sections.push(
            `Replying to: @${tweet.replying_to}${tweet.replying_to_status ? ` (status ${tweet.replying_to_status})` : ''}`,
          );
        }
        sections.push('', mainText);

        if (tweet.quote) {
          const quoteText = (tweet.quote.text ?? tweet.quote.raw_text?.text ?? '').trim();
          const quoteAuthor = tweet.quote.author?.name
            ? `${tweet.quote.author.name} (@${tweet.quote.author.screen_name ?? ''})`
            : `@${tweet.quote.author?.screen_name ?? 'unknown'}`;
          if (quoteText) {
            sections.push('', `--- Quoted Post by ${quoteAuthor} ---`, quoteText);
          }
        }

        if (tweet.media?.all && tweet.media.all.length > 0) {
          const mediaLines = tweet.media.all.map(
            (m, idx) => m.altText?.trim() || `[media ${idx + 1}: ${m.type ?? 'attachment'}]`,
          );
          sections.push('', '--- Media ---', ...mediaLines);
        }

        const isReply = Boolean(tweet.replying_to);
        return {
          rawUrl: ctx.rawUrl,
          canonicalUrl: ctx.canonicalUrl,
          resolvedUrl: null,
          resolvedCanonicalUrl: null,
          domain: ctx.domain,
          platform: 'x',
          title: `${authorName}: ${makeSnippet(mainText)}`,
          description: makeSnippet(mainText, 200),
          author: authorName,
          publishedAt: parseDateMs(tweet.created_at),
          extractedText: capExtractedText(sections.join('\n')),
          userNote: ctx.userNote,
          completeness: isReply ? 'partial' : 'full',
          completenessReason: isReply ? 'thread_unexpanded' : null,
          extractorUsed: 'stage1:x:fxembed',
        };
      }
    } catch {
      // Fall through to X oEmbed
    }
  }

  // 2. Fallback: X oEmbed (publish.twitter.com/oembed)
  const oembedUrl = `https://publish.twitter.com/oembed?url=${encodeURIComponent(ctx.canonicalUrl)}`;
  const oeRes = await ctx.safeFetch(oembedUrl, { allowJson: true });
  if (oeRes.ok) {
    try {
      const payload = JSON.parse(oeRes.body) as XOEmbedResponse;
      const cleanedText = payload.html ? stripHtmlToText(payload.html) : '';
      if (cleanedText) {
        const author = payload.author_name?.trim() || `@${handle}`;
        return {
          rawUrl: ctx.rawUrl,
          canonicalUrl: ctx.canonicalUrl,
          resolvedUrl: null,
          resolvedCanonicalUrl: null,
          domain: ctx.domain,
          platform: 'x',
          title: `${author}: ${makeSnippet(cleanedText)}`,
          description: makeSnippet(cleanedText, 200),
          author,
          publishedAt: null,
          extractedText: capExtractedText(`Author: ${author}\n\n${cleanedText}`),
          userNote: ctx.userNote,
          completeness: 'partial',
          completenessReason: 'preview_only',
          extractorUsed: 'stage1:x:oembed',
        };
      }
    } catch {
      // Fall through to Stage 4 floor
    }
  }

  // 3. Stage 4 guaranteed No-Denial floor (never Playwright)
  return {
    rawUrl: ctx.rawUrl,
    canonicalUrl: ctx.canonicalUrl,
    resolvedUrl: null,
    resolvedCanonicalUrl: null,
    domain: ctx.domain,
    platform: 'x',
    title: null,
    description: null,
    author: `@${handle}`,
    publishedAt: null,
    extractedText: '',
    userNote: ctx.userNote,
    completeness: 'metadata_only',
    completenessReason: 'unreachable',
    extractorUsed: 'stage4:x-unreachable',
  };
};
