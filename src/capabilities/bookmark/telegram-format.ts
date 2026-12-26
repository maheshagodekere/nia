import type {
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
  TelegramMessage,
} from '../../shell/telegram.js';
import { COMPLETENESS_REASON_LABELS } from './completeness.js';
import type { BookmarkDto } from './repository.js';
import { canonicalizeUrl } from './url.js';

export const MAX_URLS_PER_MESSAGE = 10;
export const MAX_TELEGRAM_CARD_CHARS = 3800;

export interface ExtractedMessageUrl {
  readonly rawUrl: string;
  readonly canonicalUrl: string;
  readonly domain: string;
}

export interface ExtractedTelegramIntake {
  readonly urls: readonly ExtractedMessageUrl[];
  readonly overflowCount: number;
  readonly userNote: string | null;
}

const PLAIN_URL_REGEX = /https?:\/\/[^\s<>()]+/gi;
const BARE_TAG_REGEX = /^#([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})$/;

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function stripTrailingPunctuation(url: string): string {
  return url.replace(/[.,!?;:'"]+$/g, '');
}

function tryCanonicalizeHttpUrl(raw: string): ExtractedMessageUrl | null {
  const cleaned = stripTrailingPunctuation(raw.trim());
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const canonical = canonicalizeUrl(cleaned);
    return {
      rawUrl: canonical.rawUrl,
      canonicalUrl: canonical.canonicalUrl,
      domain: canonical.domain,
    };
  } catch {
    return null;
  }
}

export function isValidHttpsDashboardUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function buildDashboardBookmarkUrl(
  dashboardBaseUrl: string | undefined,
  bookmarkId?: number,
): string | null {
  if (!isValidHttpsDashboardUrl(dashboardBaseUrl)) return null;
  const base = dashboardBaseUrl.replace(/\/+$/, '');
  return bookmarkId !== undefined ? `${base}/bookmarks/${bookmarkId}` : `${base}/bookmarks`;
}

export function parseBareTagShortcut(text: string | undefined): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  const match = BARE_TAG_REGEX.exec(trimmed);
  if (!match || !match[1]) return null;
  return match[1].toLowerCase();
}

export function extractUrlsAndNoteFromMessage(message: TelegramMessage): ExtractedTelegramIntake {
  const hasText = message.text !== undefined;
  const sourceText = hasText ? message.text : (message.caption ?? '');
  const entities = hasText ? (message.entities ?? []) : (message.caption_entities ?? []);

  const candidates: ExtractedMessageUrl[] = [];
  const seenCanonical = new Set<string>();
  const urlSpans: Array<{ start: number; end: number }> = [];

  const pushCandidate = (raw: string) => {
    const parsed = tryCanonicalizeHttpUrl(raw);
    if (!parsed) return;
    if (seenCanonical.has(parsed.canonicalUrl)) return;
    seenCanonical.add(parsed.canonicalUrl);
    candidates.push(parsed);
  };

  // Collect text-based candidates (entities + plain URL fallback) with UTF-16 offset for appearance order
  const textCandidates: Array<{ offset: number; raw: string; sourceOrder: number }> = [];
  let sourceOrder = 0;

  // 1. UTF-16 Telegram entities (url & text_link)
  for (const entity of entities) {
    if (entity.type === 'url') {
      const slice = sourceText.slice(entity.offset, entity.offset + entity.length);
      if (tryCanonicalizeHttpUrl(slice)) {
        urlSpans.push({ start: entity.offset, end: entity.offset + entity.length });
        textCandidates.push({ offset: entity.offset, raw: slice, sourceOrder: sourceOrder++ });
      }
    } else if (entity.type === 'text_link' && entity.url) {
      textCandidates.push({ offset: entity.offset, raw: entity.url, sourceOrder: sourceOrder++ });
    }
  }

  // 2. Fallback scan for plain http(s) URLs in text/caption (handles clients/tests without entities)
  for (const match of sourceText.matchAll(PLAIN_URL_REGEX)) {
    const raw = match[0];
    const index = match.index ?? 0;
    const cleaned = stripTrailingPunctuation(raw);
    if (tryCanonicalizeHttpUrl(cleaned)) {
      urlSpans.push({ start: index, end: index + cleaned.length });
      textCandidates.push({ offset: index, raw: cleaned, sourceOrder: sourceOrder++ });
    }
  }

  textCandidates.sort((a, b) => a.offset - b.offset || a.sourceOrder - b.sourceOrder);
  for (const item of textCandidates) {
    pushCandidate(item.raw);
  }

  // 3. Inline keyboard URL buttons
  if (message.reply_markup?.inline_keyboard) {
    for (const row of message.reply_markup.inline_keyboard) {
      for (const button of row) {
        if (button.url) {
          pushCandidate(button.url);
        }
      }
    }
  }

  // 4. Link preview metadata URL
  if (message.link_preview_options?.url) {
    pushCandidate(message.link_preview_options.url);
  }

  // Preserve non-URL prose verbatim as userNote
  let userNote: string | null = null;
  if (sourceText.trim().length > 0 && candidates.length > 0) {
    const mergedSpans = [...urlSpans]
      .sort((a, b) => a.start - b.start)
      .reduce<Array<{ start: number; end: number }>>((acc, span) => {
        const last = acc[acc.length - 1];
        if (!last || span.start > last.end) {
          acc.push({ ...span });
        } else if (span.end > last.end) {
          last.end = span.end;
        }
        return acc;
      }, []);

    let remaining = '';
    let cursor = 0;
    for (const span of mergedSpans) {
      remaining += sourceText.slice(cursor, span.start);
      cursor = span.end;
    }
    remaining += sourceText.slice(cursor);

    const cleanedNote = remaining
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    userNote = cleanedNote.length > 0 ? cleanedNote : null;
  }

  const urls = candidates.slice(0, MAX_URLS_PER_MESSAGE);
  const overflowCount = Math.max(0, candidates.length - MAX_URLS_PER_MESSAGE);

  return { urls, overflowCount, userNote };
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatShortUtcDate(timestampMs: number): string {
  const date = new Date(timestampMs);
  const month = SHORT_MONTHS[date.getUTCMonth()] ?? 'Jan';
  const day = date.getUTCDate();
  const year = date.getUTCFullYear();
  return `${month} ${day}, ${year}`;
}

export function formatAlreadySavedHeader(createdAtMs: number, noteAdded = false): string {
  if (noteAdded) {
    return 'Already saved · added your note';
  }
  return `Already saved · ${formatShortUtcDate(createdAtMs)}`;
}

export function formatCaptureStageText(
  stage: 'queued' | 'extracting' | 'summarizing' | 'failed',
  options?: {
    readonly index?: number;
    readonly total?: number;
    readonly domain?: string;
    readonly detail?: string;
  },
): string {
  const labels: Record<typeof stage, string> = {
    queued: 'Queued',
    extracting: 'Extracting',
    summarizing: 'Summarizing & tagging',
    failed: 'Failed',
  };

  const base = labels[stage];
  const suffixParts: string[] = [];
  if (options?.index !== undefined && options?.total !== undefined && options.total > 1) {
    suffixParts.push(`${options.index}/${options.total}`);
  }
  if (options?.domain) {
    suffixParts.push(options.domain);
  }
  const header = suffixParts.length > 0 ? `${base} (${suffixParts.join(' · ')})` : base;
  return options?.detail ? `${header}\n${options.detail}` : header;
}

export interface FormattedBookmarkCard {
  readonly html: string;
  readonly replyMarkup?: TelegramInlineKeyboardMarkup;
}

function truncateToEscapedLimit(raw: string, maxEscapedChars: number): string {
  if (maxEscapedChars <= 0) return '';
  if (escapeHtml(raw).length <= maxEscapedChars) {
    return escapeHtml(raw);
  }
  // Binary search max prefix length whose escaped text + '…' fits within maxEscapedChars
  let lo = 0;
  let hi = raw.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${escapeHtml(raw.slice(0, mid).trimEnd())}…`;
    if (candidate.length <= maxEscapedChars) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo > 0 ? `${escapeHtml(raw.slice(0, lo).trimEnd())}…` : '…';
}

export function formatBookmarkCardHtml(
  bookmark: BookmarkDto,
  options?: {
    readonly dashboardBaseUrl?: string;
    readonly headerPrefix?: string;
    readonly extraButtonRows?: readonly (readonly TelegramInlineKeyboardButton[])[];
  },
): FormattedBookmarkCard {
  const headerSection = options?.headerPrefix
    ? `<i>${escapeHtml(options.headerPrefix)}</i>`
    : null;

  const escapedHref = escapeHtml(bookmark.canonicalUrl);
  const titleSection = `<b><a href="${escapedHref}">${truncateToEscapedLimit(bookmark.title, 300)}</a></b>`;

  let badgeSection: string | null = null;
  if (bookmark.completeness !== 'full') {
    const badge = bookmark.completeness === 'partial' ? 'Partial' : 'Metadata-Only';
    const reasonText = bookmark.completenessReason
      ? COMPLETENESS_REASON_LABELS[bookmark.completenessReason]
      : null;
    badgeSection = reasonText
      ? `⚠️ <b>${badge}</b> · ${escapeHtml(reasonText)}`
      : `⚠️ <b>${badge}</b>`;
  }

  const tagSection =
    bookmark.tags.length > 0
      ? bookmark.tags.map((t) => `#${escapeHtml(t.name)}`).join(' ')
      : null;

  const fixedSections = [headerSection, titleSection, badgeSection, tagSection].filter(
    (s): s is string => s !== null,
  );

  const rawSummary = bookmark.summary.trim();
  const rawNote = bookmark.userNote?.trim() ?? '';

  // Compute remaining HTML character budget for summary and note so tags are never broken
  const extraSeparators =
    (rawSummary ? 2 : 0) + (rawNote ? 2 : 0);
  const fixedLength =
    fixedSections.join('\n\n').length + extraSeparators;
  const noteWrapperOverhead = rawNote ? '<blockquote>📝 </blockquote>'.length : 0;
  const remainingBudget = Math.max(
    0,
    MAX_TELEGRAM_CARD_CHARS - fixedLength - noteWrapperOverhead,
  );

  let summaryEscaped = rawSummary ? escapeHtml(rawSummary) : '';
  let noteEscaped = rawNote ? escapeHtml(rawNote) : '';

  if (summaryEscaped.length + noteEscaped.length > remainingBudget) {
    if (rawNote && rawSummary) {
      const noteCap = Math.min(noteEscaped.length, Math.max(200, Math.floor(remainingBudget * 0.35)));
      const summaryCap = Math.max(0, remainingBudget - noteCap);
      summaryEscaped = truncateToEscapedLimit(rawSummary, summaryCap);
      noteEscaped = truncateToEscapedLimit(rawNote, Math.max(0, remainingBudget - summaryEscaped.length));
    } else if (rawSummary) {
      summaryEscaped = truncateToEscapedLimit(rawSummary, remainingBudget);
    } else if (rawNote) {
      noteEscaped = truncateToEscapedLimit(rawNote, remainingBudget);
    }
  }

  const sections: string[] = [];
  if (headerSection) sections.push(headerSection);
  sections.push(titleSection);
  if (badgeSection) sections.push(badgeSection);
  if (summaryEscaped) sections.push(summaryEscaped);
  if (noteEscaped) sections.push(`<blockquote>📝 ${noteEscaped}</blockquote>`);
  if (tagSection) sections.push(tagSection);

  const html = sections.join('\n\n');

  const actionButtons: TelegramInlineKeyboardButton[] = [];
  const dashboardUrl = buildDashboardBookmarkUrl(options?.dashboardBaseUrl, bookmark.id);
  if (dashboardUrl) {
    actionButtons.push({
      text: 'Open in Dashboard',
      url: dashboardUrl,
    });
  }
  if (bookmark.completeness !== 'full') {
    actionButtons.push({
      text: 'Re-extract',
      callback_data: `bm:re:${bookmark.id}`,
    });
  }

  const rows: (readonly TelegramInlineKeyboardButton[])[] = [];
  if (actionButtons.length > 0) {
    rows.push(actionButtons);
  }
  if (options?.extraButtonRows) {
    rows.push(...options.extraButtonRows);
  }

  return {
    html,
    replyMarkup: rows.length > 0 ? { inline_keyboard: rows } : undefined,
  };
}

const ERROR_CODE_GUIDANCE: Record<string, string> = {
  llm_rate_limited: 'LLM rate limit reached. Tap Retry LLM in a moment.',
  llm_auth_error: 'LLM authentication failed. Check GEMINI_API_KEY, then tap Retry LLM.',
  llm_invalid_output: 'LLM returned invalid structured output. Tap Retry LLM to try again.',
  llm_unavailable: 'LLM summarization temporarily unavailable. Tap Retry LLM to resume without re-scraping.',
};

export function formatFailedCaptureCardHtml(options: {
  readonly captureId: number;
  readonly domain?: string;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
}): FormattedBookmarkCard {
  const header = options.domain
    ? `❌ <b>Failed</b> (${escapeHtml(options.domain)})`
    : '❌ <b>Failed</b>';
  const guidance =
    (options.errorCode && ERROR_CODE_GUIDANCE[options.errorCode]) ||
    'LLM summarization failed. Extracted content is saved — tap Retry LLM to resume.';
  const detail = options.errorMessage?.trim()
    ? `\n<i>${truncateToEscapedLimit(options.errorMessage.trim(), 240)}</i>`
    : '';

  return {
    html: `${header}\n${escapeHtml(guidance)}${detail}`,
    replyMarkup: {
      inline_keyboard: [
        [{ text: 'Retry LLM', callback_data: `bm:rt:${options.captureId}` }],
      ],
    },
  };
}
