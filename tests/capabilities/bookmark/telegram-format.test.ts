import { describe, expect, it } from 'vitest';
import type { BookmarkDto } from '../../../src/capabilities/bookmark/repository.js';
import {
  extractUrlsAndNoteFromMessage,
  formatAlreadySavedHeader,
  formatBookmarkCardHtml,
  formatCaptureStageText,
  formatFailedCaptureCardHtml,
  MAX_TELEGRAM_CARD_CHARS,
  MAX_URLS_PER_MESSAGE,
  parseBareTagShortcut,
} from '../../../src/capabilities/bookmark/telegram-format.js';
import type { TelegramMessage } from '../../../src/shell/telegram.js';

function makeBookmark(overrides: Partial<BookmarkDto> = {}): BookmarkDto {
  return {
    id: 42,
    canonicalUrl: 'https://example.com/post',
    rawUrl: 'https://example.com/post',
    resolvedUrl: 'https://example.com/post',
    domain: 'example.com',
    platform: 'web',
    title: 'Sample Title',
    summary: 'Concise summary of the Bookmark.',
    userNote: null,
    author: null,
    publishedAt: null,
    completeness: 'full',
    completenessReason: null,
    extractorUsed: 'stage2:http+defuddle',
    tags: [
      { id: 1, name: 'sqlite' },
      { id: 2, name: 'systems' },
    ],
    createdAt: Date.UTC(2026, 2, 15, 12, 0, 0),
    updatedAt: Date.UTC(2026, 2, 15, 12, 0, 0),
    ...overrides,
  };
}

describe('Telegram UTF-16 multi-source URL intake and note preservation', () => {
  it('extracts http(s) URLs across emoji-prefixed text/captions (url & text_link), inline keyboard buttons, and link_preview_options in appearance order', () => {
    // '🚀🔥 ' is 5 UTF-16 code units (2 + 2 + 1)
    const text = '🚀🔥 Read https://x.com/Alice/status/123?s=20 and this article plus ftp://ignored.test/file';
    const urlStr = 'https://x.com/Alice/status/123?s=20';
    const urlOffset = text.indexOf(urlStr);
    const linkWord = 'this article';
    const linkOffset = text.indexOf(linkWord);

    const message: TelegramMessage = {
      message_id: 10,
      chat: { id: 1, type: 'private' },
      text,
      entities: [
        { type: 'url', offset: urlOffset, length: urlStr.length },
        {
          type: 'text_link',
          offset: linkOffset,
          length: linkWord.length,
          url: 'https://blog.example.org/deep-dive?utm_source=tg',
        },
      ],
      reply_markup: {
        inline_keyboard: [
          [
            { text: 'Duplicate X', url: 'https://twitter.com/alice/status/123' },
            { text: 'GitHub Repo', url: 'https://github.com/Owner/Repo.git' },
            { text: 'Bad scheme', url: 'javascript:alert(1)' },
          ],
        ],
      },
      link_preview_options: {
        url: 'https://preview.example.net/card',
      },
    };

    const intake = extractUrlsAndNoteFromMessage(message);
    expect(intake.urls.map((u) => u.canonicalUrl)).toEqual([
      'https://x.com/alice/status/123',
      'https://blog.example.org/deep-dive',
      'https://github.com/owner/repo',
      'https://preview.example.net/card',
    ]);
    expect(intake.overflowCount).toBe(0);
    // Preserves emoji-prefixed prose and text_link anchor words verbatim
    expect(intake.userNote).toBe('🚀🔥 Read and this article plus ftp://ignored.test/file');
  });

  it('extracts URLs from media captions with emoji UTF-16 offsets in caption_entities', () => {
    const caption = '📸 Save link here!';
    const offset = caption.indexOf('link');
    const message: TelegramMessage = {
      message_id: 11,
      chat: { id: 1, type: 'private' },
      caption,
      caption_entities: [
        {
          type: 'text_link',
          offset,
          length: 4,
          url: 'https://youtu.be/dQw4w9WgXcQ?si=abc',
        },
      ],
    };

    const intake = extractUrlsAndNoteFromMessage(message);
    expect(intake.urls.map((u) => u.canonicalUrl)).toEqual([
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]);
    expect(intake.userNote).toBe('📸 Save link here!');
  });

  it('caps at 10 unique URLs per message, reports overflowCount, and formats multi-URL Queued labels', () => {
    const urls = Array.from({ length: 12 }, (_, i) => `https://example.com/item-${i + 1}`);
    const message: TelegramMessage = {
      message_id: 12,
      chat: { id: 1, type: 'private' },
      text: urls.join('\n'),
    };

    const intake = extractUrlsAndNoteFromMessage(message);
    expect(intake.urls).toHaveLength(MAX_URLS_PER_MESSAGE);
    expect(intake.overflowCount).toBe(2);
    expect(intake.userNote).toBeNull();

    expect(formatCaptureStageText('queued', { index: 1, total: 3, domain: 'x.com' })).toBe(
      'Queued (1/3 · x.com)',
    );
    expect(formatCaptureStageText('extracting', { index: 2, total: 3, domain: 'x.com' })).toBe(
      'Extracting (2/3 · x.com)',
    );
    expect(formatCaptureStageText('summarizing', { domain: 'x.com' })).toBe(
      'Summarizing & tagging (x.com)',
    );
  });

  it('parses bare #tag recall shortcuts without matching URLs or multi-word prose', () => {
    expect(parseBareTagShortcut('#sqlite')).toBe('sqlite');
    expect(parseBareTagShortcut('  #Local-First  ')).toBe('local-first');
    expect(parseBareTagShortcut('#tag https://example.com')).toBeNull();
    expect(parseBareTagShortcut('#tag and more words')).toBeNull();
    expect(parseBareTagShortcut('plain text')).toBeNull();
  });
});

describe('Telegram HTML Bookmark and Failed cards', () => {
  it('omits completeness badge and Re-extract on Full cards, omits Open in Dashboard on non-HTTPS URLs, and truncates long content safely without breaking HTML tags', () => {
    const hugeSummary = 'Long paragraph with <special> & "quoted" text. '.repeat(200);
    const hugeNote = 'Personal note with <tag> & details. '.repeat(50);

    const card = formatBookmarkCardHtml(
      makeBookmark({
        title: 'Safe <HTML> & "Escaped" Title',
        summary: hugeSummary,
        userNote: hugeNote,
        completeness: 'full',
      }),
      {
        dashboardBaseUrl: 'http://insecure.local:3000',
        headerPrefix: formatAlreadySavedHeader(Date.UTC(2026, 2, 15)),
      },
    );

    expect(card.html.length).toBeLessThanOrEqual(MAX_TELEGRAM_CARD_CHARS);
    expect(card.html).toContain('<i>Already saved · Mar 15, 2026</i>');
    expect(card.html).toContain(
      '<b><a href="https://example.com/post">Safe &lt;HTML&gt; &amp; &quot;Escaped&quot; Title</a></b>',
    );
    // Must not slice open tags in half
    expect(card.html.match(/<blockquote>/g)?.length).toBe(
      card.html.match(/<\/blockquote>/g)?.length,
    );
    expect(card.html.match(/<b>/g)?.length).toBe(card.html.match(/<\/b>/g)?.length);
    expect(card.html).not.toContain('⚠️');
    // Non-HTTPS dashboardBaseUrl must NOT produce an Open in Dashboard button; Full has no Re-extract
    expect(card.replyMarkup).toBeUndefined();
  });

  it('formats Failed Capture card with actionable error and Retry LLM callback button', () => {
    const failed = formatFailedCaptureCardHtml({
      captureId: 77,
      domain: 'medium.com',
      errorCode: 'llm_rate_limited',
      errorMessage: '429 RESOURCE_EXHAUSTED',
    });

    expect(failed.html).toContain('Failed');
    expect(failed.html).toContain('medium.com');
    expect(failed.replyMarkup?.inline_keyboard).toEqual([
      [{ text: 'Retry LLM', callback_data: 'bm:rt:77' }],
    ]);
  });
});
