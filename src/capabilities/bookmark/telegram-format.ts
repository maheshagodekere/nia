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

export function extractUrlsAndNoteFromMessage(message: TelegramMessage): ExtractedTelegramIntake {
  const sourceText = message.text ?? message.caption ?? '';
  const entities = message.text ? (message.entities ?? []) : (message.caption_entities ?? []);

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

  // 1. UTF-16 Telegram entities (url & text_link)
  for (const entity of entities) {
    if (entity.type === 'url') {
      const slice = sourceText.slice(entity.offset, entity.offset + entity.length);
      if (tryCanonicalizeHttpUrl(slice)) {
        urlSpans.push({ start: entity.offset, end: entity.offset + entity.length });
        pushCandidate(slice);
      }
    } else if (entity.type === 'text_link' && entity.url) {
      pushCandidate(entity.url);
    }
  }

  // 2. Fallback scan for plain http(s) URLs in text/caption (handles clients/tests without entities)
  for (const match of sourceText.matchAll(PLAIN_URL_REGEX)) {
    const raw = match[0];
    const index = match.index ?? 0;
    const cleaned = stripTrailingPunctuation(raw);
    if (tryCanonicalizeHttpUrl(cleaned)) {
      urlSpans.push({ start: index, end: index + cleaned.length });
      pushCandidate(cleaned);
    }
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

export function formatCaptureStageText(
  stage: 'queued' | 'extracting' | 'summarizing' | 'failed',
  options?: { readonly index?: number; readonly total?: number; readonly domain?: string; readonly detail?: string },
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

export function formatBookmarkCardHtml(
  bookmark: BookmarkDto,
  options?: { readonly dashboardBaseUrl?: string; readonly headerPrefix?: string },
): FormattedBookmarkCard {
  const sections: string[] = [];

  if (options?.headerPrefix) {
    sections.push(`<i>${escapeHtml(options.headerPrefix)}</i>`);
  }

  sections.push(
    `<b><a href="${escapeHtml(bookmark.canonicalUrl)}">${escapeHtml(bookmark.title)}</a></b>`,
  );

  if (bookmark.completeness !== 'full') {
    const badge = bookmark.completeness === 'partial' ? 'Partial' : 'Metadata-Only';
    const reasonText = bookmark.completenessReason
      ? COMPLETENESS_REASON_LABELS[bookmark.completenessReason]
      : null;
    sections.push(
      reasonText
        ? `⚠️ <b>${badge}</b> · ${escapeHtml(reasonText)}`
        : `⚠️ <b>${badge}</b>`,
    );
  }

  if (bookmark.summary.trim()) {
    sections.push(escapeHtml(bookmark.summary.trim()));
  }

  if (bookmark.userNote?.trim()) {
    sections.push(`<blockquote>📝 ${escapeHtml(bookmark.userNote.trim())}</blockquote>`);
  }

  if (bookmark.tags.length > 0) {
    const tagLine = bookmark.tags.map((t) => `#${escapeHtml(t.name)}`).join(' ');
    sections.push(tagLine);
  }

  let html = sections.join('\n\n');
  if (html.length > MAX_TELEGRAM_CARD_CHARS) {
    html = `${html.slice(0, MAX_TELEGRAM_CARD_CHARS - 1)}…`;
  }

  const buttons: TelegramInlineKeyboardButton[] = [];
  if (options?.dashboardBaseUrl && options.dashboardBaseUrl.startsWith('https://')) {
    const base = options.dashboardBaseUrl.replace(/\/+$/, '');
    buttons.push({
      text: 'Open in Dashboard',
      url: `${base}/bookmarks/${bookmark.id}`,
    });
  }
  if (bookmark.completeness !== 'full') {
    buttons.push({
      text: 'Re-extract',
      callback_data: `bm:re:${bookmark.id}`,
    });
  }

  return {
    html,
    replyMarkup: buttons.length > 0 ? { inline_keyboard: [buttons] } : undefined,
  };
}
