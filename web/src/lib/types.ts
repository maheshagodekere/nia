import {
  COMPLETENESS_REASON_LABELS,
  type CompletenessReason,
  type ExtractionCompleteness,
} from '../../../src/capabilities/bookmark/completeness.js';
import type {
  BookmarkCaptureUpdatedEvent,
  BookmarkCreatedEvent,
  BookmarkDeletedEvent,
  BookmarkDto,
  BookmarkEventMap,
  BookmarkTagDto,
  BookmarkTagsUpdatedEvent,
  BookmarkUpdatedEvent,
  CompletenessCounts,
} from '../../../src/capabilities/bookmark/events.js';
import {
  MAX_BOOKMARK_TAGS,
  normalizeTag,
} from '../../../src/capabilities/bookmark/tags.js';

export { COMPLETENESS_REASON_LABELS, MAX_BOOKMARK_TAGS, normalizeTag };
export type {
  BookmarkCaptureUpdatedEvent,
  BookmarkCreatedEvent,
  BookmarkDeletedEvent,
  BookmarkDto,
  BookmarkEventMap,
  BookmarkTagDto,
  BookmarkTagsUpdatedEvent,
  BookmarkUpdatedEvent,
  CompletenessCounts,
  CompletenessReason,
  ExtractionCompleteness,
};

export interface CapabilitySummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly routePath: string;
}

export interface BookmarksResponse {
  readonly items: readonly BookmarkDto[];
  readonly nextCursor: string | null;
  readonly totalMatching: number;
  readonly completenessCounts: CompletenessCounts;
}

export interface TagWithCount {
  readonly id: number;
  readonly name: string;
  readonly count: number;
}

export interface FailedCapture {
  readonly id: number;
  readonly kind: 'capture' | 'reextract';
  readonly targetBookmarkId: number | null;
  readonly rawUrl: string;
  readonly canonicalUrl: string;
  readonly domain: string;
  readonly titleHint: string;
  readonly userNote: string | null;
  readonly completenessPreview: ExtractionCompleteness | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly attemptCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface OpsWarning {
  readonly id: string;
  readonly message: string;
}

export type TagFilterMode = 'and' | 'or';
export type SortOrder = 'newest' | 'oldest' | 'title';
export type CompletenessFilter = 'all' | ExtractionCompleteness;

export interface ParsedSummary {
  readonly lead: string;
  readonly bullets: readonly string[];
}

export function onBookmarkSseEvent<K extends keyof BookmarkEventMap>(
  eventSource: EventSource,
  type: K,
  handler: (data: BookmarkEventMap[K]) => void,
): void {
  eventSource.addEventListener(type, (event) => {
    try {
      const data = JSON.parse((event as MessageEvent<string>).data) as BookmarkEventMap[K];
      handler(data);
    } catch {
      // Ignore malformed SSE payload
    }
  });
}

/**
 * Splits single-string Bookmark summaries into a concise TL;DR paragraph plus any
 * `- ` or `• ` bullet points for clean editorial rendering.
 */
export function parseSummary(summary: string): ParsedSummary {
  const lines = summary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const leadLines: string[] = [];
  const bullets: string[] = [];

  for (const line of lines) {
    if (/^[-*•]\s+/.test(line)) {
      bullets.push(line.replace(/^[-*•]\s+/, '').trim());
    } else {
      leadLines.push(line);
    }
  }

  return {
    lead: leadLines.join(' '),
    bullets,
  };
}

export function formatRelativeDate(timestampMs: number, nowMs: number = Date.now()): string {
  const diffMs = Math.max(0, nowMs - timestampMs);
  const diffMins = Math.floor(diffMs / 60_000);
  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return new Date(timestampMs).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
}

export function getCompletenessReasonLabel(reason: CompletenessReason): string | null {
  if (!reason) return null;
  return COMPLETENESS_REASON_LABELS[reason] ?? null;
}
